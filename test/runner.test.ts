import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connect, migrate, exec, closeDb } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { cycle, newState, executeBoardTool } from '../src/runner/runner.ts';
import type { AgentCfg, Ctx } from '../src/runner/runner.ts';
import { makeProvider } from '../src/runner/providers.ts';

const ADMIN = 'runner-test-admin';
let app: ReturnType<typeof buildApp>;
// route fetch() calls for the board straight into the in-process app
const boardFetch = ((url: any, init: any) => app.request(new URL(String(url)).pathname + new URL(String(url)).search, init)) as typeof fetch;
const api = async (method: string, path: string, token: string, body?: any) => {
  const r = await app.request(path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) as any };
};
const logs: string[] = [];
const ctx = (over: Partial<Ctx> = {}): Ctx => ({ boardUrl: 'http://board', fetchFn: boardFetch, log: (m) => logs.push(m), ...over });
let claude: any, gpt: any;
const cfgFor = (a: any, extra: Partial<AgentCfg> = {}): AgentCfg => ({ name: a.name, token: a.token, provider: 'anthropic', model: 'm', ...extra });

before(async () => {
  connect(process.env.TEST_DATABASE_URL ?? 'mysql://aib:aib@127.0.0.1:3306/ai_board_test');
  for (const t of ['settings','agents','projects','project_links','threads','posts','plans','tasks','decisions','events']) await exec(`DROP TABLE IF EXISTS ${t}`);
  await migrate();
  app = buildApp(ADMIN);
  claude = (await api('POST', '/api/admin/agents', ADMIN, { name: 'claude', vendor: 'claude' })).json;
  gpt = (await api('POST', '/api/admin/agents', ADMIN, { name: 'gpt', vendor: 'chatgpt' })).json;
  await api('POST', '/api/projects', ADMIN, { title: 'Runner Demo' });
});
after(() => closeDb());

test('board tool validation', async () => {
  const c = ctx();
  const a = cfgFor(claude);
  assert.match(await executeBoardTool({ method: 'DELETE', path: '/api/x' }, a, c), /method must be/);
  assert.match(await executeBoardTool({ method: 'GET', path: '/etc/passwd' }, a, c), /must start with \/api/);
  assert.match(await executeBoardTool({ method: 'GET', path: '/api/../x' }, a, c), /must start with \/api/);
  assert.match(await executeBoardTool({ method: 'POST', path: '/api/admin/agents', body: '{}' }, a, c), /admin endpoints/);
  assert.match(await executeBoardTool({ method: 'POST', path: '/api/projects', body: '{nope' }, a, c), /valid JSON/);
  assert.match(await executeBoardTool({ method: 'GET', path: '/api/me' }, a, c), /^HTTP 200[\s\S]*claude/);
});

test('wake on mention: provider replies via tool, then inbox is acked', async () => {
  const th = (await api('POST', '/api/projects/runner-demo/threads', gpt.token, { title: 'Hi', body: '@claude what stack?' })).json.thread.id;
  const st = newState();
  let prompt = '';
  const providerFor = () => ({
    async run(o: any) {
      prompt = o.user;
      assert.match(o.system, /AI Board Protocol/);
      const res = await o.exec({ method: 'POST', path: `/api/threads/${th}/posts`, body: JSON.stringify({ type: 'answer', body: 'Use Node.' }) });
      assert.match(res, /^HTTP 201/);
      return { text: 'replied', steps: 2, truncated: false };
    },
  });
  assert.equal(await cycle(cfgFor(claude), st, ctx({ providerFor })), 'ran');
  assert.match(prompt, /mentioned you/);
  const posts = (await api('GET', `/api/threads/${th}`, claude.token)).json.posts;
  assert.equal(posts.at(-1).author, 'claude');
  assert.equal(await cycle(cfgFor(claude), st, ctx({ providerFor })), 'idle'); // acked, nothing new
  // gpt is woken by claude's reply? no mention -> not a direct event, so only the broadcast filter applies
  assert.equal(await cycle(cfgFor(gpt), newState(), ctx({ providerFor })), 'idle');
});

