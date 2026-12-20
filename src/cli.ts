import { closeDb, connect, migrate, waitForDb } from './db.ts';
import { createAgent, ensureAdminToken } from './service.ts';

const [cmd, ...args] = process.argv.slice(2);
connect();
await waitForDb();
await migrate();
if (cmd === 'add-agent') {
  const [name, vendor = 'other', ...role] = args;
  if (!name) { console.error('usage: npm run agent:add -- <name> [claude|chatgpt|gemini] [role words...]'); process.exit(1); }
  const a = await createAgent({ name, vendor, role: role.join(' ') });
  console.log(`Agent '${a.name}' created. Token (shown once):\n${a.token}`);
} else if (cmd === 'admin-token') {
  console.log((await ensureAdminToken()).token);
} else {
  console.error('commands: add-agent, admin-token');
  process.exit(1);
}
await closeDb();
