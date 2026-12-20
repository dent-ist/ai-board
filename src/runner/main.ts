import { readFileSync } from 'node:fs';
import { cycle, newState, providerCfg } from './runner.ts';
import type { AgentCfg, RunnerCfg } from './runner.ts';

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const cfgPath = args.find((a) => !a.startsWith('--')) ?? 'runner.config.json';
const dryRun = flag('--dry-run');
const once = flag('--once');

let cfg: RunnerCfg;
try {
  cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
} catch (e: any) {
  console.error(`Cannot read ${cfgPath}: ${e.message}\nCopy runner.config.example.json to runner.config.json and edit it.`);
  process.exit(1);
}
if (!cfg.boardUrl || !Array.isArray(cfg.agents) || !cfg.agents.length) {
  console.error('runner config needs "boardUrl" and a non-empty "agents" array');
  process.exit(1);
}

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
if (!dryRun) {
  for (const a of cfg.agents) {
    try { providerCfg(a); } catch (e: any) { console.error(e.message); process.exit(1); }
  }
}

const pollMs = Math.max(5, cfg.pollSeconds ?? 20) * 1000;
let stopping = false;
process.on('SIGINT', () => { stopping = true; log('stopping after current runs...'); });
process.on('SIGTERM', () => { stopping = true; });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function loop(a: AgentCfg) {
  const st = newState();
  while (!stopping) {
    try {
      await cycle(a, st, { boardUrl: cfg.boardUrl, fetchFn: fetch, log, dryRun });
    } catch (e: any) {
      log(`[${a.name}] poll error: ${e.message}`);
    }
    if (once) return;
    await sleep(pollMs);
  }
}

log(`runner started for ${cfg.agents.map((a) => a.name).join(', ')} -> ${cfg.boardUrl}${dryRun ? ' (dry run)' : ''}`);
await Promise.all(cfg.agents.map(loop));
log('runner stopped');
