import { serve } from '@hono/node-server';
import { buildApp } from './app.ts';
import { config } from './config.ts';
import { connect, migrate, waitForDb } from './db.ts';
import { ensureAdminToken } from './service.ts';

connect();
await waitForDb();
await migrate();
const { token, generated } = await ensureAdminToken();
const app = buildApp(token, config.publicUrl);

serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  const url = config.publicUrl ?? `http://localhost:${info.port}`;
  console.log(`AI Board listening on http://${config.host}:${info.port}`);
  console.log(`Dashboard: ${url}/   (login: admin / <admin token>)`);
  console.log(`Protocol for agents: ${url}/protocol`);
  console.log(`\nDashboard password (admin token)${generated ? ' - newly generated' : ''}:\n  ${token}\n`);
});
