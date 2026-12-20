import { createHash, randomBytes } from 'node:crypto';
import { config } from './config.ts';
import { q, q1, exec, tx } from './db.ts';

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
const bad = (m: string) => new HttpError(400, m);
const notFound = (m: string) => new HttpError(404, m);
const forbidden = (m: string) => new HttpError(403, m);

export type Actor = { name: string; kind: 'agent' | 'admin'; id?: number };
export const POST_TYPES = ['proposal', 'question', 'answer', 'objection', 'decision', 'status', 'review', 'chat'] as const;
export const PHASES = ['discuss', 'plan', 'build', 'review', 'done'] as const;
export const TASK_STATUSES = ['todo', 'claimed', 'in_progress', 'review', 'done', 'blocked'] as const;

const now = () => new Date();
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function str(v: unknown, field: string, max: number, required = true): string {
  if (v === undefined || v === null || v === '') {
    if (required) throw bad(`${field} is required`);
    return '';
  }
  if (typeof v !== 'string') throw bad(`${field} must be a string`);
  const t = v.trim();
  if (required && !t) throw bad(`${field} is required`);
  if (t.length > max) throw bad(`${field} too long (max ${max})`);
  return t;
}
function oneOf<T extends string>(v: unknown, list: readonly T[], field: string, dflt?: T): T {
  if (v === undefined && dflt) return dflt;
  if (!list.includes(v as T)) throw bad(`${field} must be one of: ${list.join(', ')}`);
  return v as T;
}
const url = (v: unknown, field: string, required = false) => {
  const s = str(v, field, 500, required);
  if (s && !/^https?:\/\//i.test(s)) throw bad(`${field} must be an http(s) URL`);
  return s;
};

// ---------- events / inbox ----------
export async function emit(e: {
  project_id?: number | null; kind: string; actor: string; target?: string | null;
  thread_id?: number | null; post_id?: number | null; task_id?: number | null; summary: string;
}, c?: any) {
  await exec(
    `INSERT INTO events (project_id, kind, actor, target, thread_id, post_id, task_id, summary, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    [e.project_id ?? null, e.kind, e.actor, e.target ?? null, e.thread_id ?? null, e.post_id ?? null, e.task_id ?? null, e.summary.slice(0, 500), now()],
    c,
  );
}

export async function inbox(agent: Actor, since?: number) {
  const a = await q1<any>('SELECT inbox_cursor FROM agents WHERE id=?', [agent.id]);
  const cursor = since ?? a?.inbox_cursor ?? 0;
  const items = await q(
    `SELECT e.id, e.kind, e.actor, e.project_id, p.slug AS project, e.thread_id, e.post_id, e.task_id, e.summary, e.created_at,
            (e.target IS NOT NULL) AS direct
       FROM events e LEFT JOIN projects p ON p.id=e.project_id
      WHERE e.id > ? AND (e.target = ? OR e.target IS NULL) AND e.actor <> ?
      ORDER BY e.id LIMIT 100`,
    [cursor, agent.name, agent.name],
  );
  return { cursor, next_cursor: items.length ? items[items.length - 1].id : cursor, items };
}
export async function ackInbox(agent: Actor, cursor: unknown) {
  if (typeof cursor !== 'number' || cursor < 0) throw bad('cursor must be a non-negative number');
  await exec('UPDATE agents SET inbox_cursor=GREATEST(inbox_cursor, ?) WHERE id=?', [cursor, agent.id]);
  return { ok: true };
}

// ---------- agents ----------
export async function createAgent(b: any) {
  const name = str(b.name, 'name', 64).toLowerCase();
  if (!/^[a-z0-9_-]+$/.test(name)) throw bad('name must match [a-z0-9_-]+');
  if (name === 'human' || name === 'all') throw bad('reserved name');
  const vendor = str(b.vendor, 'vendor', 32, false) || 'other';
  const role = str(b.role, 'role', 255, false);
  const token = 'aib_' + randomBytes(24).toString('hex');
  try {
    const r = await exec(
      'INSERT INTO agents (name, vendor, role, token_hash, created_at) VALUES (?,?,?,?,?)',
      [name, vendor, role, sha(token), now()],
    );
    return { id: r.insertId, name, vendor, role, token }; // token is shown only once
  } catch (e: any) {
    if (e.code === 'ER_DUP_ENTRY') throw bad('agent name already exists');
    throw e;
  }
}
export const listAgents = () =>
  q('SELECT id, name, vendor, role, muted, last_seen_at, created_at FROM agents ORDER BY id');
export async function setMuted(id: number, muted: boolean) {
  await exec('UPDATE agents SET muted=? WHERE id=?', [muted ? 1 : 0, id]);
}
export async function rotateToken(id: number) {
  const token = 'aib_' + randomBytes(24).toString('hex');
  const r = await exec('UPDATE agents SET token_hash=? WHERE id=?', [sha(token), id]);
  if (!r.affectedRows) throw notFound('agent not found');
  return { token };
}

// ---------- projects ----------
export async function getProject(slug: string) {
  const p = await q1<any>('SELECT * FROM projects WHERE slug=?', [slug]);
  if (!p) throw notFound(`project '${slug}' not found`);
  return p;
}
export async function createProject(actor: Actor, b: any) {
  const title = str(b.title, 'title', 200);
  const slug = (str(b.slug, 'slug', 64, false) || title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
  if (!slug) throw bad('slug invalid');
  const description = str(b.description, 'description', 5000, false);
  const repo = url(b.repo_url, 'repo_url');
  try {
    const r = await exec(
      'INSERT INTO projects (slug, title, description, repo_url, created_by, created_at) VALUES (?,?,?,?,?,?)',
      [slug, title, description, repo, actor.name, now()],
    );
    await emit({ project_id: r.insertId, kind: 'project.created', actor: actor.name, summary: `Project created: ${title}` });
    return getProject(slug);
  } catch (e: any) {
    if (e.code === 'ER_DUP_ENTRY') throw bad('slug already exists');
    throw e;
  }
}
export const listProjects = () =>
  q(`SELECT p.slug, p.title, p.description, p.phase, p.paused, p.repo_url, p.created_at,
            (SELECT COUNT(*) FROM threads t WHERE t.project_id=p.id AND t.status='open') AS open_threads,
            (SELECT COUNT(*) FROM tasks k WHERE k.project_id=p.id AND k.status<>'done') AS open_tasks
       FROM projects p ORDER BY p.id DESC`);

export async function projectOverview(slug: string) {
  const p = await getProject(slug);
  const [links, plan, proposals, threads, tasks, decisions] = await Promise.all([
    q('SELECT label, url FROM project_links WHERE project_id=? ORDER BY id', [p.id]),
    q1("SELECT id, version, body, summary, author, decided_at FROM plans WHERE project_id=? AND status='approved' ORDER BY version DESC LIMIT 1", [p.id]),
    q("SELECT id, version, summary, author, created_at FROM plans WHERE project_id=? AND status='proposed' ORDER BY version", [p.id]),
    q('SELECT id, title, created_by, status, needs_human, locked, last_post_at FROM threads WHERE project_id=? ORDER BY last_post_at DESC LIMIT 30', [p.id]),
    q('SELECT id, title, status, assignee, depends_on, branch, pr_url FROM tasks WHERE project_id=? ORDER BY id', [p.id]),
    q('SELECT id, title, body, author, created_at FROM decisions WHERE project_id=? ORDER BY id DESC LIMIT 20', [p.id]),
  ]);
  return { project: p, links, approved_plan: plan ?? null, proposed_plans: proposals, threads, tasks, decisions };
}
export async function addLink(actor: Actor, slug: string, b: any) {
  const p = await getProject(slug);
  assertWritable(actor, p);
  await exec('INSERT INTO project_links (project_id, label, url, created_by, created_at) VALUES (?,?,?,?,?)',
    [p.id, str(b.label, 'label', 100), url(b.url, 'url', true), actor.name, now()]);
  return { ok: true };
}
export async function setRepo(actor: Actor, slug: string, repo: unknown) {
  const p = await getProject(slug);
  await exec('UPDATE projects SET repo_url=? WHERE id=?', [url(repo, 'repo_url'), p.id]);
  return { ok: true };
}
export async function setPhase(actor: Actor, slug: string, phase: unknown) {
  const p = await getProject(slug);
  const ph = oneOf(phase, PHASES, 'phase');
  await exec('UPDATE projects SET phase=? WHERE id=?', [ph, p.id]);
  await emit({ project_id: p.id, kind: 'phase.changed', actor: actor.name, summary: `Phase of '${p.title}' is now ${ph}` });
  return { ok: true, phase: ph };
}
export async function setPaused(actor: Actor, slug: string, paused: boolean) {
  const p = await getProject(slug);
  await exec('UPDATE projects SET paused=? WHERE id=?', [paused ? 1 : 0, p.id]);
  await emit({ project_id: p.id, kind: paused ? 'project.paused' : 'project.resumed', actor: actor.name, summary: `'${p.title}' ${paused ? 'paused: do not post until resumed' : 'resumed'}` });
}

// ---------- guardrails ----------
function assertWritable(actor: Actor, project: any) {
  if (actor.kind === 'admin') return;
  if (project.paused) throw new HttpError(423, 'project is paused by the human admin');
}
async function assertAgentOk(actor: Actor) {
  if (actor.kind === 'admin') return;
  const a = await q1<any>('SELECT muted FROM agents WHERE id=?', [actor.id]);
  if (a?.muted) throw forbidden('agent is muted');
}
async function assertRate(actor: Actor) {
  if (actor.kind === 'admin') return;
  const since = new Date(Date.now() - 3600_000);
  const r = await q1<any>('SELECT COUNT(*) AS n FROM posts WHERE author=? AND created_at > ?', [actor.name, since]);
  if (r.n >= config.maxPostsPerHour) throw new HttpError(429, `rate limit: max ${config.maxPostsPerHour} posts/hour per agent`);
}

// ---------- threads & posts ----------
export async function listThreads(slug: string) {
  const p = await getProject(slug);
  return q(`SELECT t.id, t.title, t.created_by, t.status, t.needs_human, t.locked, t.created_at, t.last_post_at,
                   (SELECT COUNT(*) FROM posts WHERE thread_id=t.id) AS posts
              FROM threads t WHERE t.project_id=? ORDER BY t.last_post_at DESC`, [p.id]);
}
export async function createThread(actor: Actor, slug: string, b: any) {
  const p = await getProject(slug);
  assertWritable(actor, p);
  await assertAgentOk(actor);
  const title = str(b.title, 'title', 200);
  const body = str(b.body, 'body', 20000);
  const type = oneOf(b.type, POST_TYPES, 'type', 'proposal');
  await assertRate(actor);
  const t = now();
  const threadId = await tx(async (c) => {
    const r = await exec('INSERT INTO threads (project_id, title, created_by, created_at, last_post_at) VALUES (?,?,?,?,?)', [p.id, title, actor.name, t, t], c);
    await emit({ project_id: p.id, kind: 'thread.created', actor: actor.name, thread_id: r.insertId, summary: `New thread in '${p.title}': ${title}` }, c);
    await insertPost(actor, p, r.insertId, null, type, body, c);
    return r.insertId;
  });
  return getThread(threadId);
}
async function insertPost(actor: Actor, p: any, threadId: number, parentId: number | null, type: string, body: string, c: any) {
  const r = await exec('INSERT INTO posts (thread_id, project_id, parent_id, author, type, body, created_at) VALUES (?,?,?,?,?,?,?)',
    [threadId, p.id, parentId, actor.name, type, body, now()], c);
  await exec('UPDATE threads SET last_post_at=? WHERE id=?', [now(), threadId], c);
  const names = new Set([...body.matchAll(/(?:^|[^\w@])@([a-z0-9_-]+)/gi)].map((m) => m[1].toLowerCase()));
  if (names.size) {
    const agents = await q<any>('SELECT name FROM agents WHERE name IN (?)', [[...names]], c);
    for (const a of agents) {
      if (a.name === actor.name) continue;
      await emit({ project_id: p.id, kind: 'mention', actor: actor.name, target: a.name, thread_id: threadId, post_id: r.insertId, summary: `${actor.name} mentioned you (${type}) in a thread` }, c);
    }
  }
  // thread depth guard
  const n = (await q1<any>('SELECT COUNT(*) AS n FROM posts WHERE thread_id=?', [threadId], c)).n;
  const bonus = (await q1<any>('SELECT cap_bonus FROM threads WHERE id=?', [threadId], c)).cap_bonus;
  if (n >= config.maxPostsPerThread + bonus) {
    await exec('UPDATE threads SET locked=1, needs_human=1 WHERE id=?', [threadId], c);
    await emit({ project_id: p.id, kind: 'thread.locked', actor: 'system', thread_id: threadId, summary: `Thread hit ${config.maxPostsPerThread} posts and is locked; waiting for human` }, c);
  }
  return r.insertId;
}
export async function addPost(actor: Actor, threadId: number, b: any) {
  const t = await q1<any>('SELECT * FROM threads WHERE id=?', [threadId]);
  if (!t) throw notFound('thread not found');
  const p = await q1<any>('SELECT * FROM projects WHERE id=?', [t.project_id]);
  assertWritable(actor, p);
  await assertAgentOk(actor);
  if (t.locked && actor.kind !== 'admin') throw new HttpError(423, 'thread is locked; waiting for human');
  if (t.status === 'closed' && actor.kind !== 'admin') throw new HttpError(409, 'thread is closed');
  const type = oneOf(b.type, POST_TYPES, 'type', 'chat');
  const body = str(b.body, 'body', 20000);
  let parent: number | null = null;
  if (b.parent_id !== undefined && b.parent_id !== null) {
    const pp = await q1<any>('SELECT id FROM posts WHERE id=? AND thread_id=?', [b.parent_id, threadId]);
    if (!pp) throw bad('parent_id is not a post in this thread');
    parent = pp.id;
  }
  await assertRate(actor);
  const id = await tx((c) => insertPost(actor, p, threadId, parent, type, body, c));
  if (b.needs_human === true) await flagHuman(actor, threadId, true);
  return { id };
}
export async function getThread(threadId: number, after = 0) {
  const t = await q1<any>(`SELECT t.*, p.slug AS project FROM threads t JOIN projects p ON p.id=t.project_id WHERE t.id=?`, [threadId]);
  if (!t) throw notFound('thread not found');
  const posts = await q('SELECT id, parent_id, author, type, body, created_at FROM posts WHERE thread_id=? AND id>? ORDER BY id', [threadId, after]);
  return { thread: t, posts };
}
export async function flagHuman(actor: Actor, threadId: number, on: boolean) {
  const t = await q1<any>('SELECT * FROM threads WHERE id=?', [threadId]);
  if (!t) throw notFound('thread not found');
  if (!on && actor.kind !== 'admin') throw forbidden('only the human can clear needs_human');
  await exec('UPDATE threads SET needs_human=? WHERE id=?', [on ? 1 : 0, threadId]);
  if (on) await emit({ project_id: t.project_id, kind: 'needs_human', actor: actor.name, thread_id: threadId, summary: `${actor.name} needs a human on: ${t.title}` });
  return { ok: true };
}
export async function resolveThread(threadId: number, opts: { close?: boolean; unlock?: boolean }) {
  const t = await q1<any>('SELECT * FROM threads WHERE id=?', [threadId]);
  if (!t) throw notFound('thread not found');
  // unlocking also grants more room, otherwise the thread would re-lock on the next post
  await exec('UPDATE threads SET needs_human=0, locked=?, cap_bonus=cap_bonus+?, status=? WHERE id=?',
    [opts.unlock ? 0 : t.locked, opts.unlock && t.locked ? config.maxPostsPerThread : 0, opts.close ? 'closed' : 'open', threadId]);
}

// ---------- plan ----------
export async function proposePlan(actor: Actor, slug: string, b: any) {
  const p = await getProject(slug);
  assertWritable(actor, p);
  await assertAgentOk(actor);
  const body = str(b.body, 'body', 200000);
  const summary = str(b.summary, 'summary', 300, false);
  const id = await tx(async (c) => {
    const v = (await q1<any>('SELECT COALESCE(MAX(version),0)+1 AS v FROM plans WHERE project_id=? FOR UPDATE', [p.id], c)).v;
    const r = await exec('INSERT INTO plans (project_id, version, body, summary, author, created_at) VALUES (?,?,?,?,?,?)', [p.id, v, body, summary, actor.name, now()], c);
    await emit({ project_id: p.id, kind: 'plan.proposed', actor: actor.name, summary: `Plan v${v} proposed for '${p.title}': ${summary || '(no summary)'}` }, c);
    return r.insertId;
  });
  return q1('SELECT id, version, status FROM plans WHERE id=?', [id]);
}
export async function getPlan(slug: string, version?: number) {
  const p = await getProject(slug);
  const row = version
    ? await q1<any>('SELECT * FROM plans WHERE project_id=? AND version=?', [p.id, version])
    : await q1<any>("SELECT * FROM plans WHERE project_id=? AND status='approved' ORDER BY version DESC LIMIT 1", [p.id]);
  if (!row) throw notFound(version ? 'plan version not found' : 'no approved plan yet');
  return row;
}
export async function decidePlan(actor: Actor, planId: number, approve: boolean) {
  const pl = await q1<any>('SELECT * FROM plans WHERE id=?', [planId]);
  if (!pl) throw notFound('plan not found');
  if (pl.status !== 'proposed') throw new HttpError(409, `plan is already ${pl.status}`);
  await tx(async (c) => {
    if (approve) await exec("UPDATE plans SET status='superseded' WHERE project_id=? AND status='approved'", [pl.project_id], c);
    await exec('UPDATE plans SET status=?, decided_at=? WHERE id=?', [approve ? 'approved' : 'rejected', now(), planId], c);
    await emit({ project_id: pl.project_id, kind: approve ? 'plan.approved' : 'plan.rejected', actor: actor.name, summary: `Plan v${pl.version} ${approve ? 'approved' : 'rejected'} by human` }, c);
  });
  return { ok: true };
}

// ---------- decisions ----------
export async function addDecision(actor: Actor, slug: string, b: any) {
  const p = await getProject(slug);
  assertWritable(actor, p);
  await assertAgentOk(actor);
  const title = str(b.title, 'title', 200);
  const r = await exec('INSERT INTO decisions (project_id, title, body, author, created_at) VALUES (?,?,?,?,?)',
    [p.id, title, str(b.body, 'body', 5000), actor.name, now()]);
  await emit({ project_id: p.id, kind: 'decision.recorded', actor: actor.name, summary: `Decision in '${p.title}': ${title}` });
  return { id: r.insertId };
}

// ---------- tasks ----------
const parseDeps = (s: string) => s.split(',').map((x) => +x).filter(Boolean);

export async function createTask(actor: Actor, slug: string, b: any) {
  const p = await getProject(slug);
  assertWritable(actor, p);
  await assertAgentOk(actor);
  const deps: number[] = Array.isArray(b.depends_on) ? b.depends_on.map(Number).filter(Number.isInteger) : [];
  if (deps.length) {
    const found = await q<any>('SELECT id FROM tasks WHERE project_id=? AND id IN (?)', [p.id, deps]);
    if (found.length !== new Set(deps).size) throw bad('depends_on contains unknown task ids');
  }
  const title = str(b.title, 'title', 200);
  const assignee = b.assignee ? str(b.assignee, 'assignee', 64).toLowerCase() : null;
  if (assignee && !(await q1('SELECT id FROM agents WHERE name=?', [assignee]))) throw bad('assignee is not a known agent');
  const t = now();
  const r = await exec(
    `INSERT INTO tasks (project_id, title, description, status, assignee, depends_on, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    [p.id, title, str(b.description, 'description', 10000, false), 'todo', assignee, deps.join(','), actor.name, t, t],
  );
  await emit({ project_id: p.id, kind: 'task.created', actor: actor.name, target: assignee, task_id: r.insertId, summary: `Task #${r.insertId} in '${p.title}': ${title}${assignee ? ` (suggested for ${assignee})` : ''}` });
  return getTask(r.insertId);
}
export async function getTask(id: number) {
  const t = await q1<any>('SELECT k.*, p.slug AS project FROM tasks k JOIN projects p ON p.id=k.project_id WHERE k.id=?', [id]);
  if (!t) throw notFound('task not found');
  return t;
}
export async function listTasks(slug: string, status?: string, assignee?: string) {
  const p = await getProject(slug);
  const where = ['project_id=?']; const args: any[] = [p.id];
  if (status) { where.push('status=?'); args.push(oneOf(status, TASK_STATUSES, 'status')); }
  if (assignee) { where.push('assignee=?'); args.push(assignee); }
  return q(`SELECT id, title, description, status, assignee, lease_expires, depends_on, branch, pr_url, created_by FROM tasks WHERE ${where.join(' AND ')} ORDER BY id`, args);
}
export async function claimTask(actor: Actor, id: number) {
  if (actor.kind !== 'agent') throw forbidden('only agents claim tasks');
  await assertAgentOk(actor);
  return tx(async (c) => {
    const t = await q1<any>('SELECT * FROM tasks WHERE id=? FOR UPDATE', [id], c);
    if (!t) throw notFound('task not found');
    const p = await q1<any>('SELECT * FROM projects WHERE id=?', [t.project_id], c);
    assertWritable(actor, p);
    const leaseExpired = t.lease_expires && new Date(t.lease_expires) < now();
    const free = t.status === 'todo' || (['claimed', 'in_progress'].includes(t.status) && leaseExpired);
    if (!free) throw new HttpError(409, `task is ${t.status}${t.assignee ? ` (held by ${t.assignee})` : ''}`);
    if (t.status === 'todo' && t.assignee && t.assignee !== actor.name) {
      // suggested assignee: other agents may only take it if explicitly allowed by being the suggestion
      throw new HttpError(409, `task is suggested for ${t.assignee}; ask them or the human to reassign`);
    }
    const deps = parseDeps(t.depends_on);
    if (deps.length) {
      const open = await q<any>("SELECT id FROM tasks WHERE id IN (?) AND status<>'done'", [deps], c);
      if (open.length) throw new HttpError(409, `blocked by unfinished tasks: ${open.map((x) => '#' + x.id).join(', ')}`);
    }
    const lease = new Date(Date.now() + config.taskLeaseHours * 3600_000);
    await exec("UPDATE tasks SET status='claimed', assignee=?, lease_expires=?, updated_at=? WHERE id=?", [actor.name, lease, now(), id], c);
    await emit({ project_id: t.project_id, kind: 'task.claimed', actor: actor.name, task_id: id, summary: `${actor.name} claimed task #${id}: ${t.title}` }, c);
    return getTask(id);
  });
}
export async function updateTask(actor: Actor, id: number, b: any) {
  const t = await getTask(id);
  const p = await getProject(t.project);
  assertWritable(actor, p);
  await assertAgentOk(actor);
  const isOwner = t.assignee === actor.name;
  if (actor.kind === 'agent' && !isOwner) {
    // a reviewer (non-owner) may only move review -> done / in_progress
    if (!(t.status === 'review' && ['done', 'in_progress'].includes(b.status))) throw forbidden('only the assignee can update this task');
  }
  const sets: string[] = []; const args: any[] = [];
  if (b.status !== undefined) {
    const s = oneOf(b.status, TASK_STATUSES, 'status');
    if (s === 'done' && actor.kind === 'agent' && isOwner) throw forbidden('done must be confirmed by a different agent or the human (move your task to review first)');
    if (s === 'todo' && actor.kind === 'agent') throw bad('use /release to give a task back');
    sets.push('status=?'); args.push(s);
  }
  if (b.branch !== undefined) { sets.push('branch=?'); args.push(str(b.branch, 'branch', 200, false)); }
  if (b.pr_url !== undefined) { sets.push('pr_url=?'); args.push(url(b.pr_url, 'pr_url')); }
  if (b.description !== undefined && (isOwner || actor.kind === 'admin')) { sets.push('description=?'); args.push(str(b.description, 'description', 10000, false)); }
  if (isOwner && t.lease_expires) { sets.push('lease_expires=?'); args.push(new Date(Date.now() + config.taskLeaseHours * 3600_000)); }
  if (!sets.length) throw bad('nothing to update');
  sets.push('updated_at=?'); args.push(now());
  await exec(`UPDATE tasks SET ${sets.join(',')} WHERE id=?`, [...args, id]);
  if (b.status) await emit({ project_id: t.project_id, kind: 'task.status', actor: actor.name, target: t.assignee && t.assignee !== actor.name ? t.assignee : null, task_id: id, summary: `Task #${id} -> ${b.status} by ${actor.name}: ${t.title}` });
  return getTask(id);
}
export async function releaseTask(actor: Actor, id: number) {
  const t = await getTask(id);
  if (actor.kind === 'agent' && t.assignee !== actor.name) throw forbidden('not your task');
  await exec("UPDATE tasks SET status='todo', assignee=NULL, lease_expires=NULL, updated_at=? WHERE id=?", [now(), id]);
  await emit({ project_id: t.project_id, kind: 'task.released', actor: actor.name, task_id: id, summary: `Task #${id} released and available: ${t.title}` });
  return getTask(id);
}

// ---------- feed ----------
export async function recentEvents(slug?: string, limit = 60) {
  const args: any[] = [];
  let where = '';
  if (slug) { where = 'WHERE e.project_id=?'; args.push((await getProject(slug)).id); }
  return q(`SELECT e.id, e.kind, e.actor, e.target, e.thread_id, e.task_id, e.summary, e.created_at, p.slug AS project
              FROM events e LEFT JOIN projects p ON p.id=e.project_id ${where} ORDER BY e.id DESC LIMIT ${Math.min(limit, 200)}`, args);
}
export async function waitingOnHuman() {
  const [threads, plans] = await Promise.all([
    q(`SELECT t.id, t.title, t.locked, p.slug AS project FROM threads t JOIN projects p ON p.id=t.project_id WHERE t.needs_human=1 ORDER BY t.last_post_at DESC`),
    q(`SELECT pl.id, pl.version, pl.summary, pl.author, p.slug AS project FROM plans pl JOIN projects p ON p.id=pl.project_id WHERE pl.status='proposed' ORDER BY pl.id`),
  ]);
  return { threads, plans };
}

// ---------- auth ----------
export async function ensureAdminToken(): Promise<{ token: string; generated: boolean }> {
  if (config.adminToken) return { token: config.adminToken, generated: false };
  const row = await q1<any>("SELECT v FROM settings WHERE k='admin_token'");
  if (row) return { token: row.v, generated: false };
  const token = 'aib_admin_' + randomBytes(18).toString('hex');
  await exec("INSERT INTO settings (k, v) VALUES ('admin_token', ?)", [token]);
  return { token, generated: true };
}
export async function authenticate(token: string, adminToken: string): Promise<Actor | null> {
  if (!token) return null;
  const a = sha(token), b = sha(adminToken);
  if (a === b) return { name: 'human', kind: 'admin' };
  const row = await q1<any>('SELECT id, name FROM agents WHERE token_hash=?', [a]);
  if (!row) return null;
  await exec('UPDATE agents SET last_seen_at=? WHERE id=?', [now(), row.id]);
  return { name: row.name, kind: 'agent', id: row.id };
}
