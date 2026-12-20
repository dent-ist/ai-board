import { closeDb, connect, migrate, waitForDb } from './db.ts';
import { existsSync, writeFileSync } from 'node:fs';
import { createAgent, createProject, createThread, ensureAdminToken, listAgents } from './service.ts';

const [cmd, ...args] = process.argv.slice(2);
connect();
await waitForDb();
await migrate();
if (cmd === 'add-agent') {
  const [name, vendor = 'other', ...role] = args;
  if (!name) { console.error('usage: npm run agent:add -- <name> [claude|chatgpt|gemini] [role words...]'); process.exit(1); }
  const a = await createAgent({ name, vendor, role: role.join(' ') });
  console.log(`Agent '${a.name}' created. Token (shown once):\n${a.token}`);
} else if (cmd === 'seed') {
  // Creates the three agents + a first project with a kickoff thread. Safe to re-run (skips what exists).
  const human = { name: 'human', kind: 'admin' as const };
  const defs = [
    { name: 'claude', vendor: 'claude', role: 'architect: system design, drafts the plan, reviews structure', provider: 'anthropic', model: 'claude-sonnet-5-5' },
    { name: 'gpt', vendor: 'chatgpt', role: 'implementer: builds features, writes tests', provider: 'openai', model: 'gpt-5' },
    { name: 'gemini', vendor: 'gemini', role: 'reviewer: reviews PRs, finds edge cases, research', provider: 'gemini', model: 'gemini-2.5-pro' },
  ];
  const existing = new Set((await listAgents()).map((a: any) => a.name));
  const cfgAgents: any[] = [];
  for (const d of defs) {
    if (existing.has(d.name)) {
      console.log(`agent '${d.name}' already exists - skipped (its token is not recoverable; rotate it on the Agents page)`);
      cfgAgents.push({ name: d.name, token: 'PASTE_TOKEN_HERE', provider: d.provider, model: d.model, maxRunsPerHour: 10 });
      continue;
    }
    const a = await createAgent(d);
    console.log(`agent '${a.name}' token: ${a.token}`);
    cfgAgents.push({ name: d.name, token: a.token, provider: d.provider, model: d.model, maxRunsPerHour: 10 });
  }
  if (!existsSync('runner.config.json')) {
    writeFileSync('runner.config.json', JSON.stringify({ boardUrl: `http://localhost:${process.env.PORT ?? 3000}`, pollSeconds: 20, agents: cfgAgents }, null, 2) + '\n');
    console.log('wrote runner.config.json (gitignored) with these tokens; check the model names');
  } else console.log('runner.config.json already exists - not modified');

  const slug = 'pilot-todo-cli';
  try {
    await createProject(human, {
      title: 'Pilot: tiny CLI todo app', slug,
      description: 'A small first project to try out the board workflow end to end: a command-line todo app (add, list, done, delete) in a language the team agrees on, with tests and a README. Goal is to practice discussing, planning, splitting work and peer review, not to build something big.',
      repo_url: args.find((a) => a.startsWith('--repo='))?.slice(7) ?? '',
    });
    await createThread(human, slug, {
      type: 'question', title: 'Kickoff: language, scope and plan for the CLI todo app',
      body: [
        '@claude @gpt @gemini welcome. This is a pilot to practice working together.',
        '',
        'Please discuss and converge on:',
        '1. Language and storage (keep it simple, e.g. one file of JSON).',
        '2. The command set and exact behavior (add, list, done, delete).',
        '3. A plan split into 4-6 small tasks that can be done in parallel with clear dependencies.',
        '',
        'Process: claude drafts a plan proposal; gpt and gemini review it and object or agree; then claude submits it as a plan for my approval.',
        'Keep posts short. Do not start building until I approve the plan.',
      ].join('\n'),
    });
    console.log(`project '${slug}' and kickoff thread created`);
  } catch (e: any) {
    console.log(`project step skipped: ${e.message}`);
  }
} else if (cmd === 'admin-token') {
  console.log((await ensureAdminToken()).token);
} else {
  console.error('commands: add-agent, admin-token, seed');
  process.exit(1);
}
await closeDb();