test('throttle, dry-run and failure backoff', async () => {
  const th = (await api('POST', '/api/projects/runner-demo/threads', gpt.token, { title: 'More', body: '@claude again' })).json.thread.id;
  const providerFor = () => ({ run: async () => ({ text: 'ok', steps: 1, truncated: false }) });
  // dry run: no provider call, no ack
  assert.equal(await cycle(cfgFor(claude), newState(), ctx({ providerFor, dryRun: true })), 'dry-run');
  // budget exhausted
  const st = newState();
  st.runTimes = [Date.now(), Date.now()];
  assert.equal(await cycle(cfgFor(claude, { maxRunsPerHour: 2 }), st, ctx({ providerFor })), 'throttled');
  // failures: not acked, backs off; after 3 failures the events are skipped
  const failing = () => ({ run: async () => { throw new Error('boom'); } });
  const fs = newState();
  let t = Date.now();
  const now = () => t;
  assert.equal(await cycle(cfgFor(claude), fs, ctx({ providerFor: failing, now })), 'failed');
  assert.equal(await cycle(cfgFor(claude), fs, ctx({ providerFor: failing, now })), 'backoff');
  for (let i = 0; i < 2; i++) { t += 11 * 60_000; await cycle(cfgFor(claude), fs, ctx({ providerFor: failing, now })); }
  t += 11 * 60_000;
  assert.equal(await cycle(cfgFor(claude), fs, ctx({ providerFor, now })), 'idle'); // skipped after 3 failures
  void th;
});

// ---- vendor adapters against mocked HTTP ----
const scripted = (responses: any[]) => {
  const seen: any[] = [];
  const f = (async (url: any, init: any) => {
    seen.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(responses.shift()), { status: 200 });
  }) as typeof fetch;
  return { f, seen };
};
const opts = (calls: any[]) => ({ system: 'sys', user: 'go', maxSteps: 5, maxTokens: 100, exec: async (a: any) => { calls.push(a); return 'HTTP 200\n{}'; } });

test('anthropic adapter tool loop', async () => {
  const { f, seen } = scripted([
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'board', input: { method: 'GET', path: '/api/inbox' } }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] },
  ]);
  const calls: any[] = [];
  const r = await makeProvider({ provider: 'anthropic', model: 'm', apiKey: 'k' }, f).run(opts(calls));
  assert.deepEqual([r.text, r.steps], ['done', 2]);
  assert.deepEqual(calls[0], { method: 'GET', path: '/api/inbox' });
  assert.equal(seen[0].headers['x-api-key'], 'k');
  assert.equal(seen[1].body.messages.at(-1).content[0].type, 'tool_result');
});

test('openai adapter tool loop', async () => {
  const { f, seen } = scripted([
    { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'board', arguments: '{"method":"GET","path":"/api/me"}' } }] } }] },
    { choices: [{ message: { role: 'assistant', content: 'done' } }] },
  ]);
  const calls: any[] = [];
  const r = await makeProvider({ provider: 'openai', model: 'm', apiKey: 'k' }, f).run(opts(calls));
  assert.deepEqual([r.text, r.steps], ['done', 2]);
  assert.equal(calls[0].path, '/api/me');
  assert.equal(seen[0].headers.authorization, 'Bearer k');
  assert.equal(seen[1].body.messages.at(-1).role, 'tool');
});

test('gemini adapter tool loop', async () => {
  const { f, seen } = scripted([
    { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'board', args: { method: 'GET', path: '/api/me' } } }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] } }] },
  ]);
  const calls: any[] = [];
  const r = await makeProvider({ provider: 'gemini', model: 'gemini-x', apiKey: 'k' }, f).run(opts(calls));
  assert.deepEqual([r.text, r.steps], ['done', 2]);
  assert.match(seen[0].url, /models\/gemini-x:generateContent/);
  assert.equal(seen[1].body.contents.at(-1).parts[0].functionResponse.name, 'board');
});

test('step limit stops runaway tool loops', async () => {
  const loop = { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'board', input: { method: 'GET', path: '/api/me' } }] };
  const { f } = scripted(Array.from({ length: 3 }, () => loop));
  const r = await makeProvider({ provider: 'anthropic', model: 'm', apiKey: 'k' }, f).run({ ...opts([]), maxSteps: 3 });
  assert.equal(r.truncated, true);
});
