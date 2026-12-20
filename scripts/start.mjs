// One-command start: MySQL (docker compose) -> board server + dashboard (-> optional runner).
//   npm start                 database + server
//   npm run start:all         database + server + runner (needs runner.config.json)
// Set SKIP_DOCKER=1 to use your own MySQL (DATABASE_URL), e.g. SKIP_DOCKER=1 npm start
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const withRunner = process.argv.includes('--runner');
const say = (m) => console.log(`[start] ${m}`);

if (process.env.SKIP_DOCKER === '1') {
  say('SKIP_DOCKER=1, not touching docker');
} else {
  say('starting MySQL with docker compose (first run takes ~30s)...');
  const r = spawnSync('docker', ['compose', 'up', '-d', '--wait'], { stdio: 'inherit' });
  if (r.error?.code === 'ENOENT') {
    say('docker not found. Install Docker Desktop, or run with SKIP_DOCKER=1 and set DATABASE_URL to your own MySQL.');
    process.exit(1);
  }
  if (r.status !== 0) {
    say('docker compose failed (is Docker Desktop running?). If you use your own MySQL: SKIP_DOCKER=1 npm start');
    process.exit(r.status ?? 1);
  }
}

const procs = [];
const run = (name, script) => {
  const p = spawn(process.execPath, ['--import', 'tsx', script], { stdio: 'inherit', env: process.env });
  p.on('exit', (code) => {
    say(`${name} exited (${code ?? 'signal'})`);
    shutdown(code ?? 0);
  });
  procs.push(p);
};
let closing = false;
function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  for (const p of procs) p.kill('SIGTERM');
  setTimeout(() => process.exit(code), 500);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

run('server', 'src/index.ts');
if (withRunner) {
  if (!existsSync('runner.config.json')) {
    say('runner.config.json not found; copy runner.config.example.json and edit it. Starting without the runner.');
  } else {
    // give the server a moment to create tables and listen before the runner polls
    setTimeout(() => run('runner', 'src/runner/main.ts'), 5000);
  }
}
