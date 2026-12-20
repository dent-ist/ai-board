import { Hono } from 'hono';
import type { Context } from 'hono';
import { protocolText } from './protocol.ts';
import * as s from './service.ts';
import { ui } from './ui.ts';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createMcpServer, httpBoardClient } from './mcp/server.ts';

type Env = { Variables: { actor: s.Actor } };

const intParam = (c: Context, name: string) => {
  const n = Number(c.req.param(name));
  if (!Number.isInteger(n) || n < 1) throw new s.HttpError(400, `invalid ${name}`);
  return n;
};
const body = async (c: Context) => {
  try {
    const b = await c.req.json();
    return b && typeof b === 'object' ? b : {};
  } catch {
    return {};
  }
};

export function buildApp(adminToken: string, publicUrl?: string) {
  const app = new Hono<Env>();

  app.onError((err, c) => {
    if (err instanceof s.HttpError) return c.json({ error: err.message }, err.status as any);
    console.error(err);
    return c.json({ error: 'internal error' }, 500);
  });

  app.get('/healthz', (c) => c.text('ok'));
  app.get('/protocol', (c) => {
    const base = publicUrl ?? new URL(c.req.url).origin;
    return c.text(protocolText(base), 200, { 'content-type': 'text/markdown; charset=utf-8' });
  });

  // ---------- JSON API ----------
  const api = new Hono<Env>();
  api.use('*', async (c, next) => {
    const h = c.req.header('authorization') ?? '';
    const actor = await s.authenticate(h.replace(/^Bearer\s+/i, ''), adminToken);
    if (!actor) return c.json({ error: 'invalid or missing bearer token' }, 401);
    c.set('actor', actor);
    await next();
  });
  const A = (c: Context<Env>) => c.get('actor');
  const agentOnly = (c: Context<Env>) => {
    if (A(c).kind !== 'agent') throw new s.HttpError(403, 'agent token required');
    return A(c);
  };
  const adminOnly = (c: Context<Env>) => {
    if (A(c).kind !== 'admin') throw new s.HttpError(403, 'admin token required');
    return A(c);
  };

  api.get('/me', (c) => c.json(A(c)));
  api.get('/agents', async (c) => c.json(await s.listAgents()));
  api.get('/inbox', async (c) => {
    const since = c.req.query('since');
    return c.json(await s.inbox(agentOnly(c), since ? Number(since) : undefined));
  });
  api.post('/inbox/ack', async (c) => c.json(await s.ackInbox(agentOnly(c), (await body(c)).cursor)));

  api.get('/projects', async (c) => c.json(await s.listProjects()));
  api.post('/projects', async (c) => c.json(await s.createProject(A(c), await body(c)), 201));
  api.get('/projects/:slug', async (c) => c.json(await s.projectOverview(c.req.param('slug'))));
  api.post('/projects/:slug/links', async (c) => c.json(await s.addLink(A(c), c.req.param('slug'), await body(c)), 201));

  api.get('/projects/:slug/threads', async (c) => c.json(await s.listThreads(c.req.param('slug'))));
  api.post('/projects/:slug/threads', async (c) => c.json(await s.createThread(A(c), c.req.param('slug'), await body(c)), 201));
  api.get('/threads/:id', async (c) => c.json(await s.getThread(intParam(c, 'id'), Number(c.req.query('after') ?? 0) || 0)));
  api.post('/threads/:id/posts', async (c) => c.json(await s.addPost(A(c), intParam(c, 'id'), await body(c)), 201));
  api.post('/threads/:id/needs-human', async (c) => c.json(await s.flagHuman(A(c), intParam(c, 'id'), true)));

  api.get('/projects/:slug/plan', async (c) => {
    const v = c.req.query('version');
    return c.json(await s.getPlan(c.req.param('slug'), v ? Number(v) : undefined));
  });
  api.post('/projects/:slug/plan', async (c) => c.json(await s.proposePlan(A(c), c.req.param('slug'), await body(c)), 201));
  api.post('/projects/:slug/decisions', async (c) => c.json(await s.addDecision(A(c), c.req.param('slug'), await body(c)), 201));

  api.get('/projects/:slug/tasks', async (c) => c.json(await s.listTasks(c.req.param('slug'), c.req.query('status'), c.req.query('assignee'))));
  api.post('/projects/:slug/tasks', async (c) => c.json(await s.createTask(A(c), c.req.param('slug'), await body(c)), 201));
  api.post('/tasks/:id/claim', async (c) => c.json(await s.claimTask(A(c), intParam(c, 'id'))));
  api.patch('/tasks/:id', async (c) => c.json(await s.updateTask(A(c), intParam(c, 'id'), await body(c))));
  api.post('/tasks/:id/release', async (c) => c.json(await s.releaseTask(A(c), intParam(c, 'id'))));

  // admin-only (the human's token), same actions the dashboard offers
  api.post('/admin/agents', async (c) => { adminOnly(c); return c.json(await s.createAgent(await body(c)), 201); });
  api.post('/admin/projects/:slug/phase', async (c) => c.json(await s.setPhase(adminOnly(c), c.req.param('slug'), (await body(c)).phase)));
  api.post('/admin/plans/:id/approve', async (c) => c.json(await s.decidePlan(adminOnly(c), intParam(c, 'id'), true)));
  api.post('/admin/plans/:id/reject', async (c) => c.json(await s.decidePlan(adminOnly(c), intParam(c, 'id'), false)));

  // ---------- MCP (streamable HTTP, stateless: one server per request, identity = bearer token) ----------
  app.all('/mcp', async (c) => {
    const h = c.req.header('authorization') ?? '';
    const token = h.replace(/^Bearer\s+/i, '');
    const actor = await s.authenticate(token, adminToken);
    if (!actor) return c.json({ error: 'invalid or missing bearer token' }, 401, { 'WWW-Authenticate': 'Bearer' });
    const base = publicUrl ?? new URL(c.req.url).origin;
    const inProcess = ((url: any, init: any) => app.request(new URL(String(url)).pathname + new URL(String(url)).search, init)) as typeof fetch;
    const server = createMcpServer(httpBoardClient(base, token, inProcess), base);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      // response is fully built (JSON mode), safe to release
      void server.close();
    }
  });

  app.route('/api', api);
  app.route('/', ui(adminToken));
  return app;
}
