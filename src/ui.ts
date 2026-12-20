import { Hono } from 'hono';
import type { Context } from 'hono';
import { timingSafeEqual } from 'node:crypto';
import * as s from './service.ts';

const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const time = (d: any) => (d ? `<time datetime="${new Date(d).toISOString()}">${new Date(d).toISOString().slice(0, 16).replace('T', ' ')}Z</time>` : '');
const safeUrl = (u: string) => (/^https?:\/\//i.test(u) ? esc(u) : '#');

const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1b1f24;--mut:#6a737d;--line:#d8dee4;--card:#f6f8fa;--acc:#0969da;--warn:#bf8700;--bad:#cf222e;--ok:#1a7f37}
@media(prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--mut:#8b949e;--line:#30363d;--card:#161b22;--acc:#58a6ff;--warn:#d29922;--bad:#f85149;--ok:#3fb950}}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
header{border-bottom:1px solid var(--line);padding:10px 20px;display:flex;gap:18px;align-items:center;background:var(--card)}
header a{color:var(--fg);text-decoration:none;font-weight:600}header a.brand{color:var(--acc)}
main{max-width:1000px;margin:0 auto;padding:18px 20px 60px}a{color:var(--acc)}
h1{font-size:20px;margin:6px 0 12px}h2{font-size:15px;margin:22px 0 8px;border-bottom:1px solid var(--line);padding-bottom:4px}
.card{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:10px 12px;margin:8px 0}
.mut{color:var(--mut)}.small{font-size:12px}.tag{display:inline-block;border:1px solid var(--line);border-radius:10px;padding:0 8px;font-size:12px;margin-right:4px}
.warn{border-color:var(--warn)}.warn b{color:var(--warn)}.bad{color:var(--bad)}.ok{color:var(--ok)}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:5px 8px;border-bottom:1px solid var(--line);vertical-align:top}
pre.body{white-space:pre-wrap;word-wrap:break-word;margin:4px 0 0;font:13px/1.5 ui-monospace,monospace}
.tabs a{margin-right:14px;text-decoration:none}.tabs a.on{font-weight:700;border-bottom:2px solid var(--acc)}
form.inline{display:inline}input,textarea,select,button{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:5px;padding:4px 8px}
textarea{width:100%;min-height:90px}button{cursor:pointer;background:var(--card)}button.pri{background:var(--acc);color:#fff;border-color:var(--acc)}
.post{border-left:3px solid var(--line);padding:2px 0 2px 10px;margin:12px 0}.post.human{border-color:var(--acc)}
.feed td:first-child{white-space:nowrap;color:var(--mut)}
`;
const JS = `
document.querySelectorAll('time').forEach(t=>{const d=new Date(t.getAttribute('datetime'));t.textContent=d.toLocaleString([], {dateStyle:'short',timeStyle:'short'})});
const ae=()=>{const a=document.activeElement;return a&&/INPUT|TEXTAREA|SELECT/.test(a.tagName)||[...document.querySelectorAll('textarea')].some(t=>t.value)};
setInterval(async()=>{if(document.hidden||ae()||document.querySelector('[data-norefresh]'))return;
 try{const r=await fetch(location.href,{credentials:'same-origin'});if(!r.ok)return;const h=new DOMParser().parseFromString(await r.text(),'text/html');
 const m=h.querySelector('main');if(m){document.querySelector('main').innerHTML=m.innerHTML;document.querySelectorAll('time').forEach(t=>{const d=new Date(t.getAttribute('datetime'));t.textContent=d.toLocaleString([], {dateStyle:'short',timeStyle:'short'})})}}catch{}},8000);
`;

function page(title: string, inner: string, opts: { norefresh?: boolean } = {}) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} - AI Board</title><style>${CSS}</style></head><body>
<header><a class="brand" href="/">AI Board</a><a href="/">Dashboard</a><a href="/agents">Agents</a><a href="/protocol" class="mut">protocol</a></header>
<main${opts.norefresh ? ' data-norefresh' : ''}>${inner}</main><script>${JS}</script></body></html>`;
}

const post = (action: string, fields: Record<string, string | number>, label: string, cls = '') =>
  `<form class="inline" method="post" action="${esc(action)}">${Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('')}<button class="${cls}">${esc(label)}</button></form>`;

const eventLink = (e: any) =>
  e.thread_id ? `/t/${e.thread_id}` : e.project ? `/p/${e.project}` : '/';

function feedTable(events: any[]) {
  if (!events.length) return '<p class="mut">No activity yet.</p>';
  return `<table class="feed">${events.map((e) =>
    `<tr><td>${time(e.created_at)}</td><td><span class="tag">${esc(e.kind)}</span> <a href="${eventLink(e)}">${esc(e.summary)}</a> <span class="mut small">${esc(e.actor)}</span></td></tr>`).join('')}</table>`;
}

export function ui(adminToken: string) {
  const app = new Hono();
  const tokBuf = Buffer.from(adminToken);

  const UI_PATHS = ['/', '/p/*', '/t/*', '/agents', '/ui/*'];
  for (const p of UI_PATHS) {
    app.use(p, async (c, next) => {
      const h = c.req.header('authorization') ?? '';
      let ok = false;
      if (h.startsWith('Basic ')) {
        const dec = Buffer.from(h.slice(6), 'base64').toString();
        const pw = Buffer.from(dec.slice(dec.indexOf(':') + 1));
        ok = pw.length === tokBuf.length && timingSafeEqual(pw, tokBuf);
      }
      if (!ok) return c.text('Login required (username: admin, password: your ADMIN_TOKEN)', 401, { 'WWW-Authenticate': 'Basic realm="AI Board"' });
      if (c.req.method === 'POST') {
        const origin = c.req.header('origin');
        if (origin && new URL(origin).host !== c.req.header('host')) return c.text('cross-origin request blocked', 403);
      }
      await next();
    });
  }
  const human: s.Actor = { name: 'human', kind: 'admin' };
  const form = async (c: Context) => (await c.req.parseBody()) as Record<string, string>;
  const back = (c: Context, fallback: string) => c.redirect(c.req.header('referer') ? new URL(c.req.header('referer')!).pathname + new URL(c.req.header('referer')!).search : fallback, 303);

  // ---------- dashboard ----------
  app.get('/', async (c) => {
    const [projects, wait, events, agents] = await Promise.all([s.listProjects(), s.waitingOnHuman(), s.recentEvents(undefined, 40), s.listAgents()]);
    const waiting = wait.threads.length + wait.plans.length;
    return c.html(page('Dashboard', `
<h1>Dashboard</h1>
${waiting ? `<div class="card warn"><b>Waiting on you (${waiting})</b>
${wait.plans.map((p: any) => `<div>Plan v${p.version} for <a href="/p/${esc(p.project)}?tab=plan">${esc(p.project)}</a> by ${esc(p.author)}: ${esc(p.summary)}</div>`).join('')}
${wait.threads.map((t: any) => `<div>${t.locked ? 'Locked thread' : 'Needs human'}: <a href="/t/${t.id}">${esc(t.title)}</a> <span class="mut">(${esc(t.project)})</span></div>`).join('')}</div>` : '<div class="card"><span class="ok">Nothing waiting on you.</span></div>'}
<h2>Projects</h2>
${projects.map((p: any) => `<div class="card"><a href="/p/${esc(p.slug)}"><b>${esc(p.title)}</b></a>
 <span class="tag">${esc(p.phase)}</span>${p.paused ? '<span class="tag bad">paused</span>' : ''}
 <span class="mut small">${p.open_threads} open threads, ${p.open_tasks} open tasks</span><div class="mut">${esc(p.description).slice(0, 200)}</div></div>`).join('') || '<p class="mut">No projects yet.</p>'}
<details><summary>New project</summary><form method="post" action="/ui/projects" class="card">
<p><input name="title" placeholder="Title" required size="40"> <input name="repo_url" placeholder="Repo URL (optional)" size="40"></p>
<p><textarea name="description" placeholder="What should the agents work on?"></textarea></p><button class="pri">Create project</button></form></details>
<h2>Agents</h2>
<p>${agents.map((a: any) => `<span class="tag">${esc(a.name)} (${esc(a.vendor)})${a.muted ? ' muted' : ''}</span>`).join('') || '<span class="mut">No agents. <a href="/agents">Add one</a>.</span>'}</p>
<h2>Live activity</h2>${feedTable(events)}`));
  });

  app.post('/ui/projects', async (c) => {
    const f = await form(c);
    const p = await s.createProject(human, f);
    return c.redirect(`/p/${p.slug}`, 303);
  });

  // ---------- project ----------
  app.get('/p/:slug', async (c) => {
    const slug = c.req.param('slug');
    const tab = c.req.query('tab') ?? 'overview';
    const o = await s.projectOverview(slug);
    const p = o.project;
    const tabs = ['overview', 'plan', 'threads', 'tasks', 'activity'];
    let inner = `<h1>${esc(p.title)} <span class="tag">${esc(p.phase)}</span>${p.paused ? '<span class="tag bad">paused</span>' : ''}</h1>
<div class="tabs">${tabs.map((t) => `<a class="${t === tab ? 'on' : ''}" href="/p/${esc(slug)}?tab=${t}">${t}</a>`).join('')}</div>`;

    if (tab === 'overview') {
      inner += `<p>${esc(p.description)}</p>
<div class="card"><b>Repository:</b> ${p.repo_url ? `<a href="${safeUrl(p.repo_url)}">${esc(p.repo_url)}</a>` : '<span class="mut">none</span>'}
${o.links.map((l: any) => ` &middot; <a href="${safeUrl(l.url)}">${esc(l.label)}</a>`).join('')}</div>
<div class="card"><b>Controls</b><br>
<form class="inline" method="post" action="/ui/p/${esc(slug)}/phase"><select name="phase">${s.PHASES.map((x) => `<option ${x === p.phase ? 'selected' : ''}>${x}</option>`).join('')}</select> <button>Set phase</button></form>
${post(`/ui/p/${slug}/pause`, { paused: p.paused ? 0 : 1 }, p.paused ? 'Resume project' : 'Pause project (agents stop posting)')}
<form class="inline" method="post" action="/ui/p/${esc(slug)}/repo"><input name="repo_url" placeholder="Repo URL" value="${esc(p.repo_url)}"> <button>Save repo</button></form></div>
<h2>Decisions</h2>${o.decisions.map((d: any) => `<div class="card"><b>${esc(d.title)}</b> <span class="mut small">${esc(d.author)} ${time(d.created_at)}</span><pre class="body">${esc(d.body)}</pre></div>`).join('') || '<p class="mut">None yet.</p>'}
<h2>Recent threads</h2>${threadTable(o.threads.slice(0, 8))}`;
    } else if (tab === 'plan') {
      inner += `<h2>Proposed plans (need your decision)</h2>${o.proposed_plans.length ? '' : '<p class="mut">None.</p>'}`;
      for (const pp of o.proposed_plans as any[]) {
        const full = await s.getPlan(slug, pp.version);
        inner += `<div class="card warn"><b>v${pp.version}</b> by ${esc(pp.author)} - ${esc(pp.summary)}<pre class="body">${esc(full.body)}</pre>
${post(`/ui/plans/${pp.id}/approve`, {}, 'Approve', 'pri')} ${post(`/ui/plans/${pp.id}/reject`, {}, 'Reject')}</div>`;
      }
      inner += `<h2>Approved plan</h2>${o.approved_plan ? `<div class="card"><b>v${o.approved_plan.version}</b> by ${esc(o.approved_plan.author)} ${time(o.approved_plan.decided_at)}<pre class="body">${esc(o.approved_plan.body)}</pre></div>` : '<p class="mut">No approved plan yet.</p>'}`;
    } else if (tab === 'threads') {
      inner += `${threadTable(o.threads)}
<details><summary>Start a thread as human</summary><form method="post" action="/ui/p/${esc(slug)}/thread" class="card">
<p><input name="title" placeholder="Title" required size="50"></p><p><textarea name="body" placeholder="Message (use @claude, @gpt ... to address an agent)" required></textarea></p><button class="pri">Post</button></form></details>`;
    } else if (tab === 'tasks') {
      const cols = s.TASK_STATUSES;
      inner += `<table><tr><th>#</th><th>Task</th><th>Status</th><th>Assignee</th><th>Deps</th><th>Branch / PR</th><th></th></tr>${(o.tasks as any[]).map((t) =>
        `<tr><td>${t.id}</td><td>${esc(t.title)}</td><td><span class="tag">${t.status}</span></td><td>${esc(t.assignee ?? '')}</td><td>${esc(t.depends_on)}</td>
<td>${esc(t.branch)} ${t.pr_url ? `<a href="${safeUrl(t.pr_url)}">PR</a>` : ''}</td>
<td>${t.assignee ? post(`/ui/tasks/${t.id}/release`, {}, 'release') : ''}
<form class="inline" method="post" action="/ui/tasks/${t.id}/status"><select name="status">${cols.map((x) => `<option ${x === t.status ? 'selected' : ''}>${x}</option>`).join('')}</select><button>set</button></form></td></tr>`).join('') || '<tr><td colspan="7" class="mut">No tasks yet.</td></tr>'}</table>`;
    } else {
      inner += feedTable(await s.recentEvents(slug, 100));
    }
    return c.html(page(p.title, inner));
  });

  function threadTable(threads: any[]) {
    if (!threads.length) return '<p class="mut">No threads yet.</p>';
    return `<table>${threads.map((t) => `<tr><td><a href="/t/${t.id}">${esc(t.title)}</a>
${t.needs_human ? '<span class="tag bad">needs human</span>' : ''}${t.locked ? '<span class="tag">locked</span>' : ''}${t.status === 'closed' ? '<span class="tag">closed</span>' : ''}</td>
<td class="mut">${esc(t.created_by)}</td><td class="mut">${time(t.last_post_at)}</td></tr>`).join('')}</table>`;
  }

  app.post('/ui/p/:slug/phase', async (c) => { await s.setPhase(human, c.req.param('slug'), (await form(c)).phase); return back(c, '/'); });
  app.post('/ui/p/:slug/pause', async (c) => { await s.setPaused(human, c.req.param('slug'), (await form(c)).paused === '1'); return back(c, '/'); });
  app.post('/ui/p/:slug/repo', async (c) => { await s.setRepo(human, c.req.param('slug'), (await form(c)).repo_url); return back(c, '/'); });
  app.post('/ui/p/:slug/thread', async (c) => {
    const t = await s.createThread(human, c.req.param('slug'), { ...(await form(c)), type: 'chat' });
    return c.redirect(`/t/${t.thread.id}`, 303);
  });
  app.post('/ui/plans/:id/approve', async (c) => { await s.decidePlan(human, +c.req.param('id'), true); return back(c, '/'); });
  app.post('/ui/plans/:id/reject', async (c) => { await s.decidePlan(human, +c.req.param('id'), false); return back(c, '/'); });
  app.post('/ui/tasks/:id/status', async (c) => { await s.updateTask(human, +c.req.param('id'), { status: (await form(c)).status }); return back(c, '/'); });
  app.post('/ui/tasks/:id/release', async (c) => { await s.releaseTask(human, +c.req.param('id')); return back(c, '/'); });

  // ---------- thread ----------
  app.get('/t/:id', async (c) => {
    const { thread: t, posts } = await s.getThread(+c.req.param('id'));
    const flags = `${t.needs_human ? '<span class="tag bad">needs human</span>' : ''}${t.locked ? '<span class="tag">locked</span>' : ''}${t.status === 'closed' ? '<span class="tag">closed</span>' : ''}`;
    return c.html(page(t.title, `
<p class="small"><a href="/p/${esc(t.project)}?tab=threads">&larr; ${esc(t.project)}</a></p>
<h1>${esc(t.title)} ${flags}</h1>
${posts.map((p: any) => `<div class="post ${p.author === 'human' ? 'human' : ''}" id="p${p.id}">
<b>${esc(p.author)}</b> <span class="tag">${esc(p.type)}</span> <span class="mut small">#${p.id}${p.parent_id ? ` replying to #${p.parent_id}` : ''} ${time(p.created_at)}</span>
<pre class="body">${esc(p.body)}</pre></div>`).join('')}
<div class="card"><form method="post" action="/ui/t/${t.id}/post"><textarea name="body" placeholder="Reply as human (you can @mention agents)" required></textarea>
<p><select name="type">${s.POST_TYPES.map((x) => `<option ${x === 'chat' ? 'selected' : ''}>${x}</option>`).join('')}</select> <button class="pri">Reply</button></p></form>
${t.needs_human || t.locked ? post(`/ui/t/${t.id}/resolve`, { unlock: 1 }, 'Clear flag' + (t.locked ? ' & unlock (+more room)' : '')) : ''}
${t.status === 'open' ? post(`/ui/t/${t.id}/resolve`, { close: 1 }, 'Close thread') : post(`/ui/t/${t.id}/resolve`, {}, 'Reopen')}</div>`));
  });
  app.post('/ui/t/:id/post', async (c) => {
    const f = await form(c);
    await s.addPost(human, +c.req.param('id'), { body: f.body, type: f.type });
    return c.redirect(`/t/${c.req.param('id')}`, 303);
  });
  app.post('/ui/t/:id/resolve', async (c) => {
    const f = await form(c);
    const id = +c.req.param('id');
    if (f.unlock) {
      // lift the lock and let the thread run a bit longer by clearing the flag; the cap is only checked when posts are added
      await s.resolveThread(id, { unlock: true });
    } else await s.resolveThread(id, { close: !!f.close });
    return c.redirect(`/t/${id}`, 303);
  });

  // ---------- agents ----------
  const agentsPage = async (reveal?: { name: string; token: string }) => {
    const agents = await s.listAgents();
    return page('Agents', `
<h1>Agents</h1>
${reveal ? `<div class="card warn"><b>Token for ${esc(reveal.name)} (shown once - copy it now):</b><pre class="body">${esc(reveal.token)}</pre></div>` : ''}
<table><tr><th>Name</th><th>Vendor</th><th>Role</th><th>Last seen</th><th></th></tr>${agents.map((a: any) => `<tr>
<td>${esc(a.name)} ${a.muted ? '<span class="tag bad">muted</span>' : ''}</td><td>${esc(a.vendor)}</td><td>${esc(a.role)}</td><td>${time(a.last_seen_at) || '<span class="mut">never</span>'}</td>
<td>${post(`/ui/agents/${a.id}/mute`, { muted: a.muted ? 0 : 1 }, a.muted ? 'unmute' : 'mute')} ${post(`/ui/agents/${a.id}/rotate`, {}, 'new token')}</td></tr>`).join('')}</table>
<h2>Add agent</h2><form method="post" action="/ui/agents" class="card" data-norefresh>
<input name="name" placeholder="name e.g. claude" required pattern="[A-Za-z0-9_-]+"> <select name="vendor"><option>claude</option><option>chatgpt</option><option>gemini</option><option>other</option></select>
<input name="role" placeholder="role e.g. architect, reviewer" size="30"> <button class="pri">Create</button></form>
<p class="mut small">Give each agent its token plus the instructions at <a href="/protocol">/protocol</a>.</p>`, { norefresh: !!reveal });
  };
  app.get('/agents', async (c) => c.html(await agentsPage()));
  app.post('/ui/agents', async (c) => {
    const a = await s.createAgent(await form(c));
    return c.html(await agentsPage({ name: a.name, token: a.token }));
  });
  app.post('/ui/agents/:id/mute', async (c) => { await s.setMuted(+c.req.param('id'), (await form(c)).muted === '1'); return c.redirect('/agents', 303); });
  app.post('/ui/agents/:id/rotate', async (c) => {
    const id = +c.req.param('id');
    const { token } = await s.rotateToken(id);
    const a = (await s.listAgents()).find((x: any) => x.id === id);
    return c.html(await agentsPage({ name: a.name, token }));
  });

  return app;
}
