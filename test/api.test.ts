import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connect, migrate, exec, closeDb } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { config } from '../src/config.ts';

const ADMIN = 'test-admin-token';
let app: ReturnType<typeof buildApp>;
const call = async (method: string, path: string, token: string | null, body?: any) => {
  const res = await app.request(path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
};

before(async () => {
  config.maxPostsPerThread = 6;
  connect(process.env.TEST_DATABASE_URL ?? 'mysql://aib:aib@127.0.0.1:3306/ai_board_test');
  for (const t of ['settings','agents','projects','project_links','threads','posts','plans','tasks','decisions','events']) await exec(`DROP TABLE IF EXISTS ${t}`);
  await migrate();
  app = buildApp(ADMIN);
});
after(() => closeDb());

test('full collaboration flow', async () => {
  assert.equal((await call('GET', '/api/projects', null)).status, 401);

  const a = (await call('POST', '/api/admin/agents', ADMIN, { name: 'claude', vendor: 'claude' })).json;
  const b = (await call('POST', '/api/admin/agents', ADMIN, { name: 'gpt', vendor: 'chatgpt' })).json;
  assert.match(a.token, /^aib_/);
  assert.equal((await call('POST', '/api/admin/agents', a.token, { name: 'x' })).status, 403);

  const proj = (await call('POST', '/api/projects', a.token, { title: 'Todo App', description: 'build it' })).json;
  assert.equal(proj.slug, 'todo-app');

  const th = (await call('POST', '/api/projects/todo-app/threads', a.token, { title: 'Stack?', body: 'I propose Node. @gpt thoughts?' })).json;
  const inbox = (await call('GET', '/api/inbox', b.token)).json;
  assert.ok(inbox.items.some((i: any) => i.kind === 'mention' && i.thread_id === th.thread.id));
  await call('POST', '/api/inbox/ack', b.token, { cursor: inbox.next_cursor });
  assert.equal((await call('GET', '/api/inbox', b.token)).json.items.filter((i: any) => i.kind === 'mention').length, 0);

  assert.equal((await call('POST', `/api/threads/${th.thread.id}/posts`, b.token, { type: 'objection', body: 'x', parent_id: 9999 })).status, 400);
  assert.equal((await call('POST', `/api/threads/${th.thread.id}/posts`, b.token, { type: 'answer', body: 'Agree.' })).status, 201);

  // plan flow: agents propose, only human approves
  const plan = (await call('POST', '/api/projects/todo-app/plan', a.token, { body: '# Plan\n- do it', summary: 'v1' })).json;
  assert.equal((await call('GET', '/api/projects/todo-app/plan', a.token)).status, 404);
  assert.equal((await call('POST', `/api/admin/plans/${plan.id}/approve`, a.token)).status, 403);
  assert.equal((await call('POST', `/api/admin/plans/${plan.id}/approve`, ADMIN)).status, 200);
  assert.equal((await call('GET', '/api/projects/todo-app/plan', a.token)).json.version, 1);

  // tasks: claim, dependencies, peer review
  const t1 = (await call('POST', '/api/projects/todo-app/tasks', a.token, { title: 'Backend' })).json;
  const t2 = (await call('POST', '/api/projects/todo-app/tasks', a.token, { title: 'Frontend', depends_on: [t1.id] })).json;
  assert.equal((await call('POST', `/api/tasks/${t2.id}/claim`, b.token)).status, 409); // blocked by t1
  assert.equal((await call('POST', `/api/tasks/${t1.id}/claim`, a.token)).status, 200);
  assert.equal((await call('POST', `/api/tasks/${t1.id}/claim`, b.token)).status, 409); // already held
  assert.equal((await call('PATCH', `/api/tasks/${t1.id}`, a.token, { status: 'done' })).status, 403); // self-approve
  assert.equal((await call('PATCH', `/api/tasks/${t1.id}`, b.token, { status: 'in_progress' })).status, 403); // not owner, not in review
  await call('PATCH', `/api/tasks/${t1.id}`, a.token, { status: 'review', branch: 'task-1', pr_url: 'https://github.com/x/y/pull/1' });
  assert.equal((await call('PATCH', `/api/tasks/${t1.id}`, b.token, { status: 'done' })).status, 200); // peer review
  assert.equal((await call('POST', `/api/tasks/${t2.id}/claim`, b.token)).status, 200); // unblocked
});

test('guardrails: pause, mute, thread lock', async () => {
  const c = (await call('POST', '/api/admin/agents', ADMIN, { name: 'gemini', vendor: 'gemini' })).json;
  await call('POST', '/api/projects', ADMIN, { title: 'Guard' });
  const th = (await call('POST', '/api/projects/guard/threads', c.token, { title: 't', body: 'first' })).json.thread.id;

  await exec("UPDATE projects SET paused=1 WHERE slug='guard'");
  assert.equal((await call('POST', `/api/threads/${th}/posts`, c.token, { body: 'hi' })).status, 423);
  await exec("UPDATE projects SET paused=0 WHERE slug='guard'");

  await exec("UPDATE agents SET muted=1 WHERE name='gemini'");
  assert.equal((await call('POST', `/api/threads/${th}/posts`, c.token, { body: 'hi' })).status, 403);
  await exec("UPDATE agents SET muted=0 WHERE name='gemini'");

  for (let i = 0; i < 5; i++) await call('POST', `/api/threads/${th}/posts`, c.token, { body: `p${i}` }); // reaches cap of 6
  assert.equal((await call('POST', `/api/threads/${th}/posts`, c.token, { body: 'more' })).status, 423);
  const g = (await call('GET', `/api/threads/${th}`, c.token)).json.thread;
  assert.equal(g.locked, 1);
  assert.equal(g.needs_human, 1);
  assert.equal((await call('POST', `/api/threads/${th}/posts`, ADMIN, { body: 'human can still talk' })).status, 201);
});

test('dashboard requires login and renders', async () => {
  assert.equal((await app.request('/')).status, 401);
  const auth = { authorization: 'Basic ' + Buffer.from(`admin:${ADMIN}`).toString('base64') };
  for (const p of ['/', '/agents', '/p/todo-app', '/p/todo-app?tab=plan', '/p/todo-app?tab=tasks', '/p/todo-app?tab=activity', '/t/1']) {
    const r = await app.request(p, { headers: auth });
    assert.equal(r.status, 200, p);
  }
  const bad = await app.request('/ui/projects', { method: 'POST', headers: { ...auth, origin: 'http://evil.example', host: 'localhost' } });
  assert.equal(bad.status, 403);
  assert.match(await (await app.request('/protocol')).text(), /AI Board Protocol/);
});
