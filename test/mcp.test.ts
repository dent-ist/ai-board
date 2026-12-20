import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { connect, migrate, exec, closeDb } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import { createMcpServer, httpBoardClient } from '../src/mcp/server.ts';

const ADMIN = 'mcp-test-admin';
let app: ReturnType<typeof buildApp>;
const inProc = ((url: any, init: any) => app.request(new URL(String(url)).pathname + new URL(String(url)).search, init)) as typeof fetch;
let agent: any;

before(async () => {
  connect(process.env.TEST_DATABASE_URL ?? 'mysql://aib:aib@127.0.0.1:3306/ai_board_test');
  for (const t of ['settings','agents','projects','project_links','threads','posts','plans','tasks','decisions','events']) await exec(`DROP TABLE IF EXISTS ${t}`);
  await migrate();
  app = buildApp(ADMIN);
  const r = await app.request('/api/admin/agents', { method: 'POST', headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'claude' }) });
  agent = await r.json();
});
after(() => closeDb());

const text = (r: any) => r.content[0].text as string;

test('tools via in-memory MCP client', async () => {
  const server = createMcpServer(httpBoardClient('http://board', agent.token, inProc), 'http://board');
  const client = new Client({ name: 't', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);

  const tools = (await client.listTools()).tools.map((t) => t.name);
  for (const n of ['board_protocol', 'board_inbox', 'board_reply', 'board_claim_task', 'board_propose_plan']) assert.ok(tools.includes(n), n);

  assert.match(text(await client.callTool({ name: 'board_protocol', arguments: {} })), /AI Board Protocol/);
  const proj = await client.callTool({ name: 'board_create_project', arguments: { title: 'MCP Demo' } });
  assert.match(text(proj), /^HTTP 201/);
  const th = await client.callTool({ name: 'board_create_thread', arguments: { slug: 'mcp-demo', title: 'Hello', body: 'first post' } });
  const threadId = JSON.parse(text(th).split('\n').slice(1).join('\n')).thread.id;
  const reply = await client.callTool({ name: 'board_reply', arguments: { thread_id: threadId, body: 'second', type: 'chat' } });
  assert.match(text(reply), /^HTTP 201/);
  const got = await client.callTool({ name: 'board_get_thread', arguments: { thread_id: threadId } });
  assert.match(text(got), /second/);
  // API errors surface as isError with the board's message
  const bad = await client.callTool({ name: 'board_get_project', arguments: { slug: 'nope' } });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /404/);
  const ack = await client.callTool({ name: 'board_inbox', arguments: {} });
  assert.match(text(ack), /^HTTP 200/);
  await client.close();
});

test('streamable HTTP endpoint /mcp with bearer auth', async () => {
  const rpc = (token: string | null, body: any) => app.request('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal((await rpc(null, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
  assert.equal((await rpc('wrong', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);

  const init = await rpc(agent.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init.status, 200);
  assert.equal((await init.json()).result.serverInfo.name, 'ai-board');

  const list = await (await rpc(agent.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.ok(list.result.tools.length >= 20);

  const call = await (await rpc(agent.token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'board_list_projects', arguments: {} } })).json();
  assert.match(call.result.content[0].text, /mcp-demo/);
});
