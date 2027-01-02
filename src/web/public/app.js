'use strict';
// arw dashboard. All data is rendered through text nodes (h()), never
// innerHTML: findings, quotes and ticket text are untrusted content.

const TOKEN = document.querySelector('meta[name="arw-token"]').content;
const $main = document.getElementById('main');
const $sidebar = document.getElementById('sidebar');
const state = { config: null, runs: { tickets: [], prs: [] }, jobs: [], route: '', viewTimer: null, streams: [], timers: [], filters: { sev: new Set(['P1', 'P2', 'P3', 'P4']), tier: new Set(['CORROBORATED', 'SINGLE_PASS', 'UNPROVEN', 'DISPUTED']), bucket: 'all', group: 'open' } };

// ---------- helpers ----------
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// DOM insertion that flattens nested arrays and skips null/false, so view
// functions can return mixed lists. Native replaceChildren() would print them.
function nodes(kids) {
  return kids.flat(Infinity).filter((c) => c != null && c !== false).map((c) => (c instanceof Node ? c : document.createTextNode(String(c))));
}

function put(el, ...kids) {
  el.replaceChildren(...nodes(kids));
  return el;
}

function add(el, ...kids) {
  el.append(...nodes(kids));
  return el;
}

async function api(method, url, body, signal) {
  const res = await fetch(url, {
    method,
    signal: method === 'GET' ? signal : undefined,
    headers: { 'Content-Type': 'application/json', 'X-ARW-Token': TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (method === 'GET') signal?.throwIfAborted();
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  if (method !== 'GET' && /^\/api\/(prs|tickets)\//.test(url)) refreshSidebar(true);
  return json;
}

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 3500);
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtNum(n) {
  // Preformatted values ("50%", "1.2 s") pass through unchanged.
  return n == null ? '–' : typeof n === 'string' && !/^-?\d+(\.\d+)?$/.test(n) ? n : Number(n).toLocaleString();
}

function fmtMs(ms) {
  if (!ms) return '0s';
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

// pending: work is still unverified, so a green badge turns yellow. A red one
// stays red: unverified work never makes a failure look milder.
function statusText(status) {
  return ({
    EXECUTED_PASS:'Run succeeded', EXECUTED_FAIL:'Run failed', AWAIT_GATE_SPEC:'Review requirements',
    LIGHTWEIGHT_READY:'Requirements extracted', REQUIREMENTS_UNAVAILABLE:'Incomplete requirements',
    changes_requested:'Changes requested', no_blocking_findings:'No blocking findings',
    needs_investigation:'Investigation needed', ENVIRONMENT_BLOCKED:'Environment blocked',
    INCONCLUSIVE:'Inconclusive', NOT_RECORDED:'No decision', awaiting:'Awaiting decision',
    partial:'Partial review', PARTIAL:'Partial review', succeeded:'Completed', AWAITING_INTENT:'Confirm intent',
  })[status] || status || 'Unavailable';
}

function statusBadge(status, pending = false) {
  const cls = status === 'LIGHTWEIGHT_READY' ? '' : /PASS|READY|succeeded|approved|no_blocking/.test(status) ? 'ok' : /FAIL|BLOCKED|INVALID|EXCEEDED|failed|rejected|changes_requested/.test(status) ? 'bad' : 'warn';
  return h('span', { class: `badge ${pending && cls === 'ok' ? 'warn' : cls}` , title:status }, statusText(status));
}

function verificationCountsOf(source) {
  return {
    unverified: Number(source && source.unverified) || 0,
    cannot_determine: Number(source && source.cannot_determine) || 0,
    gaps: Number(source && source.gaps) || 0,
  };
}

function verificationIssues(source) {
  const c = verificationCountsOf(source);
  return c.unverified + c.cannot_determine + c.gaps;
}

function limitedEvidence(count) {
  return count + (count === 1 ? ' finding' : ' findings') + ' with limited evidence';
}

function verificationTopics(source) {
  const c = verificationCountsOf(source);
  const topics = [c.gaps && 'coverage gaps', c.cannot_determine && 'undecided requirements',
    c.unverified && 'unverified work'].filter(Boolean);
  return topics.length > 1 ? topics.slice(0, -1).join(', ') + ' and ' + topics.at(-1) : topics[0];
}

function verificationButton(d, selectView, label) {
  return selectView && h('button', { type: 'button', class: 'btn', onclick: () => {
    state.jumpVerification = d.id;
    selectView('Spec & Coverage', 'Verification');
  } }, label);
}

function verificationBadge(source) {
  if (source && source.validated === false) return h('span', { class: 'badge warn', title: 'This run has no validation result yet' }, 'not validated');
  const c = verificationCountsOf(source);
  const gaps = c.gaps + (c.gaps === 1 ? ' coverage gap' : ' coverage gaps');
  if (!verificationIssues(c)) return h('span', { class: 'badge' }, '0 coverage gaps reported');
  return h('span', {
    class: 'badge warn',
    title: 'Execution is separate from verification: these areas were not verified',
  }, c.unverified || c.cannot_determine ? `${c.unverified} unverified · ${c.cannot_determine} undecided · ${gaps}` : gaps);
}

function sevCounts(c) {
  if (!c) return null;
  return h('span', { class: 'row' }, ['P1', 'P2', 'P3'].filter((s) => c[s]).map((s) => h('span', { class: `badge ${s}` }, `${s} ${c[s]}`)));
}

function section(title, ...children) {
  return [h('h2', {}, title), ...children];
}

function isDemoMode() {
  return Boolean(state.config && state.config.demo_mode);
}

// ---------- chrome ----------
async function loadConfig() {
  state.config = await api('GET', '/api/config');
  const c = state.config;
  const chips = document.getElementById('config');
  put(chips,
    c.demo_mode ? h('span', { class: 'chip badge warn', title: 'Synthetic read-only demo mode' }, 'DEMO / READ-ONLY') : null,
    h('span', { class: 'chip', title: 'review model' }, c.model),
    c.judge_model !== c.model ? h('span', { class: 'chip', title: 'judge model' }, `judge ${c.judge_model}`) : null,
    h('span', { class: 'chip' }, `effort ${c.effort || 'default'}`),
    h('span', { class: 'chip' }, c.language),
    h('span', { class: 'chip' }, `workers ${c.workers}`),
  );
  if (c.demo_mode && !document.getElementById('demo-banner')) {
    const banner = h('div', { id: 'demo-banner', class: 'demo-banner', role: 'status' },
      h('strong', {}, 'DEMO / READ-ONLY MODE'),
      ' — Synthetic isolated review fixture. Publishing, gate approvals, settings changes, and model runs are disabled.',
    );
    const layout = document.querySelector('.layout');
    if (layout && layout.parentNode) layout.parentNode.insertBefore(banner, layout);
    const newBtn = document.querySelector('header.topbar a[href="#/new-review"]');
    if (newBtn) {
      newBtn.setAttribute('aria-disabled', 'true');
      newBtn.classList.add('disabled');
      newBtn.title = 'Disabled in demo mode (read-only)';
      newBtn.addEventListener('click', (ev) => { ev.preventDefault(); toast('Disabled in demo mode (read-only)'); });
    }
  }
}

function navigation() {
  const narrow = window.matchMedia('(max-width: 860px)');
  const toggle = document.getElementById('nav-toggle');
  const dismiss = document.getElementById('nav-dismiss');
  let collapsed = false;
  try { collapsed = localStorage.getItem('nav-collapsed') === '1'; } catch {}
  function display(open) {
    $sidebar.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    $main.inert = false;
    if (narrow.matches) {
      dismiss.hidden = !open;
      $main.inert = open;
    } else dismiss.hidden = true;
  }
  function close() { display(false); toggle.focus(); }
  toggle.onclick = () => {
    const open = $sidebar.hidden;
    display(open);
    if (narrow.matches) {
      if (open) $sidebar.querySelector('a').focus();
    } else if (!location.hash.startsWith('#/workspace/')) {
      collapsed = !open;
      try { localStorage.setItem('nav-collapsed', collapsed ? '1' : '0'); } catch {}
    }
  };
  dismiss.onclick = close;
  $sidebar.onclick = e => { if (narrow.matches && e.target.closest('a')) close(); };
  window.addEventListener('keydown',e => {
    if (e.key === 'Escape' && !dismiss.hidden) close();
  });
  state.updateNav = () => {
    const path = location.hash.split('/')[1] || '';
    const page = ({pr:'',workspace:'',publish:'',ticket:'tickets','new-ticket':'tickets',job:'jobs',system:'settings/workspace',onboard:'setup'})[path] ?? path;
    const active = location.hash === '#/settings/workspace' ? 'settings/workspace' : page;
    for (const a of $sidebar.querySelectorAll(':scope > a')) {
      if (a.hash === '#/'+active) a.setAttribute('aria-current','page');
      else a.removeAttribute('aria-current');
    }
    display(!narrow.matches && !collapsed && path !== 'workspace');
  };
  narrow.addEventListener('change',state.updateNav);
  state.updateNav();
}

function renderTickets() {
  put($main,h('div',{class:'row'},h('h1',{},'Tickets'),h('span',{class:'spacer'}),
    h('a',{class:'btn primary',href:'#/new-ticket'},'+ New SPEC or ticket')),
    h('p',{class:'muted'},'Check requirements and decide whether to continue analysis.'),
    state.runs.tickets.length ? state.runs.tickets.map(t => h('article',{class:'panel row'},
      h('a',{href:'#/ticket/'+t.key},t.key),statusBadge(t.state),t.items+' items')) : h('p',{},'No tickets yet.'));
}

function refreshSidebar(force = false) {
  if (state.sidebarRead) {
    if (force) state.sidebarDirty = true;
    return state.sidebarRead;
  }
  state.sidebarRead = loadSidebar().finally(() => {
    state.sidebarRead = null;
    if (state.sidebarDirty) {
      state.sidebarDirty = false;
      return refreshSidebar();
    }
  });
  return state.sidebarRead;
}

async function loadSidebar() {
  const recent = document.getElementById('recent-prs');
  try {
    state.runs = await api('GET', '/api/runs');
    state.hasRuns = true;
  } catch (err) {
    if (!state.sidebarError) {
      state.sidebarError = h('p', { class:'notice', role:'status' }, 'Review list unavailable. Retrying…');
      recent.prepend(state.sidebarError);
    }
    return;
  }
  state.sidebarError?.remove();
  state.sidebarError = null;
  state.refreshInbox?.();
  const route = location.hash;
  const signature = JSON.stringify([route, state.runs]);
  if (signature === state.sidebarSignature) return;
  state.sidebarSignature = signature;
  if (route === '#/tickets') renderTickets();
  const prItems = state.runs.prs.slice(0,8).map((p) =>
    h('a', { class: `side-item${route === `#/pr/${p.id}` ? ' active' : ''}`, href: `#/pr/${p.id}` },
      h('div', { class: 'line1' }, `${p.repo}#${p.pr}`, sevCounts(p.counts)),
      h('div', { class: 'line2' }, p.recommendation ? `${statusText(p.recommendation)} · ` : '', p.title || '')),
  );
  const ticketItems = state.runs.tickets.slice(0,8).map((t) =>
    h('a', { class: `side-item${route === `#/ticket/${t.key}` ? ' active' : ''}`, href: `#/ticket/${t.key}` },
      h('div', { class: 'line1' }, t.key),
      h('div', { class: 'line2' }, `${statusText(t.state)} · ${t.items} items`)),
  );
  put(document.getElementById('recent-prs'),prItems.length ? prItems : 'No reviews yet.');
  put(document.getElementById('recent-tickets'),ticketItems.length ? ticketItems : 'No tickets yet.');
}

function pollVisible(refresh, ms, immediate = false) {
  let busy = false, stopped = false;
  const tick = async () => {
    if (stopped || busy || document.hidden) return;
    busy = true;
    try { await refresh(); } finally { busy = false; }
  };
  const timer = setInterval(tick, ms);
  document.addEventListener('visibilitychange', tick);
  if (immediate) tick();
  return () => {
    stopped = true;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', tick);
  };
}

async function refreshJobs() {
  try {
    const before = new Map(state.jobs.map((j) => [j.id, j.status]));
    state.jobs = await api('GET', '/api/jobs');
    const running = state.jobs.find((j) => j.status === 'running');
    const queued = state.jobs.filter((j) => j.status === 'queued').length;
    const ind = document.getElementById('jobs-indicator');
    ind.classList.toggle('running', Boolean(running));
    ind.title = running ? running.kind+' '+running.title : 'View jobs';
    ind.textContent = running || queued ? 'Jobs ('+(queued+Number(Boolean(running)))+')' : 'Jobs';
    for (const j of state.jobs) {
      const prev = before.get(j.id);
      if (prev && prev !== j.status && !['queued', 'running'].includes(j.status)) {
        toast(`${j.kind} ${j.title}: ${j.status}`);
        refreshSidebar(true);
        if (j.target && location.hash === targetHash(j.target)) render();
      }
    }
  } catch {
    /* server restarting */
  }
}

function targetHash(t) {
  if (t.type === 'repository' || t.type === 'repository-preview') return '#/repository/' + (t.type === 'repository-preview' ? 'preview/' : '') + t.id;
  return t.type === 'pr' ? `#/pr/${t.id}` : t.type === 'ticket' ? `#/ticket/${t.key}` : t.type === 'eval' ? '#/evals' : '#/settings';
}

// Several PRs: one job each; the Jobs page shows the queue.
async function queueReviews(body) {
  try {
    const { jobs } = await api('POST', '/api/reviews/batch', body);
    toast(`${jobs.length} review(s) queued`);
    await refreshJobs();
    location.hash = '#/jobs';
  } catch (err) {
    toast(err.message);
  }
}

async function startJob(promise, label) {
  const signal = state.navigationRead?.signal;
  try {
    const job = await promise;
    toast(`${label} queued`);
    await refreshJobs();
    // The job was accepted, but the user may have moved on while it queued.
    if (signal?.aborted) return;
    // Land on the page the job works on: its Live panel streams the log.
    const target = job.target ? targetHash(job.target) : `#/job/${job.id}`;
    if (location.hash === target) render();
    else location.hash = target;
  } catch (err) {
    toast(err.message);
  }
}

// ---------- router ----------
function resetFindingFilters(group = 'open') {
  Object.assign(state.filters, {group, bucket:'all', sev:new Set(['P1','P2','P3','P4']), tier:new Set(Object.keys(TIER_META))});
}

async function render(options) {
  state.navigationRead?.abort();
  state.navigationRead = new AbortController();
  const { signal } = state.navigationRead;
  state.refreshInbox = null;
  state.viewTimer?.();
  state.viewTimer = null;
  closeStreams();
  const hash = location.hash || '#/';
  if (hash.startsWith('#/pr/') && state.reviewRoute !== hash) {
    state.reviewRoute = hash;
    resetFindingFilters();
  }
  const changedRoute = state.route !== hash;
  if (changedRoute) {
    state.focusFindingId = null;
    if (!hash.startsWith('#/pr/')) state.inboxTarget = null;
    state.updateNav?.();
    $main.scrollTop = 0;
    window.scrollTo(0,0);
  }
  state.route = hash;
  const [, view, arg] = hash.match(/^#\/([^/]*)\/?(.*)$/) || [];
  try {
    if (changedRoute || !state.hasRuns) {
      const sidebar = refreshSidebar();
      if (['', 'tickets', 'explore', 'e2e'].includes(view)) {
        if (!view && !state.hasRuns) put($main, h('p', { role: 'status' }, 'Loading reviews…'));
        await sidebar;
        if (signal.aborted || (location.hash || '#/') !== hash) return;
        if (!state.hasRuns) throw new Error('Review list unavailable.');
      }
    }
    if (view === 'discovery' && !isDemoMode()) renderDiscovery();
    else if (view === 'e2e' && !isDemoMode()) renderPairReview(signal);
    else if(view==='tickets') renderTickets();
    else if(view==='workspace')await renderWorkspace(arg, signal);
    else if(view==='kb') put($main,h('p',{},'Knowledge Bank has been retired. ',h('a',{href:'#/'},'Back to reviews')));
    else if (view === 'explore') renderExplorer(decodeURIComponent(arg.split('?')[0]||''),new URLSearchParams(arg.split('?')[1]));
    else if (view === 'pr') {
      const id = decodeURIComponent(arg);
      if (changedRoute) put($main, h('p', { role: 'status', class: 'muted' }, 'Loading review… ', h('bdi', { class: 'mono' }, id)));
      else if (options?.reviewItem) put($main, h('p', {role:'status'}, 'Loading review notes…'));
      await renderPr(id, signal, options?.reviewItem);
    }
    else if (view === 'compare') await renderReviewComparison(arg,signal);
    else if (view === 'analysis') await renderReviewAnalysis(arg,signal);
    else if (view === 'ticket') {
      if (changedRoute) put($main, h('p', {role:'status', class:'muted'}, 'Loading requirements…'));
      await renderTicket(decodeURIComponent(arg), signal);
    }
    else if (view === 'publish') await openPublish(await api('GET', `/api/prs/${encodeURIComponent(decodeURIComponent(arg))}?view=common`, undefined, signal));
    else if (view === 'benchmark') renderTaskBenchmark();
    else if (view === 'new-review') renderNewReview(signal);
    else if (view === 'repository' && !isDemoMode()) await renderRepository(arg,signal);
    else if (view === 'new-ticket') renderNewTicket();
    else if (view === 'insights') await renderInsights();
    else if (view === 'evals') await renderEvals(arg ? decodeURIComponent(arg) : null);
    else if (view === 'jobs') renderJobs();
    else if (view === 'job') renderJob(arg);
    else if (view === 'settings' || view === 'system') await renderSettings(arg === 'workspace', signal);
    else if (view === 'setup') await renderSetup(signal);
    else if (view === 'onboard') await renderOnboard(arg ? decodeURIComponent(arg) : null, signal);
    else renderHome();
  } catch (err) {
    if (signal.aborted || (location.hash || '#/') !== hash) return;
    put($main, h('div', { class: 'notice bad',role:'alert' }, err.message,
      h('button',{class:'btn',onclick:()=>render({reviewItem:options?.reviewItem})},'Try again')));
  }
  if (signal.aborted || (location.hash || '#/') !== hash) return;
  const focus = state.tabFocus;
  state.tabFocus = null;
  const tab = focus?.hash === hash && document.getElementById(focus.id);
  // The reviewed items are usable while Spec still awaits the current
  // ticket. Do not move a reader who already entered those items.
  if (tab && !document.querySelector('.review-spec:focus-within')) tab.focus();
  else if (!$main.contains(document.activeElement)) $main.focus({ preventScroll: true });
}

function reviewMatches(p, query, mode) {
  if (query && ![p.repo + '#' + p.pr, p.title, p.ticket, p.id].join(' ').toLowerCase().includes(query.trim().toLowerCase())) return false;
  const unchecked = p.validated === false || verificationIssues(p) > 0;
  if (mode === 'completed') return Boolean(p.complete && p.validated !== false && !activeJobFor('pr',p.id));
  if (mode === 'active') return Boolean(activeJobFor('pr', p.id));
  if (mode === 'unchecked') return unchecked;
  if (mode === 'attention') return unchecked || p.evidence_limitations > 0 || p.status !== 'EXECUTED_PASS' || !p.complete ||
    p.recommendation !== 'no_blocking_findings' || Boolean(p.counts?.P1 || p.counts?.P2);
  return true;
}

function renderHome() {
  const prefs = state.inbox || (state.inbox = { mode: 'all', query: '' });
  const search = h('input', { type: 'search', class: 'review-search', 'aria-label': 'Search reviews',
    placeholder: 'Search reviews…', title: 'Search repository, PR, title, revision or ticket', value: prefs.query });
  const results = h('div', {});
  const totals = h('span', { class: 'small muted', role: 'status' });
  const summary = h('div', { class: 'row small muted' });
  const modes = [['all', 'All'], ['attention', 'Needs attention'], ['unchecked', 'Verification pending'], ['active', 'Running or queued'], ['completed','Run completed']];
  const buttons = modes.map(([key]) => h('button', { class: 'filter', onclick: () => { prefs.mode = key; update(); } }));
  function update() {
    const prs = state.runs.prs;
    const searched = prefs.query ? prs.filter(p => reviewMatches(p, prefs.query, 'all')) : prs;
    let matching = searched;
    modes.forEach(([key, label], i) => {
      const rows = key === 'all' ? searched : searched.filter(p => reviewMatches(p, '', key));
      if (prefs.mode === key) matching = rows;
      buttons[i].className = 'filter' + (prefs.mode === key ? ' on' : '');
      buttons[i].setAttribute('aria-pressed', String(prefs.mode === key));
      put(buttons[i], label + ' (' + rows.length + ')');
    });
    const open = prs.reduce((n, p) => n + (p.counts?.P1 || 0) + (p.counts?.P2 || 0), 0);
    put(summary, open + ' open P1/P2 · ' + state.runs.tickets.length + ' tickets · ',
      h('a', { href: '#/jobs' }, state.jobs.filter(j => ['queued', 'running'].includes(j.status)).length + ' active jobs'));
    put(totals, matching.length + ' of ' + prs.length + ' reviews');
    const filter = JSON.stringify([prefs.query, prefs.mode, prefs.recent]);
    if (prefs.filter !== filter) {
      prefs.filter = filter;
      prefs.pages = new Map();
    }
    put(results, matching.length ? (prefs.recent ? inboxPage(matching, 'Recent reviews', prefs.pages) : inboxGroups(matching, prefs.pages))
      : h('p', { class: 'panel' }, prs.length ? 'No reviews match these filters.' : 'Start a review with “New review”.'));
  }
  search.addEventListener('input', () => { prefs.query = search.value; update(); });
  const acceptance = h('details', { class: 'panel fold' }, h('summary', {}, 'Acceptance by group'));
  const feedback = h('div', {});
  acceptance.append(feedback);
  put($main,
    h('div', { class: 'row' }, h('h1', {}, 'Review inbox'), totals, h('span', { class: 'spacer' }),
      summary, isDemoMode() ? null : h('a',{class:'btn',href:'#/discovery'},'Business discovery'),
      isDemoMode() ? null : h('a', {class:'btn',href:'#/e2e'}, 'E2E review')),
    h('details', { class: 'fold small my10' }, h('summary', {}, 'Tickets, repositories & tools'),
      h('div', { class: 'row mt8' }, h('a', { class: 'btn', href: '#/new-ticket' }, '+ New ticket'),
        isDemoMode() ? null : h('a', { class: 'btn', href: '#/repository' }, 'Repository reviews'),
        isDemoMode() ? null : h('a', { class: 'btn', href: '#/benchmark' }, 'Task benchmark'),
        h('a', { href: '#/setup' }, 'Set up a repository'))),
    !state.config.repos.length ? h('div', { class: 'notice' }, 'No repositories configured. ', h('a', { href: '#/setup' }, 'Open setup')) : null,
    h('div', { class: 'row my10' }, search,
      h('label', { class: 'row small' }, h('span', { class: 'sr-only' }, 'Order reviews'),
        h('select', { onchange: e => { prefs.recent = e.target.value === 'recent'; update(); } },
        h('option', { value: 'action', selected: !prefs.recent }, 'By next action'),
        h('option', { value: 'recent', selected: prefs.recent }, 'Most recent first')))),
    h('div', { class: 'filters' }, buttons,
      h('button',{class:'linkbtn',onclick:()=>{ prefs.mode='all'; prefs.query=search.value=''; update(); search.focus(); }},'Clear filters')),
    results, acceptance);
  update();
  const snapshot = () => JSON.stringify([state.runs.prs, state.runs.tickets.length, state.jobs.map(j => [j.id, j.status])]);
  let previous = snapshot();
  state.refreshInbox = () => {
    const next = snapshot();
    if (next !== previous) update();
    previous = next;
  };
  api('GET', '/api/acceptance').then(s => put(feedback, acceptanceView(s))).catch(() => put(feedback, 'Acceptance unavailable.'));
}

// Of the findings a person decided on (submitted GitHub reviews read back),
// how many they kept. Low acceptance in a group points at noise to fix.
function acceptanceView(s) {
  const t = s.total;
  if (!t.kept && !t.edited && !t.dropped) {
    return section('Acceptance', h('p', { class: 'muted small' }, 'No feedback yet. After you submit a published review on GitHub, use “Read back from GitHub” on the review page.'));
  }
  const rows = [];
  for (const [group, buckets] of Object.entries(s.groups)) {
    for (const [k, c] of Object.entries(buckets).sort()) rows.push([group, k, c.kept, c.edited, c.dropped, c.rate == null ? '–' : `${c.rate}%`]);
  }
  return section('Acceptance',
    h('div', { class: 'stats' }, stat(t.rate == null ? '–' : `${t.rate}%`, 'kept or edited'), stat(t.kept, 'kept'), stat(t.edited, 'edited'), stat(t.dropped, 'dropped'), stat(s.runs.length, 'reviews read back')),
    table(['By', 'Group', 'Kept', 'Edited', 'Dropped', 'Acceptance'], rows));
}

function stat(n, label) {
  return h('div', { class: 'stat' }, h('div', { class: 'n' }, fmtNum(n)), h('div', { class: 'l' }, label));
}

// One primary destination per row. Search and filters still overlap, and all
// other signals (including findings from a failed run) stay on the row.
const INBOX_ACTIONS = {
  Live: ['Running or queued', 'View job'],
  Progress: ['Failed or unfinished runs', 'Check run'],
  Findings: ['Open P1 or P2 findings', 'Inspect findings'],
  Verification: ['Verification pending', 'Check verification'],
  Brief: ['Other reviews', 'View summary'],
};

function inboxTarget(p) {
  if (activeJobFor('pr', p.id)) return 'Live';
  if (p.validated === false || !p.complete || p.status !== 'EXECUTED_PASS') return 'Progress';
  if (p.counts?.P1 || p.counts?.P2) return 'Findings';
  return verificationIssues(p) ? 'Verification' : 'Brief';
}

// Page only the rendered cards. Search, group totals and action priority
// still cover the complete response, including rows on later pages.
function inboxPage(rows, label, pages) {
  const size = 25;
  const last = Math.ceil(rows.length / size) - 1;
  let page = Math.min(pages.get(label) || 0, last);
  if (last <= 0) {
    pages.delete(label);
    return prTable(rows);
  }
  const list = h('div', {});
  const status = h('span', { class: 'small', role: 'status' });
  function draw() {
    pages.set(label, page);
    const start = page * size;
    const end = Math.min(start + size, rows.length);
    put(status, (start + 1) + '–' + end + ' of ' + rows.length);
    put(list, prTable(rows.slice(start, end)));
    first.disabled = prev.disabled = page === 0;
    next.disabled = final.disabled = page === last;
  }
  const control = (name, to) => h('button', { class: 'btn', type: 'button', onclick: () => {
    page = to();
    draw();
    if (page === last) prev.focus?.();
    if (page === 0) next.focus?.();
  } }, name);
  const first = control('First', () => 0);
  const prev = control('Previous', () => page - 1);
  const next = control('Next', () => page + 1);
  const final = control('Last', () => last);
  draw();
  return h('div', {}, h('nav', { class: 'row my10', 'aria-label': label + ' pages' },
    first, prev, status, next, final), list);
}

function inboxGroups(prs, pages = new Map()) {
  const groups = new Map(Object.keys(INBOX_ACTIONS).map(key => [key, []]));
  for (const p of prs) groups.get(inboxTarget(p)).push(p);
  return h('div', {}, [...groups].map(([key, rows]) => rows.length ? h('section', { class: 'inbox-group' },
    h('h2', {}, INBOX_ACTIONS[key][0], h('span', { class: 'muted small' }, ' · ' + rows.length)), inboxPage(rows, INBOX_ACTIONS[key][0], pages)) : null));
}

function prTable(prs) {
  return h('div', { class: 'inbox-list' }, prs.map(p => {
    const pending = p.validated === false || verificationIssues(p) > 0 || p.complete === false;
    const target = inboxTarget(p);
    const action = INBOX_ACTIONS[target][1];
    const job = activeJobFor('pr', p.id);
    const counts = ['P1', 'P2', 'P3', 'P4'].filter(key => p.counts?.[key]);
    return h('article', { class: 'inbox-item' },
      h('div', { class: 'row' },
        p.range ? h('a', { href: '#/pr/' + p.id, class: 'range-title' },
          h('strong', {}, p.range.subject),
          h('span', { class: 'small muted' }, p.repo + '#' + p.pr, ' · ',
            h('span', { class: 'mono' }, p.range.base + ' → ' + p.range.head))) :
          h('a', { href: '#/pr/' + p.id }, h('strong', {}, p.repo + '#' + p.pr), ' · ', p.title || 'Open review'),
        job ? statusBadge(job.status) : null,
        h('span', { class: 'muted small' }, fmtTime(p.updated_at))),
      h('div', { class: 'row' },
        statusBadge(p.recommendation, pending || p.status !== 'EXECUTED_PASS'),
        counts.map(key => h('span', { class: 'badge ' + key }, key + ' × ' + p.counts[key])),
        h('span', { class: 'status-pair' }, h('span', { class: 'muted small' }, 'Execution'), statusBadge(p.status, pending)),
        h('span', { class: 'status-pair' }, h('span', { class: 'muted small' }, 'Verification'), verificationBadge(p)),
        p.evidence_limitations ? h('span', { class: 'small muted' }, limitedEvidence(p.evidence_limitations)) : null),
      h('div', { class: 'row inbox-controls' },
        job ? h('a', { class: 'btn', href: '#/job/' + job.id }, action) : h('a',{class:'btn',href:'#/pr/'+p.id,onclick:()=>{
          if (target === 'Findings') state.reviewRoute = null;
          state.inboxTarget = { id: p.id, target };
          TabState.set('pr-tab:'+p.id,target);
        }},action),
        p.usage ? h('details', { class: 'small fold' }, h('summary', {}, fmtNum(p.usage.calls) + ' calls'),
          fmtNum(p.usage.tokens_in) + ' tokens in · ' + fmtNum(p.usage.tokens_out) + ' out') : null));
  }));
}

// ---------- PR view ----------
const PR_VIEWS = [
  { id: 'Brief & Decide', subs: null },
  { id: 'Findings', subs: null },
  { id:'Code & Impact',subs:['Flows','Impact'] },
  { id: 'Spec & Coverage', subs: ['Spec', 'Verification', 'Items', 'Viewpoints'] },
  { id: 'Diagnostics', subs: ['Progress', 'Timeline', 'Overview', 'Behavior', 'Plan', 'Calls', 'Cost', 'Logs'] },
];

const LEGACY_TAB_MAP = {
  Brief: ['Brief & Decide', null],
  'Brief & Decide': ['Brief & Decide', null],
  Findings: ['Findings', null],
  'Spec & Coverage': ['Spec & Coverage', 'Spec'],
  Spec: ['Spec & Coverage', 'Spec'],
  Verification: ['Spec & Coverage', 'Verification'],
  Items: ['Spec & Coverage', 'Items'],
  Viewpoints: ['Spec & Coverage', 'Viewpoints'],
  Flows: ['Spec & Coverage', 'Flows'],
  'Flow Graph': ['Spec & Coverage', 'Flows'],
  Impact: ['Spec & Coverage', 'Impact'],
  Diagnostics: ['Diagnostics', 'Progress'],
  Behavior: ['Diagnostics', 'Behavior'],
  Progress: ['Diagnostics', 'Progress'],
  Calls: ['Diagnostics', 'Calls'],
  Timeline: ['Diagnostics', 'Timeline'],
  Overview: ['Diagnostics', 'Overview'],
  Plan: ['Diagnostics', 'Plan'],
  Cost: ['Diagnostics', 'Cost'],
  Logs: ['Diagnostics', 'Logs'],
};

function resolvePrView(raw) {
  return raw && LEGACY_TAB_MAP[raw] ? LEGACY_TAB_MAP[raw] : null;
}

function tabList(prefix, label, names, selected, choose) {
  const sub = prefix === 'sub';
  const groups = {Progress:'Execution',Calls:'Model usage',Logs:'Technical'};
  const buttons = names.map((name,i) => {
    const id = (prefix || 'primary')+'-'+i;
    const active = name === selected;
    const activate = () => {
      if (active) {
        if (['Spec & Coverage','Spec','Items'].includes(name)) {
          document.querySelector('.tabs:has(+ #review-panel .review-spec)')?.scrollIntoView({block:'start'});
        }
        return;
      }
      state.tabFocus = {hash:location.hash,id};
      choose(name);
    };
    return h('button',{type:'button',id,role:'tab',class:prefix+'tab'+(active?' active':''),
      'aria-selected':String(active),'aria-controls':sub?'review-content':'review-panel',
      tabindex:active?0:-1,onclick:activate,onkeydown:e=>{
        const next = {Home:0,End:names.length-1,ArrowLeft:(i+names.length-1)%names.length,ArrowRight:(i+1)%names.length}[e.key];
        if (!Number.isInteger(next)) return;
        e.preventDefault();
        buttons[next].focus();
        buttons[next].click();
      }},label(name));
  });
  return h('div',{class:sub?'subtabs':'tabs',role:'tablist','aria-label':sub?'Sections':'Review'},
    buttons.map((button,i) => groups[names[i]] ? [h('span',{class:'small muted','aria-hidden':'true'},groups[names[i]]),button] : button));
}

// A later review may reuse I1 for a different expectation. Compare only
// fields shared by Summary and Items, before reading any new citations.
function reviewItemKey(d, key) {
  const matches = d.items?.filter(r => r.id === key);
  if (!key || matches?.length !== 1 || !d.validation?.context_digest) return null;
  const [item] = matches;
  return JSON.stringify([d.id, d.validation.context_id, d.validation.context_digest, d.gate?.version,
    item.id, item.kind, item.label, item.text, item.expected, item.result,
    item.verdicts?.map(v => [v.unit_id, v.role, v.verdict, v.note, v.before])]);
}

function openReviewItem(body, d, jump) {
  if (jump.key === null) {
    const heading = body.querySelector('.review-spec h2');
    if (heading) { heading.tabIndex = -1; heading.focus(); return; }
  }
  const matched = jump.snapshot && jump.snapshot === reviewItemKey(d, jump.key);
  const entry = matched && [...body.querySelectorAll('.review-spec article[data-item]')]
    .find(el => el.dataset.item === jump.key);
  const summary = entry && entry.querySelector('.check-copy > details > summary');
  if (!summary) {
    const notice = h('p', {class:'notice', role:'alert', tabindex:-1},
      'The original item could not be matched. Check the current review before continuing.');
    body.prepend(notice);
    notice.focus();
    return;
  }
  summary.parentElement.open = true;
  summary.focus({preventScroll:true});
  entry.scrollIntoView({block:'start'});
}

async function renderPr(id, signal, reviewItem) {
  const active = id.includes('~') && activeJobFor('pr', id);
  if (active) return put($main, h('h1', {}, active.title), livePanel(active, () => prProgressView(id)));
  // The queue creates no reviewer directory until it starts the CLI.
  const queued = id.includes('~') && state.jobs.find(j => j.kind === 'review' &&
    j.target?.type === 'pr' && j.target.id === id && j.status === 'cancelled' && !j.started_at);
  if (queued) return put($main, h('h1', {}, queued.title),
    h('div', {class:'panel stack'}, h('strong', {}, 'Cancelled before review started'),
      h('p', {}, 'This session left the queue before any model calls. There is no review report.'),
      h('a', {href:'#/jobs'}, 'View jobs')));
  let d;
  let progress;
  const picked = resolvePrView(TabState.get(`pr-tab:${id}`));
  const saved = resolvePrView(TabState.get('pr-tab'));
  const tab = picked || saved;
  const view = ['Spec','Items'].includes(tab?.[1]) ? 'spec'
    : ['Flows', 'Impact', 'Overview', 'Plan', 'Cost', 'Viewpoints', 'Behavior'].includes(tab?.[1])
    ? tab[1].toLowerCase() : !tab || tab[0] === 'Brief & Decide' ? 'summary' : tab[0] === 'Findings' ? 'findings' : 'common';
  try {
    const base = '/api/prs/' + encodeURIComponent(id);
    [d, progress] = await Promise.all([api('GET', base + '?view=' + view, undefined, signal),
      api('GET', base + '/progress', undefined, signal).catch(() => null)]);
  } catch (err) {
    if (signal.aborted) return;
    // A review that has just been queued has no run yet: show its live panel
    // (steps appear as soon as the run exists) instead of an error.
    const pending = activeJobFor('pr', id);
    if (pending) return put($main, h('h1', {}, pending.title), livePanel(pending, () => prProgressView(id)));
    throw err;
  }
  if (signal.aborted || (location.hash !== '#/pr/' + encodeURIComponent(id) && location.hash !== '#/pr/' + id)) return;
  const v = d.validation;
  const idn = d.identity;
  const reading = ReviewNotes.open(d);
  const expiredLink = state.expiredReading === id;
  state.expiredReading = null;
  const job = activeJobFor('pr', id);
  // The spec the review is graded by: its ticket's, or the intent derived
  // from the PR. The Spec tab is always there, and says when there is none.
  const intent = d.intent && d.intent.key ? d.intent : null;
  const awaiting = d.phases.ticket && d.phases.ticket.status === 'AWAITING_INTENT';
  const resetPosition = (reading.stale || expiredLink) && v && !job;
  if (resetPosition) TabState.set('pr-tab:' + id, 'Brief');
  const resolved = resetPosition ? ['Brief & Decide', null] : picked || (awaiting && !job ? ['Spec & Coverage', 'Spec'] : null) || saved || (v ? ['Brief & Decide', null] : ['Findings', null]);
  const primary = ['Flows','Impact'].includes(resolved[1])?'Code & Impact':resolved[0];
  const viewSpec = PR_VIEWS.find((x) => x.id === primary) || PR_VIEWS[0];
  const savedSub = TabState.get(`pr-sub:${id}:${primary}`) || TabState.get(`pr-sub:${primary}`);
  const sub = viewSpec.subs ? (viewSpec.subs.includes(resolved[1]) ? resolved[1] : viewSpec.subs.includes(savedSub) ? savedSub : viewSpec.subs[0]) : null;
  const selectView = (nextPrimary, nextSub = null, itemJump = null) => {
    if(['Flows','Impact'].includes(nextSub))nextPrimary='Code & Impact';
    const target = PR_VIEWS.find((x) => x.id === nextPrimary) || PR_VIEWS[0];
    const effSub = target.subs ? (target.subs.includes(nextSub) ? nextSub : TabState.get(`pr-sub:${id}:${nextPrimary}`) || target.subs[0]) : null;
    TabState.set('pr-tab', effSub || nextPrimary);
    TabState.set(`pr-tab:${id}`, effSub || nextPrimary);
    if (effSub) {
      TabState.set(`pr-sub:${nextPrimary}`, effSub);
      TabState.set(`pr-sub:${id}:${nextPrimary}`, effSub);
    }
    // A link from Cost should land at the start of Calls, like its tab.
    if (sub === 'Cost' && effSub === 'Calls') {
      state.tabFocus = {hash:location.hash, id:'sub-' + target.subs.indexOf(effSub)};
    }
    render({reviewItem:itemJump});
  };
  const firstOpen = v && workspaceStart(d.findings);
  const firstDetail = firstOpen || d.findings?.find(x => x.detail);
  const inbox = !resetPosition && state.inboxTarget?.id === id ? state.inboxTarget.target : null;
  state.inboxTarget = null;
  if (inbox === 'Findings' && firstOpen) {
    const last = d.findings.find(x => x.id === reading.last?.id && inFindingGroup(x));
    state.focusFindingId = (last || firstOpen).id;
  }
  if (inbox === 'Verification') state.jumpVerification = id;
  const openFindingsCount = v
    ? d.findings.filter(x => inFindingGroup(x)).length
    : (d.preliminary ? d.preliminary.findings.length : 0);
  const tabBar = tabList('',name => name === 'Findings' && openFindingsCount ? 'Findings ('+openFindingsCount+')'
    : ({'Brief & Decide':'Summary','Spec & Coverage':'Coverage'})[name] || name,
    PR_VIEWS.map(view => view.id),primary,name => selectView(name));
  const subBar = viewSpec.subs ? tabList('sub',name => name,viewSpec.subs,sub,name => selectView(primary,name)) : null;
  const body = h('div',subBar ? {role:'tabpanel',id:'review-content','aria-labelledby':'sub-'+viewSpec.subs.indexOf(sub),tabindex:0} : {});
  const panel = h('div',{role:'tabpanel',id:'review-panel','aria-labelledby':'primary-'+PR_VIEWS.indexOf(viewSpec),tabindex:0},
    subBar,body);
  put($main,
    h('a', { href: '#/', class: 'small' }, '← Review inbox'),
    h('h1', {}, d.range?.subject || idn.title || `${idn.repo}#${idn.pr}`),
    h('div', { class: 'row muted small' },
      d.reviewer && id.includes('~') ? h('a',{href:'#/compare/'+id.split('~')[1]},'Compare reviews') : null,
      d.reviewer && id.includes('~') ? h('a',{href:'#/analysis/'+id.split('~')[1]},'Review analysis') : null,
      idn.url ? h('a', { href: idn.url, target: '_blank', rel: 'noopener noreferrer' }, `${idn.repo}#${idn.pr}`) : h('span', {}, `${idn.repo}#${idn.pr}`),
      h('span', { class: 'mono' }, `head ${String(idn.head_sha || '').slice(0, 12)}`),
      h('span', { class: 'mono' }, `base ${String(idn.base_sha || '').slice(0, 12)}`),
      idn.ticket ? h('a', { href: `#/ticket/${idn.ticket}` }, idn.ticket) : h('span', {}, 'no ticket')),
    d.range ? h('details', { class: 'fold small' }, h('summary', {}, 'Full revision IDs'),
      h('div', { class: 'mono' }, 'Head ', idn.head_sha), h('div', { class: 'mono' }, 'Base ', idn.base_sha)) : null,
    expiredLink ? h('p', { class: 'notice' }, 'The reading link expired. Check the current review before continuing.') : null,
    reading.banner,
    job ? livePanel(job, first => prProgressView(id, first ? progress : null)) : progress ? cliReviewPanel(id, progress) || h('details', { class: 'fold my10', open: !v },
      h('summary', {}, 'Execution timeline · ' + progress.steps.length + ' steps'), stepsView(progress.steps)) : null,
    awaiting && (!job || v) ? h('div', { class: 'notice' },
      !job ? 'Check the current requirements under Coverage → Spec before reviewing again. ' : null,
      v ? 'The results below are from an earlier review.' : null) : null,
    !job && !awaiting && d.phases.ticket && d.phases.ticket.intent === 'unconfirmed'
      ? h('div', { class: 'notice' }, intent && intent.source === 'ticket'
        ? `Requirements from ${intent.key} were unconfirmed. See Coverage → Spec.`
        : 'This review used unconfirmed expectations from the PR. See Coverage → Spec.')
      : null,
    d.intent?.error ? h('div', { class:'notice' }, 'PR intent unavailable. ', d.intent.error,
      d.items?.length ? ' Earlier checks are shown under Coverage.' : '') : null,
    d.reviewer ? reviewerStatus(d) : d.legacyUnbound ? h('div', { class: 'notice' }, 'Historical report without a validation binding. Read only. Start a new reviewer session to verify this PR.') : null,
    v ? prSummary(d, selectView, progress) : job || awaiting ? null : h('div', { class: 'notice' }, 'This review has no validation yet.'),
    v && firstDetail ? h('div',{class:'row my10'},
      firstOpen ? null : h('span', {class:'muted'}, 'No open findings with details.'),
      h('a',{class:'btn',href:workspaceLink(d,firstDetail.id,firstOpen ? {} : {group:'all'})},firstOpen ? 'Finding workspace' : 'View finding history'),
      firstOpen?.detail?.evidence?.some(ev => ev.kind === 'code') ? h('a', { class: 'btn',
        href: workspaceLink(d, firstOpen.id, { reading: 'code', source: firstOpen.detail.evidence.findIndex(ev => ev.kind === 'code') }) }, 'Read code first') : null,
      h('span',{class:'small muted'}, openFindingsCount+' open of '+d.findings.length+' total')) : null,
    prActions(d),
    tabBar, panel,
  );
  const current = sub || primary;
  const showItem = key => selectView('Spec & Coverage', 'Items', {key, snapshot:reviewItemKey(d, key)});
  if (current === 'Verification' && v) {
    const center = verificationView(d, showItem);
    add(body, center);
    if (state.jumpVerification === id) {
      state.jumpVerification = null;
      center.focus({ preventScroll: true });
      center.scrollIntoView({ block: 'start' });
    }
    return;
  }
  if (current === 'Spec' || current === 'Items') {
    const content = current === 'Spec' ? prSpecView(intent, d, body) : add(body, itemsView(d));
    if (current === 'Items' && reviewItem) openReviewItem(body, d, reviewItem);
    else if (d.items?.length && state.tabFocus?.hash === location.hash) tabBar.scrollIntoView({block:'start'});
    return content;
  }
  if (current === 'Logs') return add(body, await prLogsView(id));
  // Progress, calls and timeline are useful while a run is still going.
  if (current === 'Progress' || current === 'Calls') {
    put(body,h('p',{role:'status'},'Loading '+current.toLowerCase()+'…'));
    try {
      put(body, await (current === 'Progress' ? prProgressView(id, progress) : callsView(id)));
    } catch (err) {
      put(body,h('p',{class:'notice bad',role:'alert'},current+' unavailable. '+err.message,
        h('button',{class:'btn',onclick:()=>render()},'Retry')));
    }
    if (current === 'Calls' && !signal.aborted && state.tabFocus?.hash === location.hash) {
      panel.scrollIntoView({block:'start'});
    }
    return;
  }
  if (current === 'Behavior') return add(body, behaviorPanel(d));
  if (current === 'Timeline') return add(body, timelineView(d));
  if (current === 'Plan') return add(body, filePlanView(d.filePlan,id),
    d.filePlan?.files.length ? h('details', {class:'fold'}, h('summary',{},'Original review plan'),
      h('pre',{class:'code'},d.plan || 'No plan yet.')) : h('pre',{class:'code'},d.plan || 'No plan yet.'));
  // The impact and flow graphs exist from planning on, before any verdict.
  if (current === 'Impact' || current === 'Flows') add(body, screenPathsView(d));
  if (current === 'Impact') return add(body, impactView(d));
  if (current === 'Flows') {
    if(d.behavior?.diagnostics)add(body,behaviorDiagnostics(d.behavior));
    return add(body, flowsView(d, (findingId) => {
      state.focusFindingId = findingId;
      selectView('Findings');
    }));
  }
  // Findings of accepted packets show while the run goes on.
  if (current === 'Cost' && d.reviewUsage) {
    add(body, sessionUsage(d.reviewUsage));
    if (!v) return;
    add(body, h('p', {class:'muted'}, 'Packet receipt breakdown below is included in the session total.'));
  }
  if (!v && d.reviewer && current === 'Brief & Decide') return add(body,
    h('p', { class:'notice' }, 'Decision unavailable. ' + (d.preliminary?.packets || 0) +
      ' packet(s) with matching receipts. ' + (d.preliminary?.findings?.length || 0) + ' preliminary finding(s).'));
  if (!v && current === 'Findings') return add(body, preliminaryView(d, id, Boolean(job)));
  if (!v) return add(body, h('p', { class: 'muted' }, 'Results appear here once the run is validated.'));
  if (current === 'Brief & Decide' || current === 'Findings') {
    if (d.evidenceRepair?.groups.length) add(body, evidenceRepairPanel(d, selectView));
    add(body, reviewQuality(d, id => {
      state.focusFindingId = id;
      selectView('Findings');
    }));
  }
  if (current === 'Brief & Decide') {
    add(body, briefView(d.brief, d, (findingId) => {
      state.focusFindingId = findingId;
      selectView('Findings');
    }, () => selectView('Spec & Coverage', 'Flows'),
    showItem));
  } else if (current === 'Findings') {
    if (state.focusFindingId) {
      const target = d.findings.find(x => x.id === state.focusFindingId);
      if (target) {
        state.filters.bucket = 'all';
        state.filters.sev.add(target.severity);
        state.filters.tier.add(trustTierOfMeta(target));
        state.filters.group = inFindingGroup(target) ? 'open' : 'all';
      }
    }
    add(body, findingsView(d, reading, selectView), advisorView(d), refactorView(d));
    if (state.focusFindingId) {
      const targetId = state.focusFindingId;
      state.focusFindingId = null;
      const el = [...body.querySelectorAll('[data-finding-id]')].find(node => node.getAttribute('data-finding-id') === targetId);
      if (el) {
        reading.remember(d.findings.find(x => x.id === targetId), undefined, false);
        revealFinding(el);
      }
    }
  } else if (current === 'Overview') add(body, overviewView(d));
  else if (current === 'Viewpoints') add(body, viewpointsView(d));
  else add(body, costView(d, selectView), unitsView(d));
}

// A reviewed expectation belongs to its validation. A ticket decision
// always belongs to the current ticket, even if it reuses the same IDs.
async function prSpecView(intent, d, host = h('div', {})) {
  const reviewed = Boolean(d.items?.length);
  const jump = h('div', { class:'review-jump' });
  if (reviewed) add(host, itemsView(d, jump));
  if (!intent) {
    if (!reviewed) add(host, h('p', { class:'muted' }, d.validation
      ? 'No requirement checks were recorded for this review. You can provide a spec when starting a deep audit.'
      : 'No requirement results yet. Check the review progress.'));
    return host;
  }
  const link = h('a', { href: '#/ticket/' + encodeURIComponent(intent.key) }, intent.key);
  if (intent.state === null) {
    if (!reviewed) add(host, h('p', { class:'muted' }, 'Ticket specification not built yet. Check the run status before retrying.'));
    return host;
  }
  const current = h('section', { class:'current-spec' });
  const loading = h('p', { role:'status', class:'muted' }, 'Loading current ticket…');
  add(host, current);
  add(current, loading);
  let t;
  try {
    t = await api('GET', '/api/tickets/' + encodeURIComponent(intent.key));
  } catch {
    put(current, h('p', { role:'alert', class:'notice' }, 'Could not load the current ticket. ', link, ' ',
      h('button', { class:'btn', onclick:() => render() }, 'Retry')));
    return host;
  }
  if (!t.spec) {
    if (reviewed) put(current, h('p', { class:'small muted' }, 'Current ticket · ', link));
    else put(current, h('p', {}, 'Current ticket · ', link), t.requirements?.items?.length
      ? requirementsBrief(t) : h('p', { class:'muted' }, 'Formal specification not built yet.'));
    return host;
  }
  if (reviewed) {
    current.setAttribute('tabindex', '-1');
    add(jump, h('button', {
      class:'btn', onclick:() => { current.focus({preventScroll:true}); current.scrollIntoView({block:'start'}); },
    }, 'Read current ticket'));
  }
  put(current,
    h('h2', {}, 'Current ticket · ', link),
    reviewed ? h('p', {class:'muted'}, 'This version may have changed. A decision here applies only to this ticket version.') : null,
    h('div', {class:'row my10'}, statusBadge(t.state),
      h('span', {}, intent.source === 'ticket' ? 'Provided requirements' : 'Derived from the PR'),
      h('span', {}, t.spec.review_items.length + ' review items'),
      h('span', {class:'muted'}, t.spec.clean ? 'No gaps or conflicting rules in the table' : 'Check the rules and open questions')),
    specDecision(intent.key, t), specTables(t.spec));
  return host;
}

// Logs of a run that stay readable after its job ended: the latest
// dashboard job's log (streamed while it runs) and the run's driver log.
async function prLogsView(id) {
  const job = state.jobs.filter((j) => j.target && j.target.type === 'pr' && j.target.id === id).sort((a, b) => String(b.queued_at).localeCompare(String(a.queued_at)))[0];
  const jobPre = h('pre', { class: 'log live-log tall-log' });
  const driverPre = h('pre', { class: 'log live-log tall-log' });
  if (job && ['queued', 'running'].includes(job.status)) followJob(job.id, { pre: jobPre });
  else if (job) logSink(jobPre)(`${(await api('GET', `/api/jobs/${job.id}/log?from=0`).catch(() => ({ text: '' }))).text}\n`);
  const dl = await api('GET', `/api/prs/${encodeURIComponent(id)}/log`).catch(() => ({ text: '', truncated: false }));
  logSink(driverPre)(dl.text);
  return [
    logTools([jobPre, driverPre], id),
    h('h3', {}, job ? `Job log: ${job.kind} ${job.title} (${job.status})` : 'Job log'),
    job ? jobPre : h('p', { class: 'muted small' }, 'No dashboard job for this run: it was started from a terminal, or its job was cleaned up.'),
    h('h3', {}, `Driver log${dl.truncated ? ' (last 200 KB)' : ''}`),
    dl.text ? driverPre : h('p', { class: 'muted small' }, 'Empty.'),
  ];
}

// Errors only (stack traces included) and a download of what the logs show.
function logTools(pres, name) {
  const search = h('input',{type:'search','aria-label':'Search logs',placeholder:'Search logs…',oninput:()=>{
    for (const pre of pres) {
      pre.dataset.query = search.value.toLowerCase();
      for (const line of pre.children) line.hidden = !line.textContent.toLowerCase().includes(pre.dataset.query);
    }
  }});
  const errorsOnly = h('input', { type: 'checkbox', onchange: (e) => pres.forEach((p) => p.classList.toggle('log-errors-only', e.target.checked)) });
  const download = () => {
    const text = pres.map((p) => [...p.childNodes].map((n) => n.textContent).join('\n')).join('\n\n----\n\n');
    const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/plain' })), download: `${name}.log` });
    document.body.append(a);
    a.click();
    a.remove();
  };
  return h('div', { class: 'row' }, search, h('label', {}, errorsOnly, ' Errors only'), h('button', { class: 'btn', onclick: download }, 'Download logs'));
}

// A path convention, not a build graph. Keep every unrecognized path together.
function planJavaGroups(rows) {
  const groups = new Map(), other = {files:0,attention:0};
  for (const row of rows) {
    let bucket = other;
    if (row.file.endsWith('.java')) {
      const parts = row.file.split('/'), i = parts.indexOf('src'), kind = parts[i+1];
      if (i >= 0 && i === parts.lastIndexOf('src') && (kind === 'main' || kind === 'test') &&
          parts[i+2] === 'java' && !parts.some(p=>!p || p === '.' || p === '..')) {
        const prefix = parts.slice(0,i).join('/');
        if (!groups.has(prefix)) groups.set(prefix,{prefix,main:0,test:0,attention:0});
        bucket = groups.get(prefix);
        bucket[kind]++;
      }
    }
    if (bucket === other) other.files++;
    if (row.attention) bucket.attention++;
    row.sourceGroup = bucket;
  }
  if (!groups.size) return [];
  const ordered = [...groups.keys()].sort().map(key=>groups.get(key));
  if (other.files) ordered.push(other);
  return ordered;
}

function filePlanView(plan,id) {
  if (!plan?.files.length) return null;
  const rows = plan.files.map(file=>({file,owners:[],attention:false}));
  for (const unit of plan.units) {
    const unresolved = unit.required && unit.jobs.some(j=>j.status !== 'EXECUTED_PASS');
    for (const i of unit.files) {
      rows[i].owners.push(unit);
      if (unresolved) rows[i].attention = true;
    }
  }
  for (const row of rows) if (!row.owners.length) row.attention = true;
  const sources = planJavaGroups(rows);
  const sourceLabel = s => (s.files ? 'Other paths · '+s.files+(s.files===1?' file':' files')
    : (s.prefix || '.')+'/ · '+s.main+' main · '+s.test+' test')+
    ' · '+s.attention+(s.attention===1?' needs':' need')+' attention';
  const source = h('select',{class:'review-search','aria-label':'Java source group',onchange:update},
    h('option',{},'All paths'),sources.map(s=>h('option',{},sourceLabel(s))));
  // Keep the full option readable below the focus ring on narrow screens.
  const selected = h('p',{class:'small mono',role:'status'});
  const browse = sources.length ? [
    h('p',{},h('label',{class:'row'},'Java source group',source)),selected,
    h('p',{class:'small muted'},'Totals use the full plan. Groups pair .java files under src/main/java and src/test/java by folder. Counts do not measure test coverage.')
  ] : null;
  const query = h('input',{type:'search',class:'review-search','aria-label':'Search file assignments',
    placeholder:'File, folder or exact unit ID…'});
  const filter = h('input',{type:'checkbox'});
  const count = h('span',{role:'status',class:'small'});
  const list = h('ol',{class:'stack'});
  const size = 40;
  let start = 0, matches = rows;
  let group = null;
  const editSummary = h('div',{role:'status',class:'small'});
  const mixed = h('input',{type:'checkbox',onchange:update});
  const groupFilter = h('button',{type:'button',class:'btn',hidden:true,onclick:()=>{
    group = null;
    groupFilter.hidden = true;
    update();
    query.focus();
  }});
  const editFilters = h('div',{class:'row',hidden:true},
    h('label',{},mixed,' Only files with both repeated and distinct edits'),groupFilter);
  const compare = h('button',{type:'button',class:'btn',onclick:async()=>{
    compare.disabled = true;
    put(editSummary,'Comparing edits across reviewable files…');
    try {
      const data = await api('GET','/api/prs/'+encodeURIComponent(id)+'/edits?context='+encodeURIComponent(plan.context));
      if (data.length !== rows.length) throw Error('Plan changed. Reload the review.');
      let repeated = 0, both = 0;
      rows.forEach((row,i)=>{
        row.edits = data[i];
        const blocks = row.edits?.blocks || [];
        row.repeated = blocks.some(b=>b.files>1);
        row.mixed = row.repeated && blocks.some(b=>b.files===1);
        if (row.repeated) repeated++;
        if (row.mixed) both++;
      });
      put(editSummary,repeated+' files share edits · '+both+' also have distinct edits · '+data.filter(x=>!x).length+' unavailable. ',
        'Compares consecutive added and removed lines containing letters or numbers, including whitespace. Identical edits can have different effects.');
      compare.hidden = true;
      editFilters.hidden = false;
      update();
      mixed.focus();
    } catch (err) {
      put(editSummary,err.message);
      compare.disabled = false;
    }
  }},'Find repeated edits');
  function editDetails(row) {
    if (row.edits === undefined) return null;
    if (!row.edits) return h('div',{class:'small muted'},'Edit comparison unavailable');
    const blocks = row.edits.blocks;
    if (!blocks.length) return h('div',{class:'small muted'},'No comparable edits');
    const parts = h('div',{class:'stack'});
    const details = h('details',{},h('summary',{},blocks.length+' edits · '+
      (row.mixed?'Repeated and distinct':row.repeated?'Repeated':'Distinct')),parts);
    details.ontoggle = () => {
      if (!details.open || parts.childNodes.length) return;
      for (const b of blocks) {
        if (group != null && group !== b.group) continue;
        const line = h('div',{class:'row'});
        const holders = [];
        for (const [range,path,revision] of [[b.removed,row.edits.base,'base'],[b.added,row.file,'reviewed']]) {
          if (!range) continue;
          const [first,last] = range;
          const toggle = inlineSourceToggle(id,{path,revision,context:plan.context,start_line:first,end_line:last,
            label:(revision==='base'?'Base ':'Head ')+first+(last===first?'':'–'+last)});
          add(line,toggle.btn);
          holders.push(toggle.holder);
        }
        add(line,b.files===1?'Distinct':group!=null?'Repeated':h('button',{type:'button',class:'btn',onclick:()=>{
          group = b.group;
          source.selectedIndex = 0;
          query.value = '';
          filter.checked = mixed.checked = false;
          groupFilter.hidden = false;
          put(groupFilter,'Clear shared edit filter ('+b.files+' files)');
          update();
          groupFilter.focus();
        }},'Show all '+b.files+' files with this edit'));
        add(parts,line,holders);
      }
    };
    return details;
  }
  const back = h('button',{type:'button',class:'btn',onclick:()=>{start-=size;draw();}},'Previous files');
  const next = h('button',{type:'button',class:'btn',onclick:()=>{start+=size;draw();}},'Next files');
  function draw() {
    back.disabled = start === 0;
    next.disabled = start + size >= matches.length;
    list.start = start + 1;
    put(count,matches.length ? (start+1)+'–'+Math.min(start+size,matches.length)+' of '+matches.length+' matching files'
      : 'No matching files. Change the search or clear the filter.');
    put(list,matches.slice(start,start+size).map(row=>h('li',{},
      h('code',{},row.file),
      editDetails(row),
      row.owners.length ? row.owners.map(u=>h('div',{class:'small'},
        h('strong',{},u.id),u.required ? ' · Required' : ' · Optional',
        u.jobs.map(j=>[' · '+j.role+' ',h('span',{class:j.status==='EXECUTED_PASS'?'muted':''},j.status || 'Unknown')])))
        : h('div',{class:'small'},'No file assignment in this plan'))));
  }
  function update() {
    const term = query.value.trim().toLowerCase();
    const scope = sources[source.selectedIndex-1];
    put(selected,scope ? sourceLabel(scope) : '');
    start = 0;
    matches = rows.filter(r=>(!scope || r.sourceGroup === scope) && (!filter.checked || r.attention) &&
      (!mixed.checked || r.mixed) &&
      (group == null || r.edits?.blocks.some(b=>b.group===group)) &&
      (!term || r.file.toLowerCase().includes(term) || r.owners.some(u=>u.id.toLowerCase()===term)));
    draw();
  }
  query.addEventListener('input',update);
  filter.addEventListener('change',update);
  update();
  return h('section',{class:browse?'panel stack java-scope':'panel stack'},h('h2',{},'File assignments · '+rows.length+' reviewable files'),
    h('p',{class:'small'},'Job status describes the whole unit. A completed job does not prove that every file was reviewed.'),
    !plan.bound ? h('div',{class:'notice'},'No matching validation. Job status is unknown.') : null,
    plan.context && id && !isDemoMode() ? [h('div',{class:'row'},compare),editSummary,editFilters] : null,
    browse,query,h('label',{},filter,' Needs attention ('+rows.filter(r=>r.attention).length+') · Unassigned or required job incomplete or unknown'),
    h('div',{class:'row'},back,count,next),list);
}

function mixedAnswers(item) {
  return new Set((item.verdicts || []).map(n => n.verdict)).size > 1;
}

// Each count belongs to one runtime source. An issue may have more than one cause.
function verificationView(d, showItem) {
  const items = d.items || [];
  const ids = new Map();
  for (const {id} of items) ids.set(id, (ids.get(id) || 0) + 1);
  function itemLink(row, label) {
    if (!showItem || !d.validation.context_digest || !row.id || ids.get(row.id) !== 1) return null;
    return h('button', { type:'button', class:'btn', onclick:() => showItem(row.id) }, label + row.id);
  }
  // A mixed answer can still have a recorded pass. Keep shortcuts separate
  // from the record counts. Never infer a relationship from synthesis prose.
  const links = items.filter(mixedAnswers).map(row => {
    const button = itemLink(row, 'Compare ');
    if (!button) return null;
    const rule = itemRule(row);
    const answers = [...new Set(row.verdicts.map(n => ITEM_RESULT[n.verdict] || n.verdict))];
    return h('div', {class:'my10'}, h('strong', {}, rule ? rule[1] : row.text || row.expected),
      h('div', {class:'row mt8'}, button, answers.join(' / ')));
  }).filter(Boolean);
  const shortcuts = links.length ? h('details', {class:'fold small my10', open:links.length <= 5},
    h('summary', {}, 'Mixed answers · ' + links.length + (links.length === 1 ? ' item' : ' items')), links) : null;
  const groups = [
    { key: 'gaps', title: 'Coverage gaps', source: 'Validation', rows: d.validation.gaps || [] },
    { key: 'cannot_determine', title: 'Undecided requirements', source: 'Review items',
      rows: items.filter(r => r.result === 'cannot_determine') },
    { key: 'unverified', title: 'Unverified work', source: 'Synthesis', rows: d.overview?.unverified || [] },
  ];
  const query = h('input', { class: 'review-search', type: 'search', 'aria-label': 'Search verification records', placeholder: 'Search by file, unit, requirement or text…' });
  const results = h('div', {});
  const count = h('span', { class: 'small muted', role: 'status' });
  let selected = 'all';
  const choices = [{ key: 'all', title: 'All' }, ...groups].map(g => {
    const button = h('button', { type: 'button', class: 'filter', onclick: () => { selected = g.key; update(); } },
      g.title, g.rows ? ' (' + g.rows.length + ')' : '');
    return { key: g.key, button };
  });
  const missing = groups.filter(g => d.verification?.[g.key] != null && d.verification[g.key] !== g.rows.length);
  const total = groups.reduce((n, g) => n + g.rows.length, 0);
  function update() {
    const term = (query.value || '').trim().toLowerCase();
    for (const choice of choices) choice.button.setAttribute('aria-pressed', String(choice.key === selected));
    let shown = 0;
    const sections = groups.map(g => {
      if (selected !== 'all' && selected !== g.key) return null;
      const rows = g.rows.map(row => {
        const li = g.key === 'cannot_determine'
          ? h('li', {}, h('strong', {}, row.id + ' · ' + (row.text || row.label || 'Requirement')),
            row.expected ? h('p', {}, 'Expected · ', row.expected) : null,
            (row.verdicts || []).map(v => h('div', { class: 'small' }, h('code', {}, v.unit_id + '/' + v.role), ' · ', v.verdict, ' · ', v.note)))
          : h('li', {}, row);
        if (!li.textContent.toLowerCase().includes(term)) return null;
        if (g.key === 'cannot_determine') add(li, itemLink(row, 'Open '));
        return li;
      }).filter(Boolean);
      shown += rows.length;
      return rows.length ? h('section', { class: 'panel' },
        h('div', { class: 'row' }, h('h3', {}, g.title), h('span', { class: 'chip' }, g.source)),
        h('ol', {}, rows)) : null;
    });
    put(count, total === 1 && shown === 1 ? '1 record' : shown + ' of ' + total + (total === 1 ? ' record' : ' records'));
    put(results, shown ? sections : h('p', {}, total ? 'No records match these filters.' : 'No verification records available.'));
  }
  query.addEventListener('input', update);
  update();
  return h('div', { class: 'verification-center', tabindex: '-1', role:'region', 'aria-label':'Verification' },
    h('h2', {}, 'Verification'),
    h('p', { class: 'muted small' }, 'Records are grouped by source. Several records can refer to the same underlying problem.'),
    !d.overview ? h('div', { class: 'notice' }, 'Synthesis unavailable for this context. Unverified work may be missing.') : null,
    missing.length ? h('div', { class: 'notice bad' }, 'Counts differ from the summary for ', missing.map(g => g.title).join(', '), '.') : null,
    shortcuts, h('div', { class: 'row' }, query, count),
    h('div', { class: 'filters' }, choices.map(c => c.button)), results);
}

// Batch validation can fail even when every unit job passed.
function failedBatchOutcomes(v, progress) {
  if (v.status !== 'EXECUTED_FAIL' || v.drift?.length || !v.context_id ||
      progress?.context_id !== v.context_id || progress.phases?.batch?.status !== 'EXECUTED_FAIL' ||
      !progress.units?.length || progress.units.length !== progress.total_units) return null;
  const counts = new Map([['EXECUTED_FAIL', 0], ['INCONCLUSIVE', 0], ['EXECUTED_PASS', 0]]);
  for (const {status} of progress.units) {
    if (!counts.has(status)) return null;
    counts.set(status, counts.get(status) + 1);
  }
  const labels = { EXECUTED_FAIL: 'failed', INCONCLUSIVE: 'inconclusive', EXECUTED_PASS: 'passed' };
  return 'Unit jobs · ' + [...counts].filter(([, n]) => n).map(([key, n]) => n + ' ' + labels[key]).join(' · ');
}

function prSummary(d, selectView, progress) {
  const v = d.validation;
  const c = v.counts;
  const verification = d.verification || verificationCountsOf(v);
  const pending = verificationIssues(verification) > 0;
  const flagged = pending || !v.complete || v.status !== 'EXECUTED_PASS' || Boolean(v.drift?.length);
  const runProblem = !v.complete || v.status !== 'EXECUTED_PASS';
  // The detail and progress requests can straddle a change of revision.
  const otherRevision = runProblem && v.context_id && progress?.context_id && progress.context_id !== v.context_id;
  const firstFailure = runProblem && progress?.steps?.find(step => step.state === 'failed')?.label;
  const levels = ['P1', 'P2', 'P3', 'P4', 'withdrawn'];
  const blocking = d.brief?.verdict?.blocking || [];
  const hypotheses=d.hypotheses||[];
  const resolved=hypotheses.filter(o=>!['not_answered','cannot_determine'].includes(o.verdict));
  return h('div', { class: 'panel decision' },
    h('div', { class: 'row small muted' }, 'ARW recommendation', h('span', { class: 'spacer' }),
      h('span', {}, 'Your decision · ', d.gate?.decision && d.gate.decision !== 'NOT_RECORDED' && !d.gate.valid
        ? 'Stale decision' : statusText(d.gate?.decision || 'NOT_RECORDED'))),
    h('div', { class: 'row' },
      h('strong', { class: 'decision-title' }, d.reviewer?.status === 'partial' ? 'Incomplete review · investigation needed' : ({
        changes_requested: 'Changes requested', needs_investigation: 'Investigation needed',
        no_blocking_findings: 'No blocking findings',
      })[v.recommendation] || v.recommendation || 'Recommendation unavailable'),
      h('span', { class: 'spacer' }),
      h('span', { class: 'row' }, levels.filter(k => c[k]).map(k => h('span', { class: 'badge ' + k }, k + ' × ' + c[k])))),
    h('div', { class: 'row my10' },
      h('span', { class: 'status-pair' }, h('span', { class: 'small muted' }, 'Execution'), statusBadge(v.status, flagged),
        !v.complete ? h('span', { class: 'badge warn' }, 'incomplete') : pending ? h('span', { class: 'small muted' }, 'execution complete') : null),
      h('span', { class: 'status-pair' }, h('span', { class: 'small muted' }, 'Verification'), verificationBadge(verification))),
    d.investigations === null ? h('p', { class:'small muted' },
      'Investigation notes unavailable. The saved review could not be verified.')
      : d.investigations?.length ? h('details', { class:'notice investigation-notes' },
        h('summary', {}, 'Investigation requested · ' + d.investigations.length +
          (d.investigations.length === 1 ? ' model note' : ' model notes')),
        h('p', { class:'small' }, 'Check these questions against the code before deciding. Notes do not count as findings.'),
        d.investigations.map(n => h('div', {},
          h('strong', {}, n.unit_id + ' · ' + n.role), h('p', { dir:'auto' }, n.summary)))) : null,
    failedBatchOutcomes(v, progress),
    h('p', { class: 'decision-hint' }, v.drift?.length ? 'The reviewed inputs changed. Refresh before deciding.'
      : otherRevision ? 'Progress belongs to a different review. Refresh before deciding.'
      : firstFailure ? [h('strong', {}, 'First failed step · ', firstFailure), '. See Diagnostics for details.']
      : runProblem ? 'Check Diagnostics for unfinished or failed steps before deciding.'
      : pending ? 'Check ' + verificationTopics(verification) + ' before relying on this recommendation.'
      : v.recommendation === 'changes_requested' ? 'Inspect the open findings before approving.' : 'Review the evidence before recording your decision.'),
    h('div', { class: 'row' },
      selectView && blocking.length ? h('button', { class: 'btn primary', onclick: () => {
        state.focusFindingId = blocking[0].source;
        selectView('Findings');
      } }, blocking.length === 1 ? 'Inspect first blocker' : 'Inspect first blocker · ' + blocking.length + ' total') : null,
      pending ? verificationButton(d, selectView, 'Open verification · ' + verificationIssues(verification) +
        (verificationIssues(verification) === 1 ? ' record' : ' records')) : null),
    v.evidence_gaps?.length ? h('details', { class: 'fold small mt8' },
      h('summary', {}, limitedEvidence(v.evidence_gaps.length)),
      v.evidence_gaps.map(g => h('p', {}, h('code', {}, g.id), ' · ',
        Array.isArray(g.limitations) ? g.limitations.join(' ') : 'Details unavailable.'))) : null,
    h('details', { class: 'fold small mt8' }, h('summary', {}, 'Review details · validated ' + fmtTime(v.validated_at)),
      h('div', { class: 'mono' }, 'Context ' + v.context_id),
      levels.map(k => k + ' ' + (c[k] ?? '–')).join(' · '), ' · ', verificationIssues(verification), ' verification issues'),
    hypotheses.length ? h('details', { class: 'fold small mt8' },h('summary',{},'Hypothesis coverage '+resolved.length+' / '+hypotheses.length),
      hypotheses.map(o=>h('details',{},h('summary',{},o.rule+' · '+o.path+':'+o.line+' · '+o.verdict),
        h('p',{},o.trigger),h('p',{},o.counter_evidence),h('p',{},o.impact),
        (o.checks||[]).map(c=>h('p',{},c.id+' · '+c.result+' · '+c.reason)),
        (o.evidence||[]).map(e=>evidenceItem(d,e))))) : null,
    v.drift && v.drift.length ? h('div', { class: 'notice bad' }, `Context drift: ${v.drift.join('; ')}. Re-run the review with “Refresh”.`) : null,
    v.warnings && v.warnings.length ? h('div', { class: 'notice bad' }, h('strong', {}, `Instruction-like text aimed at AI reviewers (${v.warnings.length}): `), v.warnings.map((w) => h('div', { class: 'small' }, h('code', {}, w.where), ` ${w.text}`))) : null,
    v.size && v.size.large ? h('details', { class: 'notice fold' },
      h('summary', {}, 'Large PR · ' + v.size.files + ' files · ' + v.size.lines + ' changed lines · View split'),
      'Above the limits (' + v.size.limits.files + ' files / ' + v.size.limits.lines + ' lines). Units ran riskiest first.',
      h('ul', {}, (v.split || []).map((p) => h('li', { class: 'small' }, h('strong', {}, p.units.join(' + ')), ' — ' + p.files.length + ' file(s), ' + p.lines + ' lines, risk ' + p.risk + ': ' + p.desc)))) : null,
    v.opt_outs && v.opt_outs.length ? h('div', { class: 'notice' }, `Opt-outs recorded: ${v.opt_outs.join(', ')}`) : null,
    v.carried_over ? h('p', { class: 'small muted' }, v.carried_over.skipped
      ? `Full re-review after the push: ${v.carried_over.skipped}.`
      : `Incremental: ${v.carried_over.packets.length} packet(s) (${v.carried_over.packets.join(', ')}) and ${v.carried_over.rebuttals} rebuttal(s) carried over from context ${v.carried_over.from_context_id}; their files did not change and they were re-validated here.`) : null,
  );
}

function repairSummary(r) {
  if(!r)return null;
  const count=n=>n==null?'unknown':fmtNum(n);
  return h('details',{class:'small'},
    h('summary',{},'Repair calls '+r.calls+' · '+count(r.tokens)+' tokens · '+r.recovered+' local recoveries'),
    r.transportRetries?h('div',{},'Transport retries '+r.transportRetries+' · counted separately from content repairs'):null,
    h('div',{},r.accepted+' accepted after repair · '+r.notes+' caller note patches · '+r.failures+' rejected attempts'),
    h('div',{},'Caller checks '+r.checks+' · '+r.issues+' flagged rows · '+r.checkErrors+' tool errors'+(r.missing?' · incomplete tool data':'')),
    r.reusedNotes?h('div',{},r.reusedNotes+' checked notes reused in accepted submissions'):null,
    r.reasons.map(row=>h('div',{},row.reason+' · '+row.accepted+'/'+row.calls+' accepted · '+
      count(row.tokens)+' tokens · '+count(row.fresh_input)+' uncached input · '+
      (row.worker_ms==null?'unknown':fmtMs(row.worker_ms))+' worker time')),
    h('div',{class:'muted'},'Recorded model repairs only. Included in the session total. Worker times may overlap. Local recovery requires an accepted output.'));
}

function sessionUsage(u) {
  if (!u) return null;
  return h('div', {class:'stack small'},
    h('strong', {}, (u.study?u.study+' · ':'')+'Session total including preflight'),
    repairSummary(u.repairs),
    h('div', {}, [
      u.calls + (u.maxCalls==null?'':'/'+u.maxCalls) + ' calls', u.inflight + ' in flight',
      u.remaining_ms!=null && fmtMs(u.remaining_ms)+' until worker cutoff',
      'elapsed ' + fmtMs(u.elapsed_ms), 'reported input ' + fmtNum(u.tokens_in),
      cacheLabel(u.tokens_in, u.cacheKnown ? u.cached : null), 'output ' + fmtNum(u.tokens_out),
      u.inputBudget && 'soft input budget ' + fmtNum(u.inputBudget),
      u.reserved_input && 'pending estimate ' + fmtNum(u.reserved_input)
    ].filter(Boolean).join(' · ')),
    u.sampled_input ? h('div', {class:'small'},
      'Observed input including unfinished calls ≥ ' + fmtNum(u.tokens_in + u.sampled_input) +
      ' · temporary worker counts, already included in pending estimates while running') : null,
    u.inputBudget && u.tokens_in > u.inputBudget ? h('div', {class:'notice'},
      'Soft budget exceeded by ' + fmtNum(u.tokens_in - u.inputBudget) + ' input tokens. In-flight usage is reported after each call.') : null,
    u.missing_usage ? h('div', {class:'notice'}, 'Incomplete usage for ' + u.missing_usage + ' call(s). Totals may be higher.') : null,
    u.stop ? h('div', {class:'notice'}, 'Dispatch stopped · ' + u.stop) : null,
    u.exhausted?.length ? h('div', {class:'notice'}, 'Repair limit reached · ' + u.exhausted.join(', ')) : null);
}

function continuationForm(d) {
  const r = d.reviewer;
  if (isDemoMode() || r.measurements?.study || !r.progress || r.historical || !r.at ||
      !['partial','cancelled','failed','interrupted'].includes(r.status) ||
      (r.observed && r.observed.status !== 'current_at_check')) return null;
  const limit = (label,max) => h('input',{type:'number',min:1,max,required:true,'aria-label':label});
  const calls = limit('New call limit',10000);
  const minutes = limit('New minutes',1440);
  const previous = d.reviewUsage?.inputBudget;
  const input = h('input',{type:'number',min:1,max:100000000,required:previous!=null,
    value:previous??'',placeholder:'Optional','aria-label':'Input token budget'});
  const i = d.identity;
  const button = h('button',{class:'btn',type:'submit'},'Start continuation');
  const onsubmit = async e => {
    e.preventDefault();
    const budget = input.value ? Number(input.value) : undefined;
    const summary = budget ? 'a soft limit of '+budget+' input tokens' : 'no input token limit';
    if (button.disabled || !confirm('Continue '+i.repo+'#'+i.pr+' with '+calls.value+' new calls, '+
        minutes.value+' minutes and '+summary+'?')) return;
    button.disabled=true;
    try {
      await startJob(api('POST','/api/reviews',{
        reviewer:true,requestId:crypto.randomUUID().replaceAll('-',''),continueFrom:r.id,
        repo:i.repo,pr:i.pr,ticket:i.ticket||undefined,workers:d.reviewUsage?.workers,
        maxCalls:Number(calls.value),minutes:Number(minutes.value),inputBudget:budget
      }),'Reviewer continuation');
    } finally { button.disabled=false; }
  };
  return h('details',{},h('summary',{},'Continue with a new budget'),
    h('p',{},'Recheck this revision and reuse verified work. These limits apply only to the new attempt. Earlier calls remain recorded.'),
    h('form',{class:'stack',onsubmit},h('label',{},'New call limit ',calls),
      h('label',{},'New minutes ',minutes),
      h('label',{},'Input token budget ',input),
      h('small',{},'Soft limit including cached input. Running calls can exceed it. ',
        previous!=null ? 'Previous limit copied. You can change it.' : 'Leave blank for no input token limit.'),
      h('div',{},button)));
}

function previousAttemptUsage(u) {
  if (!u) return h('div',{class:'small'},'Previous attempt token usage unavailable.');
  const known = u.calls - u.missing;
  return h('div',{class:'small'},
    'Previous attempt only · ',
    known ? fmtNum(u.input)+' input tokens including cache · '+fmtNum(u.output)+' output tokens' : 'No reported token counts',
    u.missing ? ' · Incomplete usage. Counts cover '+known+' of '+u.calls+' calls.' : '',
    u.earlier ? ' Excludes '+u.earlier+' earlier calls.' : '');
}

function reviewerStatus(d) {
  const r = d.reviewer;
  const i = d.identity;
  const c = d.validation?.reviewer_coverage;
  const short = oid => oid?.slice(0, 12) || '—';
  return h('section', { class: 'panel stack' },
    h('div', { class: 'row' }, h('strong', {}, 'Reviewer · ' + r.status.replaceAll('_', ' ')),
      h('span', { class: 'badge' }, i.scope === 'approved-spec' ? 'Approved SPEC · ' + i.ticket : i.scope === 'diff-only' ? 'Diff only' : 'Scope unconfirmed'),
      !d.reviewUsage && r.calls != null ? h('span', { class: 'small' }, r.calls + ' model calls') : null),
    sessionUsage(d.reviewUsage),
    r.progress ? h('div',{class:'small'},'Assigned paths '+r.progress.assigned+' · Paths requested via read_lines this attempt '+r.progress.readRequests+
      ' · Paths with checkpoint evidence '+r.progress.verified+
      ' · Groups saved '+r.progress.saved+'/'+r.progress.groups+'. File verdicts require a validated packet.',
      r.progress.pending.length ? h('div',{},'Without checkpoints · '+r.progress.pending.join(', ')) : null) : null,
    r.previousCalls!=null ? h('div',{class:'small'},r.previousCalls+' prior calls · '+(r.previousCalls+r.calls)+' total across attempts') : null,
    r.continuedFrom ? previousAttemptUsage(d.priorUsage) : null,
    continuationForm(d),
    h('div', { class: 'small mono' }, 'Head ' + short(i.head_sha) + ' · ' + (i.base_ref || 'Target') + ' ' + short(i.target_sha) + ' · Merge base ' + short(i.base_sha)),
    h('div', { class: 'small' }, c ? c.reviewed + '/' + c.eligible + ' paths reviewed · ' + c.skipped + ' skipped · ' : '',
      r.outcome.replaceAll('_', ' '), ' · ', r.reason),
    c?.gaps?.length ? h('details', {}, h('summary', {}, 'Open obligations (' + c.gaps.length + ')'), c.gaps.map(x => h('p', {}, x))) : null,
    d.unresolvedChecks?.length ? h('div',{class:'notice'},
      h('strong',{},'Unresolved checks ('+d.unresolvedChecks.length+')'),
      d.unresolvedChecks.map(x=>h('p',{},x.unit_id+' / '+x.viewpoint+' · '+x.note))) : null,
    r.observed ? h('div', { class: r.writable ? 'small' : 'notice' },
      'GitHub · ' + r.observed.status.replaceAll('_', ' ') + ' · ' + fmtTime(r.observed.checked_at), ' ', r.observed.reason || '') : null,
    r.writable ? h('div', { class: 'small muted' }, r.status === 'completed'
      ? 'Approve or reject this report locally, or leave it undecided. Your PR decision on GitHub is separate.'
      : 'Incomplete review. Approval is disabled. You can reject the local report or leave it undecided.') : null,
    !r.writable ? h('div', { class: 'notice' }, r.at && !r.digest
      ? 'Read only. No validated report. See the job log for errors and Findings for any preliminary results.'
      : 'Read only. Verify the current session before deciding.') : null);
}

// A refresh can replace planning receipts. Read them only on demand and
// bind the preview to the decision page the reviewer actually opened.
function beforeRerun(d) {
  const result = h('div', {role:'status', 'aria-live':'polite'});
  const button = h('button', {type:'button', class:'btn', onclick:load}, 'Cost before re-run');
  async function load() {
    if (button.getAttribute('aria-disabled') === 'true') return;
    button.setAttribute('aria-disabled', 'true');
    put(result, h('p', {}, 'Checking cost snapshot…'));
    try {
      const fresh = await api('GET', '/api/prs/' + encodeURIComponent(d.id) + '?view=cost');
      const s = fresh.costSnapshot;
      if (fresh.id !== d.id || fresh.gate?.version !== d.gate.version ||
          !s?.context || s.context !== d.validation.context_id) {
        return put(result, h('p', {class:'notice'}, 'Snapshot unavailable or review changed. Reload the review to check again.'));
      }
      const missing = ['base','head','patch','plan','tool','model','effort'].filter(k => !s[k]);
      const complete = s.status === 'EXECUTED_PASS' && s.reviewComplete && s.gaps === 0;
      const json = JSON.stringify(s, null, 2);
      put(result,
        h('h3', {}, 'Planning + review · ', s.context),
        h('p', {class:s.totalTokens == null ? 'notice' : ''},
          s.totalTokens == null ? 'Total unknown. Check receipts in Diagnostics → Cost.' : fmtNum(s.totalTokens) + ' tokens',
          ' · ', fmtNum(s.calls), ' calls · ', s.status || 'Unknown status', ' · ', fmtNum(s.gaps), ' gaps'),
        !complete && h('p', {class:'notice'}, 'Review incomplete or unsuccessful. Keep this as a partial record only.'),
        missing.length ? h('p', {class:'notice'}, 'Missing comparison fields · ', missing.join(', ')) : null,
        h('p', {class:'small'}, 'A refresh can replace planning receipts. Save this snapshot separately before starting. Compare only completed reviews with matching source, scope and settings.'),
        h('button', {type:'button', class:'btn', onclick:()=>copyText(json, 'Cost snapshot copied')}, 'Copy cost snapshot'),
        h('details', {}, h('summary', {}, 'View snapshot JSON'), h('pre', {tabindex:0}, json)));
    } catch {
      put(result, h('p', {class:'notice'}, 'Could not load the snapshot. Select Cost before re-run to retry.'));
    } finally {
      button.setAttribute('aria-disabled', 'false');
    }
  }
  return {button, result};
}


function prActions(d) {
  const { repo, pr } = d.identity;
  const local = d.identity.local || null;
  const gate = d.gate || { decision: 'NOT_RECORDED' };
  const snapshot = !local && !d.reviewer && !d.legacyUnbound && d.validation?.context_id && gate.version
    ? beforeRerun(d) : null;
  const blocked = isDemoMode() || !gate.version || Boolean(d.reviewer && !d.reviewer.writable);
  const rerun = () => startJob(local
    ? api('POST', '/api/reviews/local', { dir: local.dir, base: local.base, mode: local.mode })
    : api('POST', '/api/reviews', { repo, pr, refresh: true }), 'Review');
  const readBack = async () => {
    try {
      const r = await api('POST', `/api/prs/${encodeURIComponent(d.id)}/feedback`, {});
      const c = r.record.counts;
      toast(r.record.state === 'PENDING' ? 'Still pending on GitHub' : `kept ${c.kept} · edited ${c.edited} · dropped ${c.dropped}`);
      render();
    } catch (err) {
      toast(err.message);
    }
  };
  const note = h('input', { type: 'text', 'aria-label': 'Decision note', placeholder: 'Note (optional)', class: 'minw' });
  const confirmHost = h('div', { class: 'mt8' });
  const ps = d.publish_summary;
  const consequenceText = ps
    ? `${ps.inline} inline · ${ps.advisory_preexisting} advisory pre-existing · ${ps.summary_only} summary · ${ps.omitted} omitted (rejected)`
    : null;
  const submitDecision = async (decision, request_id) => {
    try {
      const result = await api('POST', `/api/prs/${encodeURIComponent(d.id)}/gate`, { decision, note: note.value, expected: gate.version, request_id });
      toast(result.replayed ? 'Earlier decision already saved. Check the current status.' : `Review ${decision}`);
      render();
    } catch (err) {
      toast(err.message);
    }
  };
  const decide = (decision) => () => {
    const requestId = crypto.randomUUID();
    const label = decision === 'approved' ? 'Approve' : 'Reject';
    put(confirmHost, h('div', { class: 'gate-confirm row small' },
      h('strong', {}, `${label} ${repo}#${pr} for ${d.validation.context_id}? This records a local decision.`),
      consequenceText ? h('span', { class: 'muted' }, `If you publish later: ${consequenceText}`) : null,
      h('button', { type: 'button', class: `btn ${decision === 'approved' ? 'primary' : 'danger'}`, onclick: () => submitDecision(decision, requestId) }, `Confirm ${label}`),
      h('button', { type: 'button', class: 'btn', onclick: () => put(confirmHost) }, 'Cancel')));
  };
  const approvalLocked = blocked || Boolean(d.reviewer && d.reviewer.status !== 'completed') ||
    !d.validation?.complete || d.validation.status !== 'EXECUTED_PASS';
  const availability = blocked ? 'Decision unavailable' : approvalLocked ? 'Approval unavailable until the run succeeds' : 'Approve or reject';
  return h('details', { class: 'panel fold review-actions' },
    h('summary', {}, 'Review actions', h('span', { class: 'small muted' }, ' · ', availability,
      d.published ? ' · Published' : '', d.feedback?.state === 'PENDING' ? ' · Feedback pending' : '')),
    h('div', { class: 'row' },
      h('span', { class: 'label' }, 'Human gate'),
      statusBadge(gate.decision, !gate.valid),
      gate.decision !== 'NOT_RECORDED' ? h('span', { class: 'small muted' }, `${gate.by || ''} ${fmtTime(gate.at)}${gate.valid ? '' : ' — STALE: outcome changed since'}`) : null),
    ps ? h('div', { class: 'gate-preview mt8' },
      h('span', { class: 'label' }, 'Gate consequence '),
      h('span', { class: 'mono' }, ps.recommendation),
      ps.complete ? '' : ' (incomplete)',
      ` · Publish preview: ${consequenceText}`,
      h('span', { class: 'muted mono' }, ` · context ${d.validation.context_id}`)) : null,
    d.validation && !d.legacyUnbound ? h('div', { class: 'row mt8' },
      isDemoMode() ? h('input', { type: 'text', placeholder: 'disabled in demo mode (read-only)', class: 'minw', disabled: true }) : note,
      h('button', { class: 'btn', disabled: approvalLocked, onclick: decide('approved') }, 'Approve'),
      h('button', { class: 'btn danger', disabled: blocked, onclick: decide('rejected') }, 'Reject'),
      h('span', { class: 'spacer' }),
      d.reviewer ? null : [h('a', { class: 'btn', href: `#/publish/${d.id}` }, local ? 'Preview draft…' : 'Publish…'),
      h('button', { class: 'btn', disabled: isDemoMode(), title: isDemoMode() ? 'Disabled in demo mode (read-only)' : null, onclick: () => startJob(api('POST', `/api/prs/${encodeURIComponent(d.id)}/validate`, {}), 'Validate') }, 'Re-validate'),
      h('button', { class: 'btn', disabled: isDemoMode(), title: isDemoMode() ? 'Disabled in demo mode (read-only)' : null, onclick: rerun }, local ? 'Re-run (new snapshot)' : 'Re-run (refresh)'),
      snapshot?.button]) : null,
    snapshot?.result,
    confirmHost,
    local ? h('div', { class: 'small muted mt8' }, `Local review of ${local.dir} (${local.mode}, base ${local.base}). There is no pull request yet, so it cannot be published.`) : null,
    d.published ? h('div', { class: 'small muted mt8' },
      `Published ${fmtTime(d.published.at)}: ${d.published.inline.length} inline + ${d.published.summary_only.length} summary${(d.published.omitted || []).length ? `, ${d.published.omitted.length} left out (rejected before)` : ''}`,
      d.published.html_url ? [' · ', h('a', { href: d.published.html_url, target: '_blank', rel: 'noopener noreferrer' }, 'open review on GitHub')] : '',
      !d.published.dry_run ? [' · ', h('button', { type: 'button', class: 'linkbtn', onclick: readBack, title: 'after you submitted the review: which comments you kept, edited or deleted' }, 'Read back from GitHub')] : '') : null,
    d.feedback ? h('div', { class: 'small mt8' },
      h('span', { class: 'label' }, 'Feedback '),
      d.feedback.state === 'PENDING' ? 'the review is still pending on GitHub — submit it, then read back again' : `kept ${d.feedback.counts.kept} · edited ${d.feedback.counts.edited} · dropped ${d.feedback.counts.dropped}${d.feedback.counts.disputed ? ` · disputed in thread ${d.feedback.counts.disputed}` : ''}${d.feedback.counts.fixed ? ` · reported fixed ${d.feedback.counts.fixed}` : ''}${d.feedback.counts.resolved ? ` · resolved ${d.feedback.counts.resolved}` : ''}`,
      h('span', { class: 'muted' }, ` (${d.feedback.state}, read ${fmtTime(d.feedback.at)})`)) : null,
  );
}

// While the run goes on: the findings of packets already accepted. Checked
// as packets only; not de-duplicated or red-teamed yet.
function preliminaryView(d, id, live) {
  const box = h('div', {});
  const draw = (pre) => {
    if (!pre || !pre.findings.length) {
      const accepted = pre ? ` (${pre.packets} packet(s) accepted)` : '';
      return put(box, h('p', { class: 'muted' }, live ? `No findings yet${accepted}. They appear here as each reviewer's packet is accepted.` : d.reviewer ? 'No final validation. No preliminary findings' + accepted + '.' : 'Results appear here once the run is validated.'));
    }
    return put(box,
      h('div', { class: 'notice' }, `Preliminary: ${pre.findings.length} finding(s) from ${pre.packets} accepted packet(s). Read only. Session validation is missing. These findings may change or be withdrawn.`),
      pre.findings.map((x) => findingCard(d, x, [])));
  };
  draw(d.preliminary);
  if (live) {
    let seen = d.preliminary ? d.preliminary.findings.length : 0;
    const signal = state.navigationRead?.signal;
    state.timers.push(pollVisible(async () => {
      try {
        const next = await api('GET', `/api/prs/${encodeURIComponent(id)}?view=common`, undefined, signal);
        if (next.validation) return render();
        const n = next.preliminary ? next.preliminary.findings.length : 0;
        if (n !== seen) {
          seen = n;
          draw(next.preliminary);
        }
      } catch {
        /* the run is between phases */
      }
      return null;
    }, 5000));
  }
  return box;
}

const TIER_META = {
  CORROBORATED: ['ok', 'CORROBORATED'],
  SINGLE_PASS: ['warn', 'SINGLE_PASS'],
  UNPROVEN: ['', 'UNPROVEN'],
  DISPUTED: ['warn', 'DISPUTED'],
  WITHDRAWN: ['', 'WITHDRAWN'],
};

function trustTierOfMeta(x) {
  if (x && x.trust_tier) return x.trust_tier;
  if (x && x.state === 'withdrawn') return 'WITHDRAWN';
  if (x && x.state === 'disputed') return 'DISPUTED';
  if (x && (x.state === 'unverified' || x.state === 'unresolved')) return 'UNPROVEN';
  return x && (x.corroborated || (x.votes || 1) >= 2) ? 'CORROBORATED' : 'SINGLE_PASS';
}

function trustTierBadge(tier) {
  if (!tier) return null;
  const [cls, label] = TIER_META[tier] || ['', tier];
  return h('span', { class: `badge ${cls} tier-${tier.toLowerCase()}` }, label);
}

async function copyText(text, okMsg = 'Copied to clipboard') {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else if (typeof document !== 'undefined' && document.body && document.execCommand) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.append(ta);
      ta.select();
      try {
        if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
      } finally { ta.remove(); }
    } else throw new Error('Clipboard unavailable');
    toast(okMsg);
  } catch (err) {
    toast(`Copy failed: ${err.message}`);
  }
}

function buildFixPrompt(d, meta) {
  const f = (meta && meta.detail) || {};
  const idn = (d && d.identity) || {};
  const code = (f.evidence || []).filter(e => e?.kind === 'code');
  const location = e => {
    const repo = e.repo ? e.repo + (e.source_ref_id ? '@' + e.source_ref_id : '') + ' ' : '';
    return `[${e.revision || 'reviewed'}] ${repo}${e.path}:${e.start_line}-${e.end_line}`;
  };
  const loc = code.map(location).join(', ');
  const quotes = code.slice(0, 3).map(e => `// ${location(e)}\n${e.quote || ''}`).join('\n\n');
  const lines = [
    `Fix finding ${meta.id} [${meta.severity} · ${trustTierOfMeta(meta)}]${idn.repo ? ` in ${idn.repo}#${idn.pr || ''}` : ''}:`,
    `Title: ${meta.title || f.title || ''}`,
    loc ? `Location: ${loc}` : null,
    f.asis ? `Current behaviour: ${f.asis}` : null,
    f.tobe ? `Expected behaviour: ${f.tobe}` : null,
    f.trigger ? `Trigger: Given ${f.trigger.given}; when ${f.trigger.when}; then ${f.trigger.then}.` : null,
    quotes ? `Code context:\n${quotes}` : null,
    f.fix && f.fix.kind === 'code_change'
      ? `Suggested fix (${f.fix.reason || ''}):\n- ${f.fix.asis}\n+ ${f.fix.tobe}`
      : f.fix && f.fix.reason ? `Resolution note: ${f.fix.reason}` : null,
    'Keep existing behaviour unchanged outside this fix and add or update a regression test.',
  ].filter(Boolean);
  return lines.join('\n\n');
}

function findingBucketOf(x) {
  if (x && x.ui_bucket) return x.ui_bucket;
  if (x && (x.bucket === 'pre_existing' || x.pre_existing)) return x.in_touched_flow ? 'advisory_preexisting' : 'preexisting';
  if (x && x.bucket === 'needs_verification') return 'needs_verification';
  if (x && (x.bucket === 'question' || (x.detail && x.detail.category === 'question'))) return 'question';
  if (x && (x.bucket === 'suggestion' || (x.detail && x.detail.category === 'suggestion'))) return 'suggestion';
  return 'blocking';
}

// The publication bucket includes lower severities. Only the runtime brief
// identifies the blockers shown in the decision summary.
function findingGroup(x, blockers) {
  if (blockers?.has(x.id)) return 'blocking';
  const bucket = findingBucketOf(x);
  return bucket === 'blocking' ? 'other' : bucket;
}

const BUCKET_META = [
  ['all', 'All'],
  ['blocking', 'Blockers'],
  ['other', 'Other findings'],
  ['needs_verification', 'Needs verification (non-blocking)'],
  ['advisory_preexisting', 'Advisory: Pre-existing in touched flow'],
  ['preexisting', 'Other pre-existing'],
  ['question', 'Questions'],
  ['suggestion', 'Suggestions'],
];

function evidenceRepairPanel(d, selectView) {
  const s = d.evidenceRepair;
  const ids = new Set(d.findings.map(f => f.id));
  function entry(e) {
    const inspect = ids.has(e.id) && e.warning !== 'FINDING_REMOVED';
    const compare = e.supports == null ? null : table(['Evidence', 'Before', 'After'], [
      ['Known IDs', e.before ?? '–', e.after ?? '–'],
      ['Support IDs in graph', e.graphBefore?.support ?? '?', e.graphAfter?.support ?? '?'],
      ['Counter IDs in graph', e.graphBefore?.counter ?? '?', e.graphAfter?.counter ?? '?'],
      ['Graph status', e.from ?? '–', e.to ?? '–']
    ]);
    return h('details', {class:'repair-entry'},
      h('summary', {}, h('strong', {}, e.id),
        e.supports != null && ' · Support IDs in graph after repair '+(e.graphAfter?.support ?? '?')+
          ' · '+e.candidates+(e.candidates === 1 ? ' candidate location' : ' candidate locations'),
        h('span', {class:'muted'}, compare ? ' · Compare' : ' · Details')),
      h('ul', {}, e.notes.map(note => h('li', {}, note))), compare,
      (e.changes || []).map(c => h('p', {class:'small'}, c.reference+' · '+c.from+' → '+(c.to || 'removed')+
        (c.linked ? ' · matched cited sources' : ' · missing matching sources'))),
      inspect && h('button', {class:'btn', onclick: () => { state.focusFindingId = e.id; selectView('Findings'); }}, 'Inspect finding'),
      h('button', {class:'btn', onclick: () => selectView('Diagnostics','Calls')}, 'Repair history'));
  }
  return h('section', {class:'panel evidence-repair'},
    h('h3', {}, 'Evidence repair'),
    h('p', {}, s.affected+' findings to inspect · '+s.issues+' diagnostics requiring attention · '+s.removed+' invalid IDs removed'),
    h('p', {class:'muted small'}, 'Counts show IDs in the graph out of entries submitted for each role. ? means the count is unknown. Graph membership and candidate locations alone do not prove a claim. Check the cited code separately.'),
    s.groups.map(g => h(g.info ? 'details' : 'div', {},
      h(g.info ? 'summary' : 'h4', {}, g.name+' ('+g.items.length+')'), g.items.map(entry))));
}

function reviewQuality(d, focus) {
  const diag = d.validation?.rebuttal_calibration;
  if (diag?.mode !== 'on' || !(diag.alerts?.length || diag.proposals?.length)) return null;
  const byId = new Map(d.findings.map(x => [x.id,x]));
  const link = id => h('button', { class:'linkbtn', type:'button', onclick:()=>focus(id) }, id);
  const conflicts = diag.alerts.filter(a => a.type === 'CONFLICTING_REBUTTALS').length;
  return h('section', {class:'notice review-quality'},
    h('strong', {}, 'Review quality · Human verification recommended'),
    h('p', {class:'small'}, [
      'Blockers '+(d.brief?.verdict?.blocking?.length ?? 'unknown'),
      'Needs verification '+d.findings.filter(x=>x.bucket==='needs_verification' && x.state!=='withdrawn').length,
      'Withdrawn '+d.findings.filter(x=>x.state==='withdrawn').length,
      'Conflicts '+conflicts, 'Withdrawal warnings '+(diag.alerts.length-conflicts),
    ].join(' · ')),
    diag.proposals.map(p => h('p', {}, link(p.id), ' · '+p.original_state+' → Needs verification (non-blocking). Repository contract not established.')),
    diag.alerts.map(a => h('div', {class:'mt8'},
      h('strong', {}, a.cluster_id+' · '+(a.type==='CONFLICTING_REBUTTALS'?'Conflicting rebuttals':'Multiple withdrawn regression candidates')),
      h('p', {}, a.type==='CONFLICTING_REBUTTALS'?'Reviewers disagree on '+a.differences.map(k=>({in_repo_contract:'the repository contract',pr_introduced:'whether the PR introduced the change',reachable:'reachability',concrete_harm:'concrete harm'})[k]||k).join(', ')+'.':'Reviewers agree the PR changed reachable behavior. Check whether that change was intended.'),
      a.ids.map(id=>{
        const m=byId.get(id);
        if(!m)return null;
        return h('details', {class:'fold small'},
          h('summary', {}, m.unit_id+' / '+m.role+' · '+(m.rebuttal_calibration?.original_state||m.state)+' · '+m.title),
          gateComparison(m), h('p',{},m.rebuttal?.reason||'Reason unavailable'), link(id));
      }))));
}

function gateComparison(m) {
  const g = m.rebuttal_gates;
  const labels = { reachable: 'Reachable', pr_introduced: 'Introduced by PR',
    in_repo_contract: 'Repository contract', concrete_harm: 'Concrete harm' };
  return g ? h('div', { class: 'row small' }, Object.entries(labels).map(([key, label]) =>
    h('span', { class: 'chip', title: key }, label, ' · ', g[key] || 'unknown'))) : null;
}

function inFindingGroup(x, group = 'open') {
  const duplicate = Boolean(x.duplicate_of || x.canonical === false);
  if (group === 'all') return true;
  if (group === 'withdrawn') return x.state === 'withdrawn';
  if (group === 'duplicates') return duplicate;
  if (group === 'warnings') return Boolean(x.rebuttal_alert || x.rebuttal_calibration);
  if (x.review_visible) return x.state !== 'withdrawn';
  return x.state !== 'withdrawn' && !duplicate;
}

function workspaceStart(rows) {
  return rows.filter(x => x.detail && inFindingGroup(x))
    .sort((a,b) => a.severity.localeCompare(b.severity))[0];
}

function findingScope(rows, group, change) {
  return h('label', {class:'row small'}, 'Status',
    h('select', {onchange:e => change(e.target.value)},
      ['open','all','withdrawn','duplicates',...(rows.some(x=>x.rebuttal_alert || x.rebuttal_calibration)?['warnings']:[])].map(key => h('option', {
        value:key, selected:group === key,
      }, key[0].toUpperCase()+key.slice(1)+' ('+rows.filter(x => inFindingGroup(x,key)).length+')'))));
}

function revealFinding(card) {
  card.open = true;
  card.firstElementChild.focus({ preventScroll: true });
  card.scrollIntoView({ block: 'start' });
}

function emptyFindings(d, selectView) {
  const v = d.validation;
  const verification = d.verification || verificationCountsOf(v);
  const topics = verificationTopics(verification);
  const incomplete = !v.complete || v.status !== 'EXECUTED_PASS' || d.reviewer?.status === 'partial';
  const stale = Boolean(v.drift?.length);
  const hint = stale ? 'The reviewed inputs changed. Refresh before deciding.'
    : incomplete ? 'The review is incomplete. Check progress before deciding.'
    : topics ? 'Check ' + topics + ' before deciding.'
    : 'Check the reviewed scope before deciding.';
  return h('section', {class:'panel'},
    h('h3', {}, 'No findings reported'), h('p', {}, hint),
    !d.overview ? h('p', {class:'notice'}, 'Synthesis unavailable. Unverified work may be missing.') : null,
    !d.brief?.verdict?.blocking ? h('p', {class:'notice'}, 'Brief unavailable. Blocker classification is unknown.') : null,
    !selectView || stale ? null : h('div', {class:'row'},
      incomplete ? h('button', {type:'button', class:'btn', onclick:() => selectView('Diagnostics', 'Progress')}, 'Check progress')
        : topics ? verificationButton(d, selectView, 'Open verification')
          : d.items?.length ? h('button', {type:'button', class:'btn', onclick:() => selectView('Spec & Coverage','Items')}, 'View review items') : null));
}

function findingsView(d, reading = ReviewNotes.open(d), selectView) {
  if (!d.findings.length && d.validation) return [emptyFindings(d, selectView)];
  const f = state.filters;
  const briefBlockers = d.brief?.verdict?.blocking;
  const blockers = briefBlockers ? new Set(briefBlockers.map(row => row.source)) : null;
  const groupOf = x => findingGroup(x, blockers);
  const TIERS = ['CORROBORATED', 'SINGLE_PASS', 'UNPROVEN', 'DISPUTED'];
  const bucketCounts = new Map();
  for (const x of d.findings) {
    if (!inFindingGroup(x, f.group)) continue;
    const b = groupOf(x);
    bucketCounts.set(b, (bucketCounts.get(b) || 0) + 1);
  }
  const bucketBar = h('div', { class: 'filters' }, BUCKET_META
    .filter(([k]) => k === 'all' || (k === 'blocking' && blockers) || bucketCounts.get(k) || f.bucket === k)
    .map(([k, lbl]) => {
      const cnt = k === 'all' ? [...bucketCounts.values()].reduce((a, b) => a + b, 0) : (bucketCounts.get(k) || 0);
      return h('button', { class: `filter${f.bucket === k ? ' on' : ''}`, 'aria-pressed': String(f.bucket === k), onclick: () => { f.bucket = k; render(); } }, `${lbl} (${cnt})`);
    }));
  const refine = (choices, selected) => choices.map(key => h('button', {
    class: 'filter' + (selected.has(key) ? ' on' : ''), 'aria-pressed': String(selected.has(key)),
    onclick: () => { selected.has(key) ? selected.delete(key) : selected.add(key); render(); },
  }, key));
  const refined = f.sev.size < 4 || TIERS.some(tier => !f.tier.has(tier));
  const filterBar = h('div', { class: 'filters' },
    !blockers ? h('span', { class: 'notice' }, 'Brief unavailable. Blocker classification is unknown.') : null,
    findingScope(d.findings, f.group, group => { f.group = group; f.bucket = 'all'; render(); }),
    h('details', { class: 'fold small', open: refined },
      h('summary', {}, 'Severity & confidence', refined ? ' · filters active' : ''),
      h('div', { class: 'filters refinement' }, refine(['P1', 'P2', 'P3', 'P4'], f.sev), refine(TIERS, f.tier))));
  const rank = { P1: 1, P2: 2, P3: 3, P4: 4 };
  const bucketRank = Object.fromEntries(BUCKET_META.map(([key], i) => [key, i]));
  const list = d.findings
    .filter((x) => f.sev.has(x.severity))
    .filter(x => inFindingGroup(x, f.group))
    .filter((x) => x.state === 'withdrawn' || f.tier.has(trustTierOfMeta(x)))
    .filter((x) => f.bucket === 'all' || groupOf(x) === f.bucket)
    .sort((a, b) => (a.state === 'withdrawn') - (b.state === 'withdrawn') || bucketRank[groupOf(a)] - bucketRank[groupOf(b)] || rank[a.severity] - rank[b.severity] || b.votes - a.votes);
  const dupesOf = (id) => d.findings.filter((x) => x.duplicate_of === id || (x.cluster_id && x.cluster_id === (d.findings.find((y) => y.id === id) || {}).cluster_id && x.id !== id));
  const distinctBuckets = new Set(list.map(groupOf));
  let bodyNodes;
  if (!list.length) {
    const total = d.findings.length;
    bodyNodes = [h('div', {class:'panel row'},
      h('p', {role:'status'}, 'No findings match these filters.'),
      h('button', {type:'button', class:'btn', onclick:() => {
        resetFindingFilters('all');
        state.tabFocus = {hash:location.hash, id:'review-panel'};
        render();
      }}, 'Show all ' + total + (total === 1 ? ' finding' : ' findings')))];
  } else if (f.bucket === 'all' && distinctBuckets.size > 1) {
    bodyNodes = [];
    for (const [bKey, bLbl] of BUCKET_META.slice(1)) {
      const group = list.filter((x) => groupOf(x) === bKey);
      if (!group.length) continue;
      bodyNodes.push(h('h3', { class: 'bucket-heading' }, `${bLbl} (${group.length})`), ...group.map((x) => findingCard(d, x, dupesOf(x.id), reading)));
    }
  } else {
    bodyNodes = list.map((x) => findingCard(d, x, dupesOf(x.id), reading));
  }
  const cards = bodyNodes.filter(node => node.getAttribute('data-finding-id'));
  if (!cards.length) return [bucketBar, filterBar, ...bodyNodes];
  const index = h('div', { class: 'finding-index' });
  const pane = h('div', { class: 'finding-pane' }, bodyNodes);
  const entries = new Map(list.map(x => [x.id, x]));
  const search = h('input', { type: 'search', class: 'review-search', 'aria-label': 'Search findings', placeholder: 'Search finding, file or ID…' });
  const status = h('span', { class: 'small muted', role: 'status' });
  const mode = h('button', { class: 'btn', onclick: () => { split = !split; draw(); } });
  let split = window.matchMedia('(min-width: 1200px)').matches;
  let selected = state.focusFindingId || reading.last?.id;
  const items = cards.map(card => {
    const id = card.getAttribute('data-finding-id');
    const x = entries.get(id);
    const path = x.detail?.evidence?.find(e => e.path)?.path || '';
    const button = h('button', { class: 'finding-pick', onclick: () => {
      selected = id;
      reading.remember(x, undefined, false);
      draw();
      revealFinding(card);
    } }, h('strong', {}, x.severity + ' · ' + x.title), reading.badge(x),
    h('span', { class: 'small muted' }, (BUCKET_META.find(([key]) => key === groupOf(x))?.[1] || groupOf(x)) + ' · ' + (path || id)));
    index.append(button);
    return { id, card, button, text: [id, x.title, ...(x.detail?.evidence || []).map(e => e.path)].join(' ').toLowerCase() };
  });
  const grid = h('div', { class: 'inspector' }, index, pane);
  function draw() {
    const query = search.value.toLowerCase().trim();
    const matches = items.filter(item => item.text.includes(query));
    const current = matches.find(item => item.id === selected) || matches[0];
    grid.classList.toggle('split', split);
    index.hidden = !split;
    put(mode, split ? 'List view' : 'Split view');
    put(status, matches.length + ' of ' + items.length + ' findings');
    for (const item of items) {
      item.button.hidden = !item.text.includes(query);
      item.button.setAttribute('aria-pressed', String(current === item));
      item.card.hidden = split ? current !== item : item.button.hidden;
      if (split && current === item) item.card.open = true;
    }
    for (const node of bodyNodes) if (node.className === 'bucket-heading') node.hidden = split || Boolean(query);
  }
  search.addEventListener('input', draw);
  draw();
  return [bucketBar, filterBar, h('div', { class: 'row' }, search, status, mode), grid];
}

function advisorView(d) {
  const a = d.advisor;
  if (!a) return [];
  const notes = [];
  if (a.status === 'SKIPPED') notes.push(`Skipped: ${a.reason || 'no standing defect clusters'}`);
  else if (a.status !== 'EXECUTED_PASS') notes.push(`Solution advisor did not succeed (${a.status}${a.reason ? `: ${a.reason}` : ''}).`);
  const clusters = (a.clusters || []).map((c) => h('div', { class: 'panel advisor-card' },
    h('div', { class: 'row' },
      h('strong', { class: 'mono' }, c.cluster_id),
      h('span', { class: 'chip' }, (c.finding_ids || []).join(', ')),
      h('span', { class: 'badge ok' }, `Recommended: ${c.recommended_option_id}`)),
    c.rationale ? h('p', { class: 'small mt8' }, c.rationale) : null,
    (c.options || []).length ? table(['Option', 'Kind', 'Effort', 'Risk', 'Summary', 'Trade-offs'], c.options.map((o) => [
      o.id === c.recommended_option_id ? h('strong', {}, `${o.id} ★`) : o.id,
      h('span', { class: 'badge' }, o.kind),
      o.effort,
      o.risk,
      o.summary,
      o.tradeoffs,
    ])) : null,
    c.plan_steps && c.plan_steps.length ? [h('div', { class: 'label mt8' }, 'Plan steps'), h('ol', { class: 'small' }, c.plan_steps.map((s) => h('li', {}, s)))] : null,
    c.follow_up_pr ? h('p', { class: 'small muted' }, h('span', { class: 'label' }, 'Follow-up PR '), c.follow_up_pr) : null));
  return section('Solution advisor (remediation options — non-blocking)',
    notes.map((n) => h('p', { class: 'small muted' }, n)),
    clusters.length ? clusters : (!notes.length ? h('p', { class: 'muted small' }, 'No remediation clusters.') : null));
}

// Refactor suggestions (ARW_REFACTOR): beside the findings, never among them.
// VERIFIED = the tests that cover the file passed before and after applying
// it; BROKEN = a passing test fails with it; UNVERIFIED = nothing could show.
const REFACTOR_DROPPED = [['not_simpler', 'not measurably simpler'], ['overlaps_finding', 'on lines an open defect finding quotes'], ['out_of_scope', 'on lines this PR did not add'], ['overlaps_suggestion', 'overlapping an earlier suggestion'], ['invalid', 'no longer locatable']];

function refactorView(d) {
  const r = d.refactor;
  if (!r) return null;
  const dropped = REFACTOR_DROPPED.filter(([k]) => r.dropped[k]).map(([k, text]) => `${r.dropped[k]} ${text}`);
  const notes = [
    r.status === 'SKIPPED' ? `Skipped: ${r.reason}` : null,
    r.status !== 'EXECUTED_PASS' && r.status !== 'SKIPPED' ? `The simplifier gave no valid answer (${r.status}${r.reason ? `: ${r.reason}` : ''}).` : null,
    r.errors.length ? `The stored suggestions no longer pass validation (${r.errors.length} error(s); first: ${r.errors[0]}): none is shown.` : null,
    dropped.length ? `Dropped by the runtime: ${dropped.join(', ')}.` : null,
    r.invalid ? `${r.invalid} invalid suggestion(s) dropped after the last repair attempt.` : null,
  ].filter(Boolean);
  const fb = (id) => ((d.feedback && d.feedback.refactor) || []).find((x) => x.id === id);
  const card = (s) => {
    const m = s.metrics;
    const cls = s.status === 'VERIFIED' ? 'ok' : s.status === 'BROKEN' ? 'bad' : 'warn';
    const seen = fb(s.id);
    return h('details', { class: `finding${s.status === 'BROKEN' ? ' withdrawn' : ''}` },
      h('summary', {},
        h('span', { class: 'badge' }, s.kind),
        h('span', { class: 'title' }, s.title),
        h('span', { class: `badge ${cls}`, title: s.verification && s.verification.reason ? s.verification.reason : '' }, s.status),
        h('span', { class: 'badge' }, `lines ${m.before.lines} → ${m.after.lines}`),
        seen && seen.verdict !== 'pending' ? h('span', { class: `badge ${seen.verdict === 'dropped' ? 'warn' : 'ok'}` }, `GitHub: ${seen.verdict}`) : null,
        h('span', { class: 'muted small mono' }, s.id)),
      h('div', { class: 'body' },
        h('p', {}, h('span', { class: 'label' }, 'Where '), h('code', {}, `${s.span.path}:${s.span.start}-${s.span.end}`), ` · nesting ${m.before.nesting} → ${m.after.nesting} · branches ${m.before.branches} → ${m.after.branches}`),
        h('p', {}, h('span', { class: 'label' }, 'Why '), s.reason),
        h('p', {}, h('span', { class: 'label' }, `${s.status} `), (s.verification && s.verification.reason) || ''),
        s.verification && s.verification.tests && s.verification.tests.length
          ? h('ul', { class: 'small' }, s.verification.tests.map((t) => h('li', {}, h('code', {}, t.path), ` — head: ${t.baseline}${t.after ? `, with the suggestion: ${t.after}` : ''}`)))
          : null,
        s.reuse ? h('p', { class: 'small' }, h('span', { class: 'label' }, 'Reuses '), h('code', {}, `${s.reuse.path}:${s.reuse.start_line}`)) : null,
        diffView(s.fix.asis, s.replacement)));
  };
  return [
    ...section('Refactor suggestions (not in the verdict)',
      h('p', { class: 'muted small' }, 'Simpler code for lines this PR added. Kept only when the replacement measures simpler, then run on the tests that cover the file. They never change the recommendation or the gate.'),
      notes.map((n) => h('p', { class: 'small' }, n)),
      r.suggestions.length ? r.suggestions.map(card) : notes.length ? null : h('p', { class: 'muted' }, 'No suggestion to show.')),
  ];
}

const STATE_TEXT = { preliminary: 'preliminary — not validated yet', stands: 'defense failed — stands', disputed: 'disputed by red-team', withdrawn: 'withdrawn by red-team', unresolved: 'red-team undecided', unverified: 'no valid rebuttal', not_challenged: 'not challenged (P3/P4)' };

function findingCard(d, meta, dupes, reading) {
  const f = meta.detail;
  const tier = trustTierOfMeta(meta);
  const bkt = findingBucketOf(meta);
  const card = h('details', { class: `finding${meta.state === 'withdrawn' ? ' withdrawn' : ''}`, 'data-finding-id': meta.id },
    h('summary', { onclick: () => { if (!card.open) reading?.remember(meta, undefined, false); } },
      h('span', { class: `badge ${meta.severity}` }, meta.severity),
      h('span', { class: 'title' }, meta.title),
      reading?.badge(meta),
      h('span', { class: `badge ${meta.state === 'stands' ? 'bad' : meta.state === 'withdrawn' ? 'ok' : 'warn'}` }, STATE_TEXT[meta.state] || meta.state),
      trustTierBadge(tier),
      bkt === 'needs_verification' ? h('span', { class: 'badge warn' }, 'needs verification') : null,
      bkt === 'advisory_preexisting' || bkt === 'preexisting' ? h('span', { class: 'badge warn' }, 'pre-existing') : null,
      meta.test_only ? h('span', { class: 'chip' }, 'test-only') : null,
      meta.in_touched_flow ? h('span', { class: 'chip' }, 'touched flow') : null,
      meta.rejected ? h('span', { class: 'badge warn', title: meta.rejected.reason }, `${meta.rejected.same ? 'rejected' : 'rejected before'}${meta.rejected.kind ? ` (${meta.rejected.kind})` : ''}`) : null,
      threadBadge(d.feedback && d.feedback.findings.find((x) => x.id === meta.id))));
  if (!f) return add(card, h('p', { class: 'notice' }, 'Finding details unavailable.'));
  const requirement = f.authority.kind === 'requirement' && d.items?.find(item => item.id === f.authority.id);
  const flows = (d.overview?.flows || []).filter(flow => flow.finding_ids?.includes(meta.id));
  const body = h('div', { class: 'body trail' },
    meta.rebuttal_calibration ? h('p',{class:'notice'},'Original state '+meta.rebuttal_calibration.original_state+' → Needs verification. No confirmed repository contract.') : null,
    meta.rebuttal_alert || meta.rebuttal_calibration ? gateComparison(meta) : null,
    FindingReader.scenario(f),
    FindingReader.regressionDraft(d, meta),
    h('h3', {}, 'Evidence'),
    FindingReader.evidence(d, f, index => reading?.remember(meta, index, false)),
    h('div', { class: 'row mt8' },
      d.validation ? reading?.link(meta) || h('a', { class: 'btn primary', href: workspaceLink(d, meta.id) }, 'Investigate finding') : null,
      h('span', { class: 'muted small mono' }, meta.id),
      h('span', { class: 'muted small' }, `votes ${meta.votes}${meta.file_voters && meta.file_voters > 1 ? `/${meta.file_voters}` : ''}`)),
    FindingReader.checks(d, meta),
    h('h3', {}, 'Expected behavior'),
    h('p', {}, f.tobe),
    h('details', { class: 'fold small' },
      h('summary', {}, 'Source · ', f.authority.kind, ' · ', f.authority.id),
      requirement ? h('p', {}, requirement.text, ' · ', requirement.result) : null,
      f.authority.source ? h('ul', {}, evidenceItem(d, f.authority.source)) :
        !requirement ? h('p', {}, 'No source attached.') : null),
    h('h3', {}, 'Current behavior'),
    h('p', {}, f.asis),
    flows.length ? h('details', { class: 'fold small' }, h('summary', {}, 'Related flows (' + flows.length + ')'),
      flows.map(flow => h('p', {}, h('strong', {}, flow.flow), ' · ', flow.change))) : null,
    reading?.tools(meta),
    h('div', { class: 'row mt12' },
      h('strong', {}, f.fix.kind === 'code_change' ? 'Suggested fix' : 'Decision needed'),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn', onclick: () => copyText(buildFixPrompt(d, meta), 'Fix prompt copied') }, 'Copy Fix Prompt')),
    (f.evidence || []).some(e => e?.kind === 'code' && e.revision === 'base')
      ? h('p', { class: 'small muted' }, 'The prompt labels earlier code as [base].') : null,
    h('p', { class: 'small' }, f.fix.reason),
    f.fix.kind === 'code_change' ? diffView(f.fix.asis, f.fix.tobe) : null,
    dupes.length
      ? h('details', { class: 'cluster-aliases mt8' },
          h('summary', { class: 'small muted' }, `Merged reports in cluster (${dupes.length}): ${dupes.map((x) => x.id).join(', ')}`),
          h('ul', { class: 'small cluster-alias-list' }, dupes.map((x) => {
            const ev0 = x.detail && Array.isArray(x.detail.evidence) ? x.detail.evidence.find((e) => e && e.kind === 'code') : null;
            const loc = ev0 ? `${ev0.path}:${ev0.start_line}` : null;
            const why = x.alias_reason ? ` — ${x.alias_reason}` : (x.cluster_id ? ` — runtime cluster ${x.cluster_id}` : '');
            return h('li', {},
              h('span', { class: `badge ${x.severity}` }, x.severity), ' ',
              h('code', {}, x.id), ' ',
              x.title || '',
              loc ? [' (', h('code', {}, loc), ')'] : null,
              why ? h('span', { class: 'muted' }, why) : null,
            );
          })))
      : null,
    meta.state === 'preliminary' ? null : judgementPanel(d,meta),
    meta.state === 'preliminary' ? null : rejectPanel(d, meta),
  );
  add(card, body);
  return card;
}

// What happened to the published comment on GitHub: verdict, thread replies.
function threadBadge(fb) {
  if (!fb || fb.verdict === 'pending') return null;
  const t = fb.thread;
  const text = [fb.verdict, t && t.signal, t && t.resolved ? 'resolved' : null, t && t.replies ? `${t.replies} repl${t.replies === 1 ? 'y' : 'ies'}` : null].filter(Boolean).join(' · ');
  const cls = fb.verdict === 'dropped' || (t && t.signal === 'disputed') ? 'warn' : 'ok';
  return h('span', { class: `badge ${cls}`, title: t && t.last_reply ? `${t.last_reply.user}: ${t.last_reply.text}` : 'on GitHub' }, `GitHub: ${text}`);
}

// Rejecting a finding remembers it for this repository: look-alikes in later
// reviews are marked, and minor ones are left out of the published draft.
function judgementPanel(d,meta) {
  const jState=d.judgements;
  if (!jState?.hashes[meta.id]) return null;
  const entries=jState.entries.filter(e=>e.finding_id===meta.id);
  const latest=entries.filter(e=>!e.stale).at(-1);
  const label=h('select', {'aria-label':'Feedback label', disabled: isDemoMode()},
    h('option',{value:''},'Choose assessment'),
    jState.labels.map(k=>h('option',{value:k},k.replaceAll('_',' '))));
  const reason=h('input',{type:'text',maxlength:'500',placeholder: isDemoMode() ? 'disabled in demo mode (read-only)' : 'Reason for assessment','aria-label':'Feedback reason', disabled: isDemoMode()});
  const save=async()=>{
    if (isDemoMode()) return;
    if (!label.value || !reason.value.trim()) return toast('Choose an assessment and explain why');
    try {
      await api('POST','/api/prs/'+encodeURIComponent(d.id)+'/judgements',{
        context_id:jState.context_id,version:jState.version,finding_id:meta.id,finding_hash:jState.hashes[meta.id],
        label:label.value,reason:reason.value.trim()
      });
      toast('Feedback saved locally');
      render();
    } catch (err) { toast(err.message); }
  };
  return h('details',{class:'mt8'},h('summary',{},'Developer feedback'+(latest?' · '+latest.label:'')),
    h('p',{class:'small muted'}, isDemoMode() ? 'Disabled in demo mode (read-only).' : 'Local assessment only. Does not reject, publish or approve.'),
    h('div',{class:'row'},label,reason,h('button',{class:'btn',type:'button',disabled: isDemoMode(),onclick:save},'Save feedback')),
    entries.map(e=>h('p',{class:'small'},(e.stale?'Previous revision · ':'')+fmtTime(e.at)+' · '+e.label+' · '+e.reason)));
}

function rejectPanel(d, meta) {
  if (d.reviewer || d.legacyUnbound) return null;
  const r = meta.rejected;
  const forget = async () => {
    if (isDemoMode()) return;
    try {
      await api('POST', `/api/memory/${encodeURIComponent(r.entry_id)}/forget`, {});
      toast('Forgotten');
      render();
    } catch (err) {
      toast(err.message);
    }
  };
  const note = r ? h('div', { class: 'notice' },
    r.same ? 'You rejected this finding' : `Looks like a finding rejected earlier (${r.how || 'similar'}, ${r.score})`,
    r.kind ? [' ', h('span', { class: 'badge' }, r.kind)] : null,
    `: ${r.reason} — ${r.source || ''} ${fmtTime(r.at)}. `,
    meta.publish_action === 'omit' ? 'It is left out of the published draft. ' : 'It is still published because of its severity. ',
    h('button', { type: 'button', class: 'linkbtn', disabled: isDemoMode(), onclick: forget }, r.same ? 'Undo' : 'Forget that rejection')) : null;
  if (r && r.same) return note;
  const kindOptions = [
    ['false_positive', 'False positive (not a defect)'],
    ['wontfix_style', "Won't fix / stylistic"],
    ['out_of_scope', 'Out of PR scope'],
    ['duplicate', 'Duplicate of another finding'],
  ];
  const kindSel = h('select', { 'aria-label': 'rejection kind', disabled: isDemoMode() }, kindOptions.map(([val, lbl]) => h('option', { value: val }, lbl)));
  const reason = h('input', { type: 'text', class: 'minw', placeholder: isDemoMode() ? 'disabled in demo mode (read-only)' : 'why it is wrong or not worth raising', maxlength: '500', disabled: isDemoMode() });
  const reject = async () => {
    if (isDemoMode()) return;
    if (!reason.value.trim()) return toast('Give a reason: it is shown when a similar finding comes back');
    try {
      await api('POST', `/api/prs/${encodeURIComponent(d.id)}/findings/${encodeURIComponent(meta.id)}/reject`, { reason: reason.value.trim(), kind: kindSel.value });
      toast('Rejected and remembered');
      render();
    } catch (err) {
      toast(err.message);
    }
  };
  return [note, h('details', { class: 'mt8' }, h('summary', {}, 'Reject this finding'),
    h('p', { class: 'small muted' }, 'ARW remembers the reason for future reviews. This can affect the publishing preview.'),
    h('div', { class: 'row mt8' }, kindSel, reason, h('button', { type: 'button', class: 'btn danger', disabled: isDemoMode(), onclick: reject }, 'Reject finding')))];
}

function diffView(asis, tobe) {
  const lines = [
    ...String(asis).replace(/\n$/, '').split('\n').map((l) => h('span', { class: 'diff-line del' }, `- ${l}`)),
    ...String(tobe).replace(/\n$/, '').split('\n').map((l) => h('span', { class: 'diff-line add' }, `+ ${l}`)),
  ];
  return h('pre', { class: 'code' }, lines);
}

function evidenceItem(d, ev) {
  return FindingReader.citation(d, ev);
}

function overviewView(d) {
  const out = [];
  if(d.static?.skb) {
    const k=d.static.skb;
    out.push(...section('System knowledge', h('p',{},k.snapshot?.slice(0,12)||'Unavailable',' · ',k.flows.length,' affected flows'),
      k.revisions.map(r=>h('p',{},r.source,' · ',r.ref,' · ',r.sha?.slice(0,12)||'Unknown')),
      k.gaps.length?h('div',{class:'notice'},'Compatibility not established · ',k.gaps.join(', ')):null));
  }
  if (d.overview) {
    out.push(...section('Flows', h('ul', {}, d.overview.flows.map((fl) => h('li', {}, h('strong', {}, fl.flow), ` — ${fl.change}`, fl.finding_ids.length ? h('span', { class: 'muted small' }, ` (${fl.finding_ids.join(', ')})`) : null)))));
    if (d.overview.unverified.length) out.push(...section('Unverified', h('ul', {}, d.overview.unverified.map((u) => h('li', {}, u)))));
  } else {
    out.push(h('p', { class: 'muted' }, 'No valid synthesis for this context.'));
  }
  if (d.static) out.push(...staticView(d.static));
  return out;
}

// CI results, linter hits and test impact collected before planning. They
// were given to the reviewers as leads; they are not findings.
function staticView(s) {
  const out = [];
  if (s.error) out.push(h('p', { class: 'notice' }, s.error));
  const ciCls = { success: 'ok', failure: 'bad', timed_out: 'bad', action_required: 'warn', neutral: '', skipped: '' };
  if (s.ci) {
    out.push(...section(`CI at ${String(s.head).slice(0, 12)}`,
      s.ci.error ? h('div', { class: 'notice' }, `Unavailable: ${s.ci.error}`) : null,
      !s.ci.error && !s.ci.checks.length && !s.ci.statuses.length ? h('p', { class: 'muted small' }, 'No check runs or statuses reported.') : null,
      s.ci.checks.length || s.ci.statuses.length ? table(['Check', 'Result', 'Detail'], [
        ...s.ci.checks.map((c) => [c.url ? h('a', { href: c.url, target: '_blank', rel: 'noopener noreferrer' }, c.name) : c.name, h('span', { class: `badge ${ciCls[c.conclusion] || 'warn'}` }, c.conclusion || c.status), c.title || '']),
        ...s.ci.statuses.map((st) => [st.context, h('span', { class: `badge ${st.state === 'success' ? 'ok' : st.state === 'pending' ? 'warn' : 'bad'}` }, st.state), st.description || '']),
      ]) : null,
      s.ci.annotations.length ? h('ul', {}, s.ci.annotations.map((a) => h('li', { class: 'small' }, h('span', { class: 'mono' }, `${a.path}:${a.line}`), ` ${a.check} [${a.level}] ${a.message}`))) : null));
  }
  if (s.linters.length) {
    out.push(...section('Linters on changed files', s.linters.map((l) => h('div', {},
      h('p', {}, h('strong', {}, l.tool), l.error ? h('span', { class: 'muted small' }, ` not run: ${l.error}`) : ` ${l.total} hit(s), ${l.hits.filter((x) => x.on_added_line).length} on added lines`),
      l.hits.length ? h('ul', {}, l.hits.map((x) => h('li', { class: 'small' }, h('span', { class: 'mono' }, `${x.path}:${x.line}`), x.rule ? ` [${x.rule}]` : '', ` ${x.message}`, x.on_added_line ? h('span', { class: 'badge warn' }, 'added line') : null))) : null))));
  }
  out.push(...section('Test impact', table(['Changed source', 'Tests found'], s.tests.sources.map((t) => [
    h('span', { class: 'mono small' }, t.source),
    t.tests.length ? h('div', {}, t.tests.map((x) => h('div', { class: 'small' }, h('span', { class: 'mono' }, x.path), ` (${x.how})`, x.changed_in_pr ? h('span', { class: 'badge ok' }, 'changed in PR') : h('span', { class: 'badge' }, 'not changed')))) : h('span', { class: 'badge warn' }, 'no test found'),
  ]))));
  return out;
}

// Inline code preview toggle backed by the frozen-commit /api/prs/:id/source endpoint.
function inlineSourceToggle(prId, { path: filePath, start_line: startLine, end_line: endLine, label = 'Preview code', revision = 'reviewed', context }) {
  const holder = h('div', {});
  const btn = h('button', {
    type: 'button',
    class: 'linkbtn mono small',
    onclick: async () => {
      if (holder.childNodes.length) return put(holder);
      try {
        const q = new URLSearchParams({ path: filePath, start: startLine, end: endLine || startLine, revision });
        if (context) q.set('context',context);
        const s = await api('GET', `/api/prs/${encodeURIComponent(prId)}/source?${q}`);
        put(holder, h('pre', { class: 'code' }, s.lines.map((line, i) => {
          const n = s.from + i;
          return h('span', { class: `src-line${n >= s.highlight[0] && n <= s.highlight[1] ? ' hl' : ''}` }, h('span', { class: 'ln' }, n), line);
        })));
      } catch (err) {
        put(holder, h('div', { class: 'notice bad small' }, err.message));
      }
    },
  }, label);
  return { btn, holder };
}

// The review brief (src/lib/brief.js): action-first layout leading with Verdict
// & Blocking Findings (with corroboration badges and inline source preview),
// then Decisions & Gaps, then What this PR does & Before/After spec situations,
// then Affected callers & Reading order. Every line shows its source id.
function briefRequirements(b, items, onReadItem) {
  const { rows, passed, base_recorded } = b.behaviour;
  const total = rows.length + passed.length;
  if (!total) return h('p', {class:'muted'},
    'No review items were recorded. See Coverage for the checks that ran.');
  const needsAttention = r => r.cautions?.length || !['pass', 'not_applicable'].includes(r.result);
  const open = rows.filter(needsAttention);
  const ordered = [...open, ...rows.filter(r => !needsAttention(r))];
  const saved = new Map((items || []).map(item => [item.id, item]));
  const card = r => {
    const warnings = r.cautions || [];
    const situation = r.situation && r.situation !== r.expected ? r.situation : '';
    const answers = saved.get(r.source)?.verdicts || [];
    const mixed = warnings.includes('Mixed answers');
    const concern = answers.find(v => v.verdict === 'fail') || answers.find(v => v.verdict === 'cannot_determine');
    return h('article', {class:'review-check', dataset:{briefItem:r.source}},
      h('div', {class:'check-status'},
        warnings.map(w => h('strong', {class:'warn'}, w)),
        h('span', {class:r.result === 'fail' ? 'bad' : ''}, mixed ? 'Overall · ' : '', ITEM_RESULT[r.result] || 'Unknown'),
        h('span', {class:'muted'}, r.source)),
      h('div', {class:'check-copy'},
        h('strong', {}, r.expected || situation || 'No saved wording'),
        r.expected && situation ? h('div', {class:'muted'}, situation) : null,
        r.before ? h('p', {class:'small'}, 'Before · ', r.before.status, ' · ', r.before.text) : null,
        mixed || r.result === 'fail' || r.result === 'cannot_determine'
          ? concern && h('div', {class:'check-note'},
            h('strong', {}, concern.role, ' · ', ITEM_RESULT[concern.verdict]), ' ', concern.note) : null,
        onReadItem ? h('button', {type:'button', class:'linkbtn', 'aria-label':'Source and answers for ' + r.source,
          onclick:() => onReadItem(r.source)}, 'Source and answers') : h('p', {}, r.head || 'No recorded answer')));
  };
  const rest = ordered.slice(5);
  const attention = n => n === 1 ? '1 needs a closer look' : n + ' need a closer look';
  return h('section', {class:'brief-requirements'},
    h('h2', {}, 'Expected behavior'),
    h('p', {class:'muted'}, total, total === 1 ? ' expectation' : ' expectations',
      open.length ? ' · ' + attention(open.length) : null,
      b.intent.confirmed === false ? ' · Unconfirmed at review time' : null,
      base_recorded ? null : ' · No before-change behavior recorded'),
    ordered.slice(0, 5).map(card),
    rest.length ? h('details', {}, h('summary', {}, 'Show ', rest.length, ' more',
      open.length > 5 ? ' · ' + attention(open.length - 5) : ''), rest.map(card)) : null,
    passed.length ? h('details', {}, h('summary', {}, passed.length,
      passed.length === 1 ? ' other matched expectation' : ' other matched expectations'),
      h('p', {class:'muted'}, passed.join(', ')),
      onReadItem ? h('button', {type:'button', class:'linkbtn', onclick:() => onReadItem(null)}, 'Read all expectations') : null) : null);
}

function briefView(b, d = null, onJumpFinding = null, onJumpFlows = null, onReadItem = null) {
  if (!b) return [h('p', { class: 'muted' }, 'No brief: the run has no validation yet.')];
  if (b.error) return [h('div', { class: 'notice' }, `The brief could not be built: ${b.error}`)];
  const src = (s) => h('span', { class: 'mono small muted' }, `${s} `);
  const list = (rows) => h('ul', {}, rows.map((r) => h('li', {}, ...r)));
  const v = b.verdict;
  const blockingNodes = v.blocking.length
    ? h('div', { class: 'brief-blocking' }, v.blocking.map((f) => {
      const preview = d && d.id && f.path && f.start_line
        ? inlineSourceToggle(d.id, { path: f.path, start_line: f.start_line, end_line: f.end_line || f.start_line, label: f.where || `${f.path}:${f.start_line}` })
        : null;
      return h('div', { class: 'brief-blocking-item' },
        h('div', { class: 'row' },
          h('span', { class: `badge ${f.severity}` }, f.severity),
          f.corroborated || (f.votes && f.votes >= 2) ? h('span', { class: 'badge ok' }, `corroborated · ${f.votes || 1} votes`) : null,
          f.trust_tier ? trustTierBadge(f.trust_tier) : null,
          h('strong', {}, f.text),
          h('span', { class: 'spacer' }),
          h('span', { class: 'mono small muted' }, f.source)),
        h('div', { class: 'row small muted mt8' },
          preview ? preview.btn : f.where ? h('span', { class: 'mono' }, f.where) : null,
          f.against ? h('span', {}, `against ${f.against}`) : null,
          onJumpFinding ? h('button', { type: 'button', class: 'linkbtn small', onclick: () => onJumpFinding(f.source) }, 'Open in Findings →') : null),
        preview ? preview.holder : null);
    }))
    : h('p', { class: 'small muted' }, 'No open P1/P2 blocking finding.');

  const out = [
    h('h2', {}, 'Verdict & blocking findings'),
    // The header counts canonical findings. Brief.others can include merged reports.
    d?.validation
      ? h('p', { class: 'muted small' }, 'The human gate records the review decision.',
        v.others.suggestions ? ' Suggestions in the brief · ' + v.others.suggestions : null)
      : h('p', { class: 'muted small' }, 'Runtime recommendation ', statusBadge(v.recommendation),
        ` · P3 ${v.others.P3} · P4 ${v.others.P4} · suggestions ${v.others.suggestions}.`),
    blockingNodes,
  ];
  const decisions = d?.gate?.valid ? b.decisions.filter(item => item.source !== 'REVIEW') : b.decisions;
  if (decisions.length || v.undecided.length || v.unchecked.length) {
    out.push(h('h2', {}, 'Needs your decision & gaps'), list([
      ...decisions.map((dec) => [src(dec.source), dec.text]),
      ...(v.undecided.length ? [[src(v.undecided.join(', ')), 'Check these unresolved expectations below.']] : []),
      ...v.unchecked.map((u) => [src(u.source), 'not checked: ', u.text]),
    ]));
  }
  out.push(
    h('h2', {}, 'What this PR does'),
    list([[src('intent'), b.intent.text], ...b.purpose.map((p) => [src(p.source), p.text, p.findings && p.findings.length ? ` (${p.findings.join(', ')})` : ''])]),
  );
  out.push(briefRequirements(b, d?.items, onReadItem));
  if (b.parts.length) out.push(h('h2', {}, 'Parts of the change'), list(b.parts.map((p) => [src(p.source), p.text, ` — ${p.files} file(s) `, p.checked ? null : h('span', { class: 'badge warn' }, 'not checked')])));
  const fg = d && d.flow_graph;
  const fgCount = fg?.flow_count ?? ((fg?.flows?.length || 0) + (fg?.witness_flows?.length || 0));
  if(fg?.coverage?.status==='PARTIAL') out.push(h('div',{class:'notice'},'Partial flow coverage · ',[...new Set(fg.coverage.gaps.map(g=>g.reason))].join(' · ')));
  if (fgCount) {
    out.push(h('h2', {}, 'Touched execution flows'),
      h('p', {}, `${fg.entrypoints || fgCount} entrypoint(s) reached (mode: ${fg.fanout_mode || 'full'}${(d.touched_flow_files || []).length ? `, ${d.touched_flow_files.length} touched flow file(s)` : ''}). `,
        onJumpFlows ? h('button', { type: 'button', class: 'linkbtn', onclick: onJumpFlows }, 'Open Flow Graph →') : null));
  }
  out.push(h('h2', {}, 'Who else is affected'), list([
    ...(Object.keys(b.affected.counts).length ? [[src('impact'), `callers of the changed code: ${Object.entries(b.affected.counts).map(([k, n]) => `${k} ${n}`).join(' · ')}`]] : []),
    ...b.affected.attention.map((c) => [src(c.source), `${c.where} ${c.symbol} — `, h('strong', {}, c.verdict), c.note ? `: ${c.note}` : '']),
    [src('impact'), b.affected.outside],
    ...(b.affected.index_gap ? [[src('impact'), h('strong', {}, 'not searched: '), b.affected.index_gap]] : []),
  ]));
  if (b.reading.length) out.push(h('h2', {}, 'Reading order'), list(b.reading.map((r) => [src(r.group), h('span', { class: 'mono' }, r.path), r.findings.length ? ` · ${r.findings.join(', ')}` : ''])));
  return out;
}

const ITEM_RESULT = {
  pass: 'Matched', fail: 'Mismatch', cannot_determine: 'Unclear',
  not_graded: 'Not graded', not_applicable: 'Not applicable',
};

// Read one criterion at a time. An item can link several examples,
// but the order of their IDs does not establish a sequence of actions.
function plainCriterion(ac) {
  return ac.given === 'the change described by the ticket is in place' && ac.when === 'this criterion applies';
}

function exampleParts(ac) {
  const plain = plainCriterion(ac);
  const steps = [plain ? null : ac.given, plain ? null : ac.when, ac.then]
    .map(value => typeof value === 'string' && value.trim() ? value : '');
  const [given] = steps;
  const quote = ac.evidence?.quote;
  // A saved condition sometimes describes the action itself. Keep the
  // original sentence as a Gherkin bullet instead of writing "Given When".
  const clarify = /^(?:When|Then)\s/i.test(given);
  const api = [...steps, quote].some(s => /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)[ \t]+\//.test(s));
  return {steps, quote, clarify, api};
}

function manualExample(ac, ref, item) {
  const {steps, quote, clarify, api} = exampleParts(ac);
  const [given, when, then] = steps;
  const assumed = item?.label === 'INFERRED';
  const rule = assumed && item.kind === 'rule';
  const criterion = ac.kind === 'inferred' || (assumed && item.kind === 'ac');
  const caution = [];
  if (rule && criterion) caution.push('Inferred rule and criterion');
  else if (rule) caution.push('Inferred rule');
  else if (criterion) caution.push('Inferred criterion');
  if (!quote) caution.push('No source quote');
  if (clarify) caution.push('Check setup');
  const label = [ref, ac.id].filter(Boolean).join(' · ');
  // Keep an exact, single step per line. Never flatten quoted data into
  // a different example or let an extra line create another scenario.
  const single = value => value && value.trim() === value && !/[\x00-\x1f\x7f\u0085\u2028\u2029]/.test(value);
  const draft = steps.every(single) && /^[\w.-]+$/.test(ac.id) && (!ref || single(ref));
  return h('div', {class:'manual-example', dataset:{criterion:ac.id}},
    h('strong', {}, ac.id),
    caution.length ? h('span', {class:'spec-caution'}, ' · ', caution.join(' · ')) : null,
    h('dl', {class:'check-context'},
      h('dt', {}, clarify ? 'Context' : 'Prepare'), h('dd', {}, given || 'What must be true before you start?'),
      h('dt', {}, 'Action'), h('dd', {}, when || 'What action triggers the change?'),
      h('dt', {}, 'Expect'), h('dd', {}, then || 'What should you see or receive?')),
    clarify ? h('p', {class:'spec-caution'}, 'What must be true before this action?') : null,
    api ? h('p', {}, h('strong', {}, 'Client check · '),
      'Check the response status, fields and values. What should the client show or do next? What if the request fails or times out?') : null,
    quote && !steps.includes(quote) ? h('details', {class:'manual-source'},
      h('summary', {'aria-label':'Source wording for ' + label}, 'Source wording'),
      h('blockquote', {}, quote)) : null,
    draft ? h('details', {}, h('summary', {'aria-label':'Gherkin draft for ' + label}, 'Gherkin draft'),
      h('pre', {tabindex:0}, [
        '# Draft for discussion only' + (caution.length ? ' · ' + caution.join(' · ') : ''),
        'Feature: ' + label,
        '  Scenario: ' + then,
        (clarify ? '    * ' : '    Given ') + given,
        '    When ' + when,
        '    Then ' + then,
      ].join('\n'))) : null);
}

function manualCheck(links, item = null, context = null) {
  if (!links.length) return null;
  const ref = item ? [context, item.id].filter(Boolean).join(' · ') : '';
  const body = h('div', {});
  const panel = h('details', {class:'manual-check', ontoggle:() => {
    if (!panel.open || body.children.length) return;
    add(body, h('p', {class:'small muted'}, links.length > 1
      ? 'Try each example separately. No test runs here.' : 'Use test data. No test runs here.'),
      links.map(ac => manualExample(ac, ref, item)));
  }}, h('summary', {'aria-label':'Check by hand for ' + (item?.id || links[0].id)},
    'Check by hand', links.length > 1 ? ' · ' + links.length + ' examples' : ''), body);
  return panel;
}

// Present the existing words. Never infer a condition from a current
// ticket, or treat a matched assumption as an approved requirement.
function itemRule(row) {
  // The rule format is produced by spec.js. Keep all keys and values
  // together, and fall back to the original if the format is unfamiliar.
  const suffix = ' → ' + row.expected;
  return row.kind === 'rule' && row.text?.endsWith(suffix) &&
    /^\w+ \((.+)\): when (.+)$/.exec(row.text.slice(0, -suffix.length));
}

function itemBehavior(row, sources) {
  const ac = row.kind === 'ac' && sources.length === 1 && sources[0].then === row.expected && sources[0];
  if (ac) return [
    h('h4', {}, ac.then),
    h('dl', {class:'check-context'},
      ac.given ? [h('dt', {}, 'Context'), h('dd', {}, ac.given)] : null,
      ac.when ? [h('dt', {}, 'When'), h('dd', {}, ac.when)] : null),
  ];
  const rule = itemRule(row);
  if (rule) {
    const label = key => key.replace(/_/g, ' ');
    const field = (name, value) => h('div', {}, h('span', {class:'muted'}, label(name) + ' · '), value);
    return [h('h4', {}, rule[1]),
      rule[2].split(/ AND (?=\w+ ∈ \{)/).map(s => {
        const part = /^(\w+) ∈ \{(.+)\}$/.exec(s);
        return part ? field(part[1], part[2]) : h('div', {}, s);
      }),
      row.expected.split(/, (?=\w+=)/).map(s => {
        const part = /^(\w+)=(.+)$/.exec(s);
        return part ? field(part[1], h('strong', {}, part[2])) : h('div', {}, s);
      })];
  }
  return h('h4', {}, row.text || row.expected || 'Original requirement unavailable');
}

// Keep source panels out of the initial DOM and load surrounding lines
// only when the reader actually asks for a particular file and revision.
function checkEvidence(d, item, note) {
  const refs = note.evidence;
  if (refs === undefined) return null;
  if (!refs) return h('p', {class:'small muted'}, 'Could not match citations to this answer.');
  if (!refs.length) return h('p', {class:'small muted'}, 'No citations recorded for this answer.');
  const code = refs.filter(e => e.kind === 'code');
  const other = refs.filter(e => e.kind !== 'code');
  const type = other.every(e => e.kind === 'input') ? 'input' : 'other source';
  const label = [code.length && (code.length === 1 ? '1 code reference' : code.length + ' code references'),
    other.length && (other.length + ' ' + type + (other.length === 1 ? '' : 's'))].filter(Boolean).join(' · ');
  const list = h('ul', {});
  const group = h('details', {class:'check-evidence', dataset:{unit:note.unit_id, role:note.role},
    ontoggle:() => {
      if (!group.open || list.children.length) return;
      add(list, [...code, ...other].map(ev => FindingReader.citation(d, ev, {compact:true})));
    }}, h('summary', {'aria-label':label + ' for ' + item + ' · ' + note.role + ' · ' + note.unit_id}, label), list);
  return group;
}

// Use the saved links in both directions. Matching words (or even
// identical outcomes) cannot identify a criterion across different setups.
function criterionLinks(criteria, items) {
  if (!Array.isArray(criteria) || !criteria.length || (items != null && !Array.isArray(items))) return null;
  const byId = new Map(criteria.map(ac => [ac.id, {ac, links:[]}]));
  if (byId.size !== criteria.length || criteria.some(ac =>
    typeof ac.id !== 'string' || !/^AC[1-9]\d*$/.test(ac.id) || typeof ac.then !== 'string' || !ac.then.trim())) return null;
  const seen = new Set();
  for (const row of items || []) {
    if (typeof row?.id !== 'string' || !row.id.trim() || seen.has(row.id)) return null;
    seen.add(row.id);
    const ids = row.acs ?? [];
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length || (row.kind === 'ac' && ids.length !== 1)) return null;
    for (const id of ids) {
      const entry = byId.get(id);
      if (!entry || (row.kind === 'ac' && row.expected !== entry.ac.then)) return null;
      entry.links.push(row);
    }
  }
  return byId;
}

// The saved examples do not tell us which request follows which,
// or whether a client can take that path.
function testPlan(byId, source, hasItems = false) {
  if (!byId) return null;
  const unlinked = hasItems && [...byId.values()].filter(x => !x.links.length).length;
  const body = h('div', {});
  const fold = h('details', {class:'test-plan', ontoggle:() => {
    if (fold.open && !body.children.length) add(body, planSteps([...byId.values()], source, hasItems));
  }}, h('summary', {}, 'Plan a manual test · ', byId.size, byId.size === 1 ? ' example' : ' examples',
    unlinked ? h('span', {class:'spec-caution'}, ' · ', unlinked, ' without a review item') : null), body);
  return fold;
}

// The reader chooses the order. A step's starting condition is a question
// to check against the last result, never evidence that the two are linked.
function clientTransition(chosen, i) {
  const next = chosen[i+1];
  return next
    ? ['Before step '+(i+2)+' · '+next.label, next.condition || 'Confirm the missing setup before continuing.']
    : ['End of this path', 'Check the final result from the user’s point of view.'];
}

const CLIENT_FLOW_HINT = 'Check each reply or cached value against what the client shows or does. ' +
  'Continue only if the next setup holds. If there is no reply, stop here and check recovery separately.';

function testSheet(chosen, source, flow) {
  // Indent continuation lines so a quote cannot introduce a numbered
  // step or an observed result in the plain-text copy.
  const field = value => String(value).replace(/\r\n?|[\n\u0085\u2028\u2029]/g, '\n    ');
  const lines = ['Manual test draft · No test has run',
    'Confirm each example with its owner. Check the order and test alternative outcomes separately.',
    'Environment and version · ____', 'Test data · ____'];
  if (flow) lines.push('', 'Client flow · Your chosen order', CLIENT_FLOW_HINT);
  const sources = ['Sources', field(source)];
  for (const [i, step] of chosen.entries()) {
    lines.push('', (i+1)+'. '+field(step.label), '  '+step.setup+' · '+field(step.given),
      '  Action · '+field(step.when), '  Expect · '+field(step.then));
    if (flow) lines.push('  HTTP status and fields, or cached data · ____', '  Client display or action · ____');
    lines.push('  Observed · ____', '  Evidence · ____');
    if (flow) {
      const [title, check] = clientTransition(chosen, i);
      lines.push('  '+field(title), '    '+field(check));
      if (i+1 < chosen.length) lines.push('  Value or evidence to continue · ____');
    }
    if (step.quote) sources.push('Step '+(i+1)+' · '+field(step.origin)+' · '+field(step.quote));
  }
  if (chosen.some(x => x.api)) lines.push('',
    'For API calls, record the response status, fields and values. Check what the client shows or sends next.',
    'Which value carries over? What should the client do if the request fails or times out?');
  lines.push('', 'Restore test data · ____', 'Open questions · ____', '', ...sources);
  return lines.join('\n');
}

function planSteps(entries, source, hasItems) {
  const chosen = [], rows = [];
  const count = h('div', {class:'small muted',role:'status'});
  const total = h('div', {role:'status',class:'small'});
  const order = h('ol', {class:'test-order'});
  const draft = h('div', {});
  let flow = false;
  const toggle = button('Client flow', 'Client flow', () => { flow = !flow; refresh(); });
  const hint = h('p', {class:'small muted'}, CLIENT_FLOW_HINT);
  const filter = h('input', {type:'search','aria-label':'Find a test example',placeholder:'Find a test example',oninput:() => {
    const q = filter.value.trim().toLowerCase();
    let visible = 0;
    for (const row of rows) {
      row.hidden = !row.children[0].textContent.toLowerCase().includes(q);
      if (!row.hidden) visible++;
    }
    put(count, !q ? '' : visible ? visible + ' of ' + rows.length + ' shown' : 'No matches. Clear the search to see all examples.');
  }});
  function button(name, label, click) {
    return h('button', {type:'button',class:'btn','aria-label':name,onclick:click}, label);
  }
  function refresh() {
    if (!chosen.length) flow = false;
    toggle.disabled = !chosen.length;
    toggle.setAttribute('aria-pressed', String(flow));
    put(toggle, flow ? 'Client flow · On' : 'Client flow · Off');
    hint.hidden = !flow;
    put(total, chosen.length ? chosen.length + (chosen.length === 1 ? ' step' : ' steps') :
      'Add an example to see the steps. You can use the same example twice.');
    const actions = [];
    put(order, chosen.map((step, i) => {
      const n = i + 1;
      const change = j => {
        chosen.splice(i, 1);
        if (j !== null) chosen.splice(j, 0, step);
        const updated = refresh();
        const next = updated[j ?? Math.min(i, chosen.length - 1)];
        const target = j === null ? next?.remove : (j < i ? next.up : next.down) || next.row;
        (target || filter).focus();
      };
      const up = i ? button('Move step '+n+' up', 'Up', () => change(i-1)) : null;
      const down = i+1 < chosen.length ? button('Move step '+n+' down', 'Down', () => change(i+1)) : null;
      const remove = button('Remove step '+n, 'Remove', () => change(null));
      const [title, check] = flow ? clientTransition(chosen, i) : [];
      const row = h('li', {tabindex:-1}, !flow && h('strong', {}, step.then),
        h('div', {class:'small muted'}, step.label),
        h('dl', {class:'check-context'}, h('dt', {}, step.setup), h('dd', {}, step.given),
          h('dt', {}, 'Action'), h('dd', {}, step.when),
          flow && [h('dt', {}, 'Expect'), h('dd', {}, h('strong', {}, step.then))]),
        flow && h('div', {class:'test-transition'},
          h('div', {class:'small muted'}, title), h('div', {}, check)),
        h('div', {class:'row'}, up, down, remove));
      actions.push({row, up, down, remove});
      return row;
    }));
    if (!chosen.length) {
      put(draft);
      return actions;
    }
    const sheet = h('pre', {class:'test-sheet',tabindex:0}, testSheet(chosen, source, flow));
    put(draft, h('details', {class:'fold',open:draft.children[0]?.open}, h('summary', {}, 'Test sheet for QA'),
      h('p', {class:'small muted'}, 'Check for private information before sharing.'),
      button('Select test sheet text', 'Select test sheet text', () => {
        sheet.focus();
        window.getSelection().selectAllChildren(sheet);
      }), sheet));
    return actions;
  }
  for (const {ac, links} of entries) {
    const {steps:[given, when, then], clarify, quote, api} = exampleParts(ac);
    const notes = [ac.id];
    if (ac.kind === 'inferred' || links.some(r => r.kind === 'ac' && r.label === 'INFERRED')) notes.push('Inferred criterion');
    if (hasItems && !links.length) notes.push('No linked review item');
    for (const link of links) {
      const reason = link.kind === 'gap' ? 'Missing rule' : link.kind === 'contradiction' ? 'Conflicting rules'
        : link.kind === 'rule' && link.label === 'INFERRED' ? 'Inferred rule' : '';
      notes.push(reason ? link.id+' ('+reason+')' : link.id);
    }
    if (!quote) notes.push('No source quote');
    if (clarify) notes.push('Check setup');
    const step = {label:notes.join(' · '), api, quote, then, origin:ac.evidence?.source || 'Source',
      condition:!clarify && given,
      setup:clarify ? 'Context' : 'Prepare', given:given || 'What must be true before you start?',
      when:when || 'What action triggers the change?'};
    const addStep = button('Add '+ac.id, 'Add', () => { chosen.push(step); refresh(); });
    rows.push(h('div', {class:'test-choice', dataset:{criterion:ac.id}},
      h('div', {}, h('div', {}, then), h('div', {class:'small muted'}, [given, when].filter(Boolean).join(' · ')),
        h('div', {class:'small muted'}, step.label)), addStep));
  }
  refresh();
  return h('div', {}, h('p', {}, 'Choose one path in the order you want to try it. Confirm that each step leads to the next.'),
    h('p', {class:'small muted'}, 'This is a draft. Leaving this view clears your steps. No test runs here.'),
    h('div', {class:'test-builder'},
      h('div', {}, filter, count, h('div', {class:'test-options'}, rows)),
      h('div', {}, h('div', {class:'row'}, total, toggle), hint, order, draft)));
}

function requirementDetail({ac, links}) {
  const {steps:[given, when, then], quote, clarify} = exampleParts(ac);
  const inferred = ac.kind === 'inferred' || links.some(r => r.kind === 'ac' && r.label === 'INFERRED');
  return [
    h('strong', {}, ac.id),
    inferred ? h('span', {class:'spec-caution'}, ' · Inferred criterion') : null,
    !quote ? h('span', {class:'muted'}, ' · No source quote') : null,
    h('dl', {class:'check-context'},
      given ? [h('dt', {}, clarify ? 'Context' : 'Given'), h('dd', {}, given)] : null,
      when ? [h('dt', {}, 'Action'), h('dd', {}, when)] : null,
      h('dt', {}, 'Expect'), h('dd', {}, then)),
    quote ? h('details', {}, h('summary', {}, 'Source wording · ', ac.evidence.source || ac.id),
      h('blockquote', {}, quote)) : null,
  ];
}

function reviewItemList(issues, other, byId) {
  const rows = [...issues, ...other];
  const mixedNotice = h('p', {class:'muted'});
  function group(part) {
    if (!part.length) return null;
    const heading = h('h3', {});
    const node = h('section', {}, heading, part === issues ? mixedNotice : null, part.map(row => row.entry));
    return {node, update() {
      const n = part.filter(r => !r.entry.hidden).length;
      node.hidden = !n;
      const title = part === issues ? 'Needs a closer look' :
        issues.some(r => !r.entry.hidden) ? 'Other expectations' : 'Expected behavior';
      heading.textContent = title + (issues.length ? ' · ' + n : '');
    }};
  }
  const groups = [group(issues), group(other)].filter(Boolean);
  const detail = h('div', {class:'requirement-detail'});
  const found = h('div', {role:'status', class:'check-totals'});
  // Expanding an answer should never change a later search.
  const search = rows.length > 8 ? h('input', {type:'search', 'aria-label':'Filter review items',
    placeholder:'Find a requirement or note', oninput:filter}) : null;
  if (search) for (const row of rows) row.text = row.entry.textContent.toLowerCase();
  const picker = byId && h('select', {'aria-label':'Read by requirement', onchange:() => {
    const selected = byId.get(picker.value);
    put(detail, selected ? requirementDetail(selected) : null);
    if (search) {
      search.value = '';
      search.disabled = selected?.links.length === 0;
    }
    filter();
  }}, h('option', {value:''}, 'All review items'),
  [...byId.values()].map(({ac,links}) => h('option', {value:ac.id},
    ac.id, links.length ? ' · ' : ' · No linked item · ', ac.then)));
  function filter() {
    const term = search?.value.trim().toLowerCase();
    const selected = picker && byId.get(picker.value);
    const included = selected && new Set(selected.links);
    const counts = new Map();
    let shown = 0, disagreements = 0;
    for (const {entry, item, status, text, mixed} of rows) {
      entry.hidden = !!((included && !included.has(item)) || (term && !text.includes(term)));
      if (entry.hidden) continue;
      shown++;
      if (mixed) disagreements++;
      counts.set(status, (counts.get(status) || 0) + 1);
    }
    // A direct item already shows the full example and links its quote.
    // Keep the separate context when it carries an extra warning.
    const single = selected?.links.length === 1 && selected.links[0];
    detail.hidden = Boolean(shown && single?.kind === 'ac' && selected.ac.evidence?.quote &&
      (selected.ac.kind !== 'inferred' || single.label === 'INFERRED'));
    for (const g of groups) g.update();
    mixedNotice.hidden = !disagreements;
    mixedNotice.textContent = disagreements ? disagreements + (disagreements === 1 ? ' item has' : ' items have') +
      ' mixed answers. Totals use one result per item.' : '';
    const totals = [...counts].map(([label, n]) => n + ' ' + label.toLowerCase()).join(' · ');
    found.textContent = !shown ? selected?.links.length === 0
      ? 'No review item links to this requirement. Check it separately.'
      : 'No matches. Clear the search to see all items in this selection.'
      : (selected || term ? shown + ' of ' + rows.length + ' shown · ' : '') + totals;
  }
  filter();
  return [
    picker || search ? h('div', {class:'row check-counts'},
      picker ? h('label', {}, 'Read by requirement', picker) : null, search) : null,
    detail, found, groups.map(g => g.node),
  ];
}

// A pasted report is an observation from the reader, never a review verdict.
// Require a revision and context on every row so mixed exports stay visible.
function compareTestRows(raw, criteria, head, context, xml = false) {
  if (!raw || raw.length > 200000) return 'Paste a report of up to 200,000 characters.';
  const lines = raw.replace(/\r?\n$/, '').split(/\r?\n/);
  if (lines.length > 1000) return 'Compare at most 1,000 rows at a time.';
  const seen = new Set(), matches = new Map(), excluded = [];
  for (const [i, line] of lines.entries()) {
    const fields = line.split('\t');
    const [ac, test, result, sha, review] = fields;
    const row = 'Row ' + (i + 1);
    if (fields.length !== 5 || !/^AC[1-9]\d*$/.test(ac) || !/^[\w][\w.:-]{0,127}$/.test(test) ||
        (!['passed', 'failed', 'blocked', 'skipped'].includes(result) && !(xml && result === 'error')) ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) || !/^[0-9a-f]{16}$/.test(review)) {
      return row + ' · Check the five tab-separated values and use full IDs.';
    }
    const key = [ac, test, sha, review].join('\t');
    if (seen.has(key)) return row + ' · Duplicate test for this criterion and revision. Resolve the duplicate first.';
    seen.add(key);
    const reasons = [sha !== head && 'Different commit', review !== context && 'Different review'].filter(Boolean);
    if (reasons.length) {
      excluded.push(row + ' · ' + test + ' · ' + reasons.join(' · '));
      continue;
    }
    if (!criteria.has(ac)) return row + ' · Unknown criterion. Check the report against this review.';
    if (!matches.has(ac)) matches.set(ac, []);
    matches.get(ac).push({ test, result });
  }
  return { matches, excluded };
}

// Read one flat Surefire suite. Only explicit property mappings can associate
// a test with a criterion. Never render XML nodes, properties or failure logs.
function surefireRows(suite) {
  const check = ok => { if (!ok) throw Error('Unsupported or inconsistent Surefire report.'); };
  const children = node => Array.from(node.children);
  const attr = (node, name) => node.getAttribute(name);
  check(suite?.tagName === 'testsuite' && !suite.namespaceURI);
  const cases = [], props = new Map();
  let hasProps = false;
  for (const node of children(suite)) {
    check(!node.namespaceURI);
    if (node.tagName === 'testcase') cases.push(node);
    else if (node.tagName === 'properties') {
      check(!hasProps);
      hasProps = true;
      for (const p of children(node)) {
        const key = attr(p, 'name');
        check(p.tagName === 'property' && !p.namespaceURI && !p.children.length && key);
        if (!key.startsWith('arw.')) continue;
        check(!props.has(key));
        props.set(key, attr(p, 'value'));
      }
    } else check(['system-out', 'system-err'].includes(node.tagName) && !node.children.length);
  }
  const head = props.get('arw.head'), context = props.get('arw.review');
  check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) && /^[a-f0-9]{16}$/.test(context));
  check(cases.length && cases.length <= 1000 && attr(suite, 'tests') === String(cases.length));
  const rows = [], unlinked = [], seen = new Set();
  const counts = { failure: 0, error: 0, skipped: 0 };
  for (const c of cases) {
    const cls = attr(c, 'classname'), name = attr(c, 'name');
    check(Array.from(c.attributes || []).every(a => ['name', 'classname', 'time', 'group'].includes(a.name)));
    check(Array.from(c.childNodes || []).every(n => n.nodeType === 1 || (n.nodeType === 3 && !n.textContent.trim())));
    check(cls && name && /^[\w]+(?:\.[\w]+)*$/.test(cls) && /^\w+$/.test(name) && attr(c, 'status') === null);
    const id = cls + '.' + name;
    check(id.length <= 128 && !seen.has(id));
    seen.add(id);
    let result = 'passed';
    for (const child of children(c)) {
      const kind = child.tagName;
      check(!child.namespaceURI && !child.children.length);
      if (kind === 'system-out' || kind === 'system-err') continue;
      check(result === 'passed' && Object.hasOwn(counts, kind));
      counts[kind]++;
      result = kind === 'failure' ? 'failed' : kind;
    }
    const key = 'arw.ac.' + id;
    if (!props.has(key)) unlinked.push({ test: id, result });
    else {
      const ac = props.get(key);
      check(/^AC[1-9]\d*$/.test(ac));
      rows.push([ac, id, result, head, context].join('\t'));
    }
  }
  for (const [kind, value] of Object.entries(counts)) {
    check(attr(suite, kind === 'skipped' ? kind : kind + 's') === String(value));
  }
  return { rows: rows.join('\n'), unlinked, head, context, module: props.get('arw.module'), plan: props.get('arw.plan.sha256'), ids: seen };
}

// A method can occur in several Maven modules, but a repeated method in
// one module (even unlinked) could be a rerun. Never pick a winner.
function combineSurefire(reports, criteria, head, context) {
  const matches = new Map(), unlinked = [], seen = new Set();
  for (const [i, report] of reports.entries()) {
    const at = 'File ' + (i + 1) + ' · ';
    if (report.head !== head || report.context !== context) return at + 'Different commit or review. Check the report target.';
    const name = report.module;
    if ((reports.length > 1 || name !== undefined) &&
        (typeof name !== 'string' || !/^[A-Za-z0-9_][\w.:-]{0,127}$/.test(name))) {
      return at + 'Set arw.module to a distinct Maven module ID for each module.';
    }
    const prefix = name ? name + ' · ' : '';
    for (const test of report.ids) {
      if (seen.has(prefix + test)) return at + 'Repeated test in the same module. Check for reruns or duplicate reports.';
      seen.add(prefix + test);
    }
    if (seen.size > 10000) return 'Compare at most 10,000 tests at a time.';
    for (const row of report.unlinked) unlinked.push({ test: prefix + row.test, result: row.result });
    if (!report.rows) continue;
    const data = compareTestRows(report.rows, criteria, head, context, true);
    if (typeof data === 'string') return at + data;
    for (const [ac, rows] of data.matches) {
      if (!matches.has(ac)) matches.set(ac, []);
      for (const row of rows) matches.get(ac).push({ test: prefix + row.test, result: row.result });
    }
  }
  return { matches, unlinked, excluded: [] };
}

function failedTestRows({ matches, unlinked = [] }) {
  const failed = row => row.result === 'failed' || row.result === 'error';
  const out = { matches: new Map(), unlinked: unlinked.filter(failed) };
  let count = out.unlinked.length;
  for (const [id, rows] of matches) {
    const failures = rows.filter(failed);
    if (failures.length) out.matches.set(id, failures);
    count += failures.length;
  }
  return { ...out, count };
}

// The five-field check-stage plan has one scenario per module and method.
// Presence and outcome are separate. Never infer a link from a method name.
function compareTestPlan(raw, criteria, reports) {
  const invalid = 'Check plan.json for unique links with ac, component, test, decision and scenario IDs.';
  let plan;
  try { plan = JSON.parse(raw); } catch { return invalid; }
  const links = plan?.links;
  if (!Array.isArray(links) || !links.length || links.length > 10000 || Object.keys(plan).length !== 1 ||
      // The only allowed strings are IDs and known keys. Count key delimiters
      // before accepting the parsed shape so duplicate JSON keys cannot disappear.
      raw.match(/"\s*:/g)?.length !== 1 + 5 * links.length) return invalid;
  const pending = new Map(), extra = [], reported = [];
  const id = value => typeof value === 'string' && /^[\w][\w.:-]{0,127}$/.test(value);
  for (const [i, link] of links.entries()) {
    if (!link || Object.keys(link).length !== 5 || !id(link.decision) || !id(link.scenario) ||
        !id(link.component) || !id(link.test) || !/^\w+(?:\.\w+)+$/.test(link.test) ||
        !criteria.has(link.ac)) return 'Link ' + (i + 1) + ' · ' + invalid;
    const key = link.component + ' · ' + link.test;
    if (pending.has(key)) return 'Plan repeats a method in the same module. Use one scenario per method.';
    pending.set(key, link);
  }
  for (const report of reports) {
    if (!report.module) return 'Set arw.module on every report when comparing a plan.';
    if (!report.rows) continue;
    for (const row of report.rows.split('\n')) {
      const [ac, test, result] = row.split('\t');
      const key = report.module + ' · ' + test;
      if (pending.get(key)?.ac === ac) {
        reported.push({ ...pending.get(key), result });
        pending.delete(key);
      } else extra.push(ac + ' · ' + key);
    }
  }
  return { required: links.length, missing: [...pending.values()], extra, reported };
}

function testPlanSummary({ required, missing, extra, reported }) {
  const item = row => h('li', {}, row.ac, ' · ', row.decision, ' · ', row.scenario,
    ' · ', row.component, ' · ', row.test, row.result ? h('strong', {}, ' · ', row.result) : null);
  return h('div', {},
    h('h4', {}, reported.length, ' of ', required, ' planned tests reported'),
    h('p', { class: 'muted' }, 'Counts include failed and skipped tests. Unlinked tests do not satisfy the plan.'),
    missing.length ? h('details', { open: true }, h('summary', {}, missing.length, ' missing from reports'),
      h('ul', {}, missing.map(item))) : null,
    reported.length ? h('details', {}, h('summary', {}, 'Reported scenarios'),
      h('ul', {}, reported.map(item))) : null,
    extra.length ? h('details', { open: true }, h('summary', {}, extra.length, ' mappings outside the plan'),
      h('ul', {}, extra.map(line => h('li', {}, line)))) : null);
}

async function fileDigest(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    n => n.toString(16).padStart(2, '0')).join('');
}

function surefirePicker(display, reset) {
  const slots = h('div', {});
  const inputs = new Set();
  const plan = h('input', { type: 'file', accept: '.json', 'aria-label': 'Expected test plan', onchange: changed });
  const digest = h('textarea', { rows: 2, autocomplete: 'off', spellcheck: 'false',
    'aria-label': 'Expected SHA-256', placeholder: 'One SHA-256 per file, in any order' });
  const status = h('div', { role: 'status', class: 'small' });
  let generation = 0;
  function clear() {
    generation++;
    put(status);
  }
  function changed() {
    clear();
    reset();
  }
  function addPicker() {
    const file = h('input', { type: 'file', accept: '.xml', multiple: true,
      'aria-label': 'Surefire XML report', onchange: changed });
    const remove = () => {
      changed();
      inputs.delete(file);
      row.remove();
      if (!inputs.size) addPicker();
    };
    const row = h('div', { class: 'row' }, file,
      h('button', { type: 'button', class: 'btn', onclick: remove }, 'Remove selection'));
    inputs.add(file);
    add(slots, row);
    return file;
  }
  addPicker();
  digest.addEventListener('input', changed);
  async function load() {
    changed();
    const current = generation, files = Array.from(inputs).flatMap(input => Array.from(input.files));
    const hashes = digest.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const expected = new Set(hashes);
    const say = text => put(status, h('p', {}, text));
    if (!files.length || files.length > 100 || files.some(f => !f.size || f.size > 2097152) ||
        files.reduce((sum, f) => sum + f.size, 0) > 32 * 1024 * 1024) {
      return say('Choose up to 100 nonempty XML files, 2 MiB each and 32 MiB total.');
    }
    if (hashes.some(x => !/^[a-f0-9]{64}$/.test(x)) || hashes.length !== expected.size) {
      return say('Provide one unique 64-character SHA-256 per report.');
    }
    if (hashes.length && hashes.length !== files.length) {
      return say('Selected ' + files.length + ' files for ' + hashes.length + ' digests. Check for missing or extra files.');
    }
    const expectedPlan = plan.files[0];
    const reports = [], details = [];
    let total = 0, at = '';
    try {
      let raw, planHash;
      if (expectedPlan) {
        at = 'Plan · ';
        if (!expectedPlan.size || expectedPlan.size > 16 * 1024 * 1024) return say('Choose a nonempty plan up to 16 MiB.');
        say('Reading plan locally…');
        const bytes = await expectedPlan.arrayBuffer();
        if (current !== generation) return;
        planHash = await fileDigest(bytes);
        if (current !== generation) return;
        raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      }
      for (const [i, file] of files.entries()) {
        at = 'File ' + (i + 1) + ' of ' + files.length + ' · ';
        say(at + 'Reading locally…');
        const bytes = await file.arrayBuffer();
        if (current !== generation) return;
        const hash = await fileDigest(bytes);
        if (current !== generation) return;
        if (hashes.length && !expected.delete(hash)) return say(at + 'File differs from the supplied digest list or repeats a file.');
        const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (/<!DOCTYPE|<!ENTITY|<\?(?!xml\s)/i.test(xml)) return say(at + 'Use XML without DTDs, entities or processing instructions.');
        const doc = new DOMParser().parseFromString(xml, 'application/xml');
        if (doc.querySelector('parsererror')) return say(at + 'Check the XML syntax.');
        const report = surefireRows(doc.documentElement);
        if (expectedPlan && report.plan !== planHash) return say(at + 'Missing or different arw.plan.sha256. Check the original plan used by CI.');
        total += report.ids.size;
        if (total > 10000) return say('Compare at most 10,000 tests at a time.');
        reports.push(report);
        details.push(at + 'SHA-256 ' + hash);
      }
      display(reports, raw);
      const note = hashes.length ? 'Matches supplied digest list' : 'No independent digest supplied. File completeness unknown.';
      put(status, h('p', {}, note), planHash ? h('p', {}, 'Plan SHA-256 · ', planHash) : null, files.length === 1 ? details[0] :
        h('details', {}, h('summary', {}, 'File digests (' + files.length + ')'), details.map(line => h('div', {}, line))));
    } catch {
      if (current === generation && at === 'Plan · ') return say('Cannot read plan.json. Check UTF-8 and file access.');
      if (current === generation) say(at + 'Cannot read this report. Check UTF-8, Surefire counts, unique tests and ARW properties.');
    }
  }
  const panel = h('details', { class: 'qa-file' },
    h('summary', {}, 'Compare Maven Surefire XML reports'),
    h('p', {}, 'Select one or more reports. For multiple files, set arw.module in each suite alongside arw.head, arw.review and the arw.ac mappings.'),
    slots, h('button', { type: 'button', class: 'btn', onclick: () => addPicker().focus() }, 'Add another folder'),
    h('details', {}, h('summary', {}, 'Check planned tests (optional)'),
      h('p', {}, 'Choose the independent check-stage plan.json. Each suite needs arw.module and arw.plan.sha256. Matching bytes do not prove who ran the tests.'),
      h('div', { class: 'row' }, plan, h('button', { type: 'button', class: 'btn', onclick: () => {
        plan.value = '';
        changed();
        plan.focus();
      } }, 'Remove plan'))),
    h('label', {}, 'CI file digests (optional)', digest),
    h('p', { class: 'small' }, 'Read locally. A matching digest checks file bytes only. Verify the producer separately.'),
    h('button', { type: 'button', class: 'btn', onclick: load }, 'Compare XML'), status);
  return { panel, clear: () => {
    clear();
    digest.value = '';
    plan.value = '';
    inputs.clear();
    put(slots);
    addPicker();
  } };
}

function itemFindings(d, item) {
  if (!item.findingIds?.length) return null;
  const ids = new Set(item.findingIds);
  return d.findings.filter(meta => ids.has(meta.id) && meta.detail).map(meta => {
    const f = meta.detail;
    const body = h('div', {});
    const fold = h('details', { class: 'item-finding', ontoggle: () => {
      if (!fold.open || body.children.length) return;
      add(body,
        h('p', { class: 'small muted' }, 'Linked to ', item.id, ' by ', meta.id,
          '. This link does not establish the cause of a test failure.'),
        FindingReader.scenario(f),
        f.evidence?.length ? h('ul', {}, f.evidence.map(ev => FindingReader.citation(d, ev, { compact: true }))) : null);
    } }, h('summary', {}, meta.severity, ' · ', meta.title, ' · ', STATE_TEXT[meta.state] || meta.state,
      meta.cluster_id ? ' · Cluster ' + meta.cluster_id : '',
      meta.duplicate_of ? ' · Duplicate of ' + meta.duplicate_of : '',
      meta.pre_existing ? ' · Pre-existing' : '', meta.rejected ? ' · Previously rejected' : '',
      ' · ', meta.id), body);
    return fold;
  });
}

// A shared criterion is a reason to compare the two observations. It does
// not establish that a particular test exercised the path in a review note.
function testReview(d, { ac, links }, results) {
  if (!links.length) return h('p', { class: 'muted' }, 'No linked review item.');
  const direct = links.filter(item => item.kind === 'ac');
  const compare = direct.length === 1 && direct[0].result === 'pass' && !mixedAnswers(direct[0]) &&
    results.some(row => row.result === 'failed');
  const body = h('div', {});
  const fold = h('details', { class: 'qa-review', ontoggle: () => {
    if (!fold.open || body.children.length) return;
    add(body,
      h('p', { class: 'small' }, 'Compare the test setup with the path reviewed. A shared criterion alone does not establish the cause.'),
      links.map(item => {
        const notes = item.verdicts || [];
        return h('div', { class: 'check-copy' },
          h('strong', {}, item.id, item.kind === 'ac' ? ' · Criterion' : item.kind === 'rule' ? ' · Related rule' : ' · Related item',
            ' · ', ITEM_RESULT[item.result] || 'Unknown', mixedAnswers(item) ? ' · Mixed answers' : '',
            item.label === 'INFERRED' ? ' · Inferred' : ''),
          item.kind !== 'ac' && item.text ? h('p', {}, item.text) : null,
          itemFindings(d, item),
          notes.length ? notes.map(note => h('div', {},
            h('p', {}, h('strong', {}, note.role, ' · ', note.unit_id, ' · ', ITEM_RESULT[note.verdict] || note.verdict),
              h('span', { class: 'check-original' }, note.note)),
            note.before ? h('p', { class: 'small muted' }, 'Before this change · ', note.before.text) : null,
            checkEvidence(d, item.id, note))) : h('p', { class: 'muted' }, 'No review notes recorded.'));
      }));
  } }, h('summary', {}, 'Review notes for ', ac.id,
    compare ? h('span', { class: 'warn' }, ' · Review matched · At least one test failed') : null), body);
  return fold;
}

function testComparison(d, criteria) {
  const v = d.validation, head = d.identity?.head_sha, context = v?.context_id;
  if (!criteria || d.legacyUnbound !== false || d.reviewSpec?.citationsUnavailable ||
      v?.complete !== true || v.status !== 'EXECUTED_PASS' || !Array.isArray(v.drift) || v.drift.length ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) || !/^[0-9a-f]{16}$/.test(context)) return null;
  const output = h('div', { 'aria-live': 'polite' });
  const input = h('textarea', { 'aria-label': 'Test results', autocomplete: 'off', spellcheck: 'false',
    placeholder: 'Criterion ID    Test ID    Result    Commit SHA    Review ID', oninput: reset });
  const results = h('div', {});
  const xml = surefirePicker(display, () => put(output));
  function reset() {
    xml.clear();
    put(output);
  }
  function compare() {
    reset();
    display();
  }
  function display(reports, rawPlan) {
    (reports ? xml.panel : results).append(output);
    const data = reports ? combineSurefire(reports, criteria, head, context) : compareTestRows(input.value, criteria, head, context);
    if (typeof data === 'string') return put(output, h('p', { class: 'notice' }, data));
    const plan = rawPlan === undefined ? null : compareTestPlan(rawPlan, criteria, reports);
    if (typeof plan === 'string') return put(output, h('p', { class: 'notice' }, plan));
    const failures = failedTestRows(data);
    const list = h('div', {});
    const toggle = h('button', { type: 'button', onclick: () => render(!filtered) });
    let filtered = false;
    function render(onlyFailures) {
      filtered = onlyFailures;
      toggle.textContent = filtered ? 'Show all results' : 'Show failures only';
      const { matches, unlinked } = filtered ? failures : data;
      const entries = filtered ? Array.from(matches.keys(), id => [id, criteria.get(id)]) : Array.from(criteria);
      const tests = rows => h('ul', {}, rows.map(({ test, result }) =>
        h('li', {}, test, ' · ', h('strong', { class: ['failed', 'error'].includes(result) ? 'err' : '' }, result))));
      put(list,
        filtered ? h('p', {}, 'Showing failed tests and errors only.') : null,
        unlinked?.length ? h('details', { open: true }, h('summary', {}, unlinked.length,
          unlinked.length === 1 ? ' unlinked test' : ' unlinked tests'), tests(unlinked)) : null,
        entries.map(([id, { ac }]) => h('div', { class: 'qa-result' },
          h('strong', {}, id, ac.kind === 'inferred' ? ' · Inferred' : ''), ' · ', ac.then,
          matches.has(id) ? tests(matches.get(id)) : h('div', { class: 'muted' }, 'No matching result'),
          testReview(d, criteria.get(id), matches.get(id) || []))));
    }
    render(false);
    put(output,
      reports ? h('h4', {}, reports.length === 1 ? 'Surefire report' : reports.length + ' Surefire reports') : null,
      plan ? testPlanSummary(plan) : null,
      reports && !data.matches.size ? h('p', { class: 'notice' }, 'No linked tests. Check the arw.ac mappings.') : null,
      h('h4', {}, data.matches.size, ' of ', criteria.size, ' criteria have matching reports'),
      failures.count ? h('div', { class: 'row' },
        h('strong', { class: 'err' }, failures.count, failures.count === 1 ? ' failed result' : ' failed results',
          failures.unlinked.length ? ' (' + failures.unlinked.length + ' unlinked)' : ''), toggle) : null,
      h('p', { class: 'muted' }, 'Reported results only. A match does not verify execution or change review coverage.'),
      data.excluded.length ? h('details', { open: true }, h('summary', {}, data.excluded.length, ' excluded'),
        h('ul', {}, data.excluded.map(line => h('li', {}, line)))) : null,
      list);
  }
  const request = () => copyText([
    'Test request · ' + (d.reviewSpec.kind === 'requirement' ? 'Approved at review time' : 'Confirm requirements before testing'),
    'Target commit · ' + head, 'Review ID · ' + context,
    ...Array.from(criteria, ([id, { ac }]) => id + (ac.kind === 'inferred' ? ' (inferred)' : '') + ' · ' + JSON.stringify(ac.then)),
    'Return tab-separated rows without a header. Use the actual tested commit and review ID.',
    'Criterion ID / Test ID / passed, failed, blocked or skipped / Full commit SHA / Review ID',
  ].join('\n'), 'Test request copied');
  return h('details', { class: 'qa-compare' },
    h('summary', {}, 'Compare test results with these criteria'),
    h('button', { type: 'button', class: 'btn', onclick: request }, 'Copy test request'),
    xml.panel,
    h('p', {}, 'Paste five columns from a spreadsheet, separated by tabs, without a header. Use the IDs recorded by the tester.'),
    h('strong', {}, 'Criterion ID · Test ID · Result · Full commit SHA · Review ID'),
    h('p', { class: 'small' }, 'Use passed, failed, blocked or skipped. Use short test IDs like IT-01. Exclude private data. Nothing is saved when leaving this view.'),
    h('div', { class: 'small mono' }, 'Reviewed commit · ', head, h('br'), 'Review ID · ', context),
    input,
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'btn', onclick: compare }, 'Compare results'),
      h('button', { type: 'button', class: 'btn', onclick: () => { input.value = ''; reset(); input.focus(); } }, 'Clear results')),
    results);
}

function itemsView(d, jump) {
  if (!d.items?.length) return h('p', {class:'muted'}, 'No review items were recorded.');
  const basis = d.reviewSpec || {};
  const criteria = basis.requirements || [];
  const sources = new Map(criteria.map(r => [r.id, r]));
  const canRead = !basis.unavailable && criteria.length === sources.size;
  const byId = canRead ? criterionLinks(criteria, d.items) : null;
  const mismatches = [], concerns = [], other = [];
  for (const r of d.items) {
    const notes = r.verdicts || [];
    const mixed = mixedAnswers(r);
    const assumed = r.label === 'INFERRED';
    const open = mixed || assumed || !['pass','not_applicable'].includes(r.result) ||
      ['gap','contradiction'].includes(r.kind) || !r.text || r.label === 'UNKNOWN';
    const status = ITEM_RESULT[r.result] || 'Unknown';
    const linked = Array.isArray(r.acs) ? r.acs.map(id => sources.get(id)).filter(Boolean) : [];
    const canTry = canRead && linked.length && linked.length === r.acs.length && new Set(r.acs).size === linked.length &&
      (r.kind === 'rule' || (r.kind === 'ac' && linked.length === 1 && linked[0].then === r.expected));
    const reason = notes.find(n => n.verdict === 'fail') || notes.find(n => n.verdict === 'cannot_determine');
    const note = n => h('div', {class:n === reason ? 'check-note' : ''},
      h('p', {}, h('strong', {}, n.role, ' · ', n.unit_id, ' · ', ITEM_RESULT[n.verdict] || n.verdict),
        h('span', {class:'check-original'}, n.note)),
      n.before ? h('p', {class:'small muted'}, 'Before this change · ', n.before.text) : null,
      basis.citationsUnavailable ? null : checkEvidence(d, r.id, n));
    const entry = h('article', {class:'review-check', dataset:{item:r.id}, 'aria-label':'Review item ' + r.id},
      h('div', {class:'check-status'},
        h('strong', {class:r.result === 'fail' ? 'bad' : open ? 'warn' : ''}, status),
        mixed ? h('span', {}, 'Mixed answers') : null,
        r.label === 'UNKNOWN' ? h('span', {}, 'Unspecified') : null,
        assumed ? h('span', {}, 'Inferred') : null,
        ['gap','contradiction'].includes(r.kind) ? h('span', {}, r.kind === 'gap' ? 'Missing rule' : 'Conflicting rules') : null,
        h('span', {class:'muted'}, r.id)),
      h('div', {class:'check-copy'},
        itemBehavior(r, linked),
        itemFindings(d, r),
        reason ? note(reason) : null,
        h('details', {}, h('summary', {'aria-label':'Source and review notes for ' + r.id}, 'Source and review notes'),
          linked.length ? linked.map(ac => h('blockquote', {},
            h('div', {class:'muted small'}, ac.id, ac.kind === 'inferred' ? ' · Inferred criterion' : '',
              ' · ', ac.evidence?.source || 'Source'),
            ac.evidence?.quote || 'No source quote recorded.')) : h('p', {}, 'No linked source quote.'),
          notes.length ? notes.filter(n => n !== reason).map(note) : h('p', {}, 'No review notes recorded.'),
          h('details', {}, h('summary', {'aria-label':'Original item and review ID for ' + r.id}, 'Original item and review ID'),
            h('p', {class:'small muted'}, [r.id, r.kind, r.risk, r.result, d.validation?.context_id].filter(Boolean).join(' · ')),
            r.label ? h('div', {class:'small muted'}, 'Source label · ', r.label) : null,
            h('div', {class:'check-original'}, r.text),
            r.expected && !r.text?.includes(r.expected) ? h('p', {}, 'Expected · ', r.expected) : null)),
        canTry ? manualCheck(linked, r, d.validation?.context_id) : null));
    const row = {item:r, entry, status, mixed};
    if (r.result === 'fail') mismatches.push(row);
    else (open ? concerns : other).push(row);
  }
  const authority = basis.kind === 'requirement-unapproved' ? 'Unconfirmed at review time' :
    basis.kind === 'requirement' ? 'Approved at review time' : 'Approval at review time unknown';
  const source = ['Review ' + (d.validation?.context_id || 'version unavailable'), authority,
    d.validation?.drift?.length ? 'Historical · inputs changed' : '',
    d.validation?.complete === false || (d.validation?.status && d.validation.status !== 'EXECUTED_PASS') ? 'Incomplete review' : '',
  ].filter(Boolean).join(' · ');
  return h('section', {class:'review-spec'},
    h('div', {class:'row'}, h('h2', {}, 'What this review checked'), jump),
    h('p', {class:'muted'}, d.items.length, d.items.length === 1 ? ' expectation' : ' expectations',
      d.identity?.ticket_source === 'pr' ? ' from the PR' : '', ' · ',
      authority),
    d.validation?.drift?.length ? h('p', {class:'notice'}, 'Review inputs changed. Treat these results as historical.') :
      d.validation?.complete === false || (d.validation?.status && d.validation.status !== 'EXECUTED_PASS')
        ? h('p', {class:'notice'}, 'The review did not finish successfully. These are the recorded results so far.') : null,
    basis.unavailable ? h('p', {class:'notice'}, basis.unavailable === 'items'
      ? 'The original review items could not be verified. Only recorded results and notes are available.'
      : 'The requirement source could not be verified. Check the original ticket before relying on these items.') : null,
    basis.citationsUnavailable ? h('p', {class:'notice'}, 'Citations unavailable. The saved answers could not be linked to verified review files.') : null,
    testComparison(d, byId),
    testPlan(byId, source, true),
    reviewItemList([...mismatches, ...concerns], other, byId));
}

// The viewpoint matrix: checklist viewpoints the runtime assigned to each
// unit from its changed lines, and how the reviewer answered each. A cell
// opens its note and evidence below the grid.
const VP_MARK = { pass: ['pass', 'ok'], fail: ['FAIL', 'bad'], not_applicable: ['n/a', ''], cannot_determine: ['?', 'warn'], not_answered: ['—', 'warn'] };
const VP_LABEL = { pass: 'pass', fail: 'fail', not_applicable: 'not applicable', cannot_determine: 'could not determine', not_answered: 'no valid answer' };

function viewpointsView(d) {
  const m = d.viewpoints;
  if (!m) return [h('p', { class: 'muted' }, 'No viewpoint matrix: this run was reviewed before viewpoints were assigned per unit. Re-run (refresh) to get one.')];
  const detail = h('div', { class: 'vp-detail' });
  const only = TabState.get(`vp-only:${d.id}`) === '1';
  const open = (cell, vp) => put(detail,
    h('h3', {}, `${cell.viewpoint} · ${cell.unit_id}`, cell.role ? h('span', { class: 'muted small' }, ` (${cell.role} reviewer)`) : null),
    h('p', { class: 'muted' }, vp.text),
    h('p', {}, h('span', { class: `badge ${VP_MARK[cell.verdict][1]}` }, VP_LABEL[cell.verdict] || cell.verdict), ' ', cell.note || ''),
    cell.evidence.length ? h('ul', { class: 'evidence' }, cell.evidence.map((ev) => evidenceItem(d, ev))) : h('p', { class: 'muted small' }, 'No evidence cited.'));
  const byKey = new Map(m.cells.map((c) => [`${c.unit_id}\0${c.viewpoint}`, c]));
  const rows = m.viewpoints.filter((vp) => !only || m.units.some((u) => { const c = byKey.get(`${u}\0${vp.id}`); return c && c.verdict !== 'pass' && c.verdict !== 'not_applicable'; }));
  const order = ['fail', 'cannot_determine', 'not_answered', 'pass', 'not_applicable'];
  return [
    h('p', { class: 'muted small mt12' }, 'Viewpoints the runtime assigned from what each unit\'s changed lines touch. Every run answers the same cells, so two runs or two models compare cell by cell.'),
    h('div', { class: 'stats' }, order.filter((k) => m.tally[k]).map((k) => stat(m.tally[k], VP_LABEL[k]))),
    h('label', { class: 'row small' }, h('input', { type: 'checkbox', checked: only, onchange: (e) => { TabState.set(`vp-only:${d.id}`, e.target.checked ? '1' : '0'); render(); } }), 'only rows that need a look (fail, ?, —)'),
    h('div', { class: 'vp-wrap' }, h('table', { class: 'vp-grid' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Viewpoint'), m.units.map((u) => h('th', { class: 'mono' }, u)))),
      h('tbody', {}, rows.map((vp) => h('tr', {},
        h('th', { scope: 'row', title: vp.text }, h('span', { class: 'mono' }, vp.id), h('div', { class: 'small muted vp-text' }, vp.text)),
        m.units.map((u) => {
          const c = byKey.get(`${u}\0${vp.id}`);
          if (!c) return h('td', { class: 'vp-empty' });
          const [mark, cls] = VP_MARK[c.verdict] || [c.verdict, ''];
          return h('td', {}, h('button', { type: 'button', class: `badge vp-cell ${cls}`, title: `${VP_LABEL[c.verdict] || c.verdict}${c.note ? ` — ${c.note}` : ''}`, onclick: () => open(c, vp) }, mark));
        })))))),
    rows.length ? null : h('p', { class: 'muted' }, 'Nothing to look at: every assigned viewpoint passed or does not apply.'),
    detail,
  ];
}

// Who calls the changed code: each changed declaration with its direct call
// sites and the verdict its reviewer gave at the caller, then how far the
// change reaches. In a legacy codebase this is where a diff hides defects.
const IMP_MARK = { compatible: ['compatible', 'ok'], broken: ['BROKEN', 'bad'], not_affected: ['not affected', ''], cannot_determine: ['?', 'warn'], not_answered: ['—', 'warn'] };
const IMP_LABEL = { compatible: 'compatible', broken: 'broken', not_affected: 'not affected', cannot_determine: 'could not determine', not_answered: 'no valid answer' };
const ASKED_CONFIDENCE = new Set(['ast', 'ast-dispatch', 'typed', 'resolved', 'interface', 'config', 'reflection', 'http']);

function screenPathsView(d) {
  const result = d.screenPaths;
  if (!result) return null;
  if (result.unavailable) return h('p', { class: 'notice warn' },
    'Button paths unknown. The pinned source or impact snapshot is unavailable.');
  const { paths, skipped, context, head } = result;
  const preview = (path, line, label) => {
    const { btn, holder } = inlineSourceToggle(d.id, {
      path, start_line: line, end_line: line, context, label: label + ' · line ' + line,
    });
    return h('div', {}, btn, holder);
  };
  return h('section', { class: 'card' },
    h('h3', {}, paths.length ? 'Buttons that may reach changed code' : 'No button path identified'),
    h('p', { class: 'muted small' }, paths.length
      ? 'Static hints at ' + head.slice(0, 10) + '. Check the handler and try the action before deciding.'
      : 'UI impact is still unknown. Check the screen and its event handlers manually.'),
    paths.map(x => h('details', { class: 'fold' },
      h('summary', {}, (x.component ? 'React Button prop' : x.framework + ' button') +
        ' → ' + x.handler + (x.direct ? ' (changed handler)' : ' → ' + x.target)),
      x.direct ? h('p', {}, x.path, x.component
        ? ' passes this handler as onClick. Check whether Button forwards or calls it.'
        : ' binds this button to the changed handler.') : h('p', {}, x.path, ' calls ', x.target, ' in ', x.file),
      preview(x.path, x.event, 'Show button'), preview(x.path, x.line, x.direct ? 'Show handler' : 'Show call'))),
    skipped ? h('p', { class: 'notice warn' }, 'Partial scan. Some sources were unavailable or exceeded the display limits.') : null,
    h('p', { class: 'muted small' },
      'Checks named handlers in the same file for React, Compose and SwiftUI. Other bindings, navigation and runtime state may be missed.'));
}

function sourceAnalysisPanel(data) {
  if (!data) return null;
  const { java, index, prepMs } = data;
  const number = n => n.toLocaleString('en-US');
  const status = { PARTIAL:'Partial', AVAILABLE:'Available', UNAVAILABLE:'Unavailable',
    DISABLED:'Disabled', NOT_APPLICABLE:'No indexed Java' }[java?.status] || 'Unknown';
  const scope = java?.total ? ` · ${number(java.selected)} of ${number(java.total)} indexed Java files in the graph` : '';
  let next = null;
  if (java?.status === 'UNAVAILABLE') {
    next = (java.attempted != null ? `The last attempt selected ${number(java.attempted)} ${java.attempted === 1 ? 'file' : 'files'}. ` : '') +
      'No Java graph was available. Check the compiler diagnostics and trace callers manually.';
  } else if (java?.status === 'PARTIAL') {
    const outside = java.total - java.selected;
    next = outside ? `Check for callers in the ${number(outside)} indexed Java ${outside === 1 ? 'file' : 'files'} outside this graph.`
      : 'Some Java evidence is incomplete even with all indexed files selected. Check unresolved calls manually.';
  }
  const pct = index ? 100 * index.hits / (index.hits + index.misses) : null;
  const rate = !index ? null : pct > 99.99 && index.misses ? '>99.99%' : pct > 0 && pct < 0.01 ? '<0.01%' : pct.toFixed(2) + '%';
  return h('details', { class:'panel source-analysis' },
    h('summary', {}, 'Java scope · ', status, scope),
    next ? h('p', {}, next) : null,
    java?.cached != null ? h('p', {}, java.cached ? 'Head graph reused' : 'Head graph built for this run') : null,
    h('p', {}, h('strong', {}, 'Source index · '), index
      ? `${rate} cache hit rate (${number(index.hits)} ${index.hits === 1 ? 'hit' : 'hits'}, ${number(index.misses)} ${index.misses === 1 ? 'miss' : 'misses'})` : 'Hit rate unknown'),
    h('p', {class:'small muted'}, 'Index lookups measure local source reuse. They do not measure review coverage or cached model tokens.'),
    h('p', {}, h('strong', {}, 'Evidence preparation · '),
      prepMs == null ? 'Time unknown' : (prepMs < 1000 ? number(prepMs) + ' ms' : (prepMs / 1000).toFixed(2) + ' s'),
      ' · Excludes model calls and later checks.'));
}

function indexNotice(m) {
  const s = m.omissions;
  if (!s) return null;
  return h('section', {class:'notice'},
    h('strong', {}, s.count, s.count === 1 ? ' file skipped' : ' files skipped',
      ' · ', m.scanned, ' of ', s.total, ' source files indexed in this repository'),
    h('p', {}, 'Too large: ', s.too_large, ' · File limit: ', s.cap, ' · Unreadable: ', s.unreadable),
    h('p', {}, 'Check for callers in these areas before relying on this list. Counts are grouped by path, not individual filenames.'),
    h('ul', {}, s.groups.map(g => h('li', {}, h('code', {},
      g.dir.match(/.{1,20}/gsu).map((part, i) => i ? [h('wbr', {}), part] : part)), ' (', g.n, ')'))),
    s.more ? h('span', {}, s.more, ' more groups omitted') : null);
}

function callerScope(m) {
  if (!m.truncated && !m.retainedCount) return null;
  const g = m.edgeLimit;
  const answered = ['compatible','broken','not_affected','cannot_determine']
    .reduce((sum, k) => sum + (m.tally[k] || 0), 0);
  const missing = m.tally.not_answered || 0;
  const assigned = Object.values(m.tally).reduce((sum, n) => sum + n, 0);
  return h('section', {class:'notice'},
    h('strong', {}, 'Graph scope and review checks'),
    m.truncated ? h('p', {}, g
      ? g.dropped + (g.dropped === 1 ? ' edge' : ' edges') + ' beyond the graph limit of ' +
        g.limit + ' per level, including ' + g.resolved + (g.resolved === 1 ? ' resolved match.' : ' resolved matches.')
      : 'Graph traversal reached its per-level limit. Exact counts unavailable.') : null,
    m.retainedCount ? h('p', {}, 'Additional direct records: ', m.retainedCount,
      ' retained separately from the graph. Check assignments may differ.') : null,
    h('p', {}, m.checked && answered + missing === assigned
      ? ['Assigned checks: ', assigned, ' · Answered: ', answered, ' (Inconclusive: ',
        m.tally.cannot_determine || 0, ') · No valid answer: ', missing]
      : 'Assignment and answer counts unavailable.'),
    'Counts cover all recorded unit checks. One caller may have several. Inspect the answers below before treating a caller as covered.');
}

function impactView(d) {
  const m = d.impact;
  const panel = sourceAnalysisPanel(d.sourceAnalysis);
  if (!m) return [panel, h('p', { class: 'muted' }, 'No impact index is available for this run.')];
  if (m.error) return [panel, h('div', { class: 'notice bad' }, `Impact analysis failed: ${m.error}`)];
  const detail = h('div', { class: 'vp-detail' });
  const site = (e) => ({ kind: 'code', repo: e.repo, path: e.from.path, start_line: e.from.line, end_line: e.from.line, quote: '' });
  const answer = c => h('section', {class:'panel mt8'},
    h('strong', {}, c.caller, ' · ', c.unit_id, c.role ? '/' + c.role : ''),
    h('p', {}, h('span', {class:'badge ' + (IMP_MARK[c.verdict]?.[1] || '')}, IMP_LABEL[c.verdict] || c.verdict), ' ', c.note || ''),
    c.evidence.length ? h('ul', {class:'evidence'}, c.evidence.map(ev => evidenceItem(d, ev))) : h('p', {class:'muted small'}, 'No evidence cited.'));
  const open = (e) => put(detail, h('h3', {}, e.from.symbol, ' calls ', e.to.symbol), answer(e.check));
  const compare = (checks) => {
    const labels = [...new Set(checks.map(c => c.verdict))];
    const differs = labels.filter(v => v !== 'not_answered').length > 1;
    return h('details', {class:'fold'},
      h('summary', {}, differs ? h('span', {class:'badge warn'}, 'Different verdicts') : null,
        ' ', checks.length, ' checks · ', labels.map(v => IMP_LABEL[v] || v).join(' / ')),
      checks.map(answer));
  };
  const verdictCell = (e) => {
    if (e.additionalChecks?.length) return compare([e.check, ...e.additionalChecks]);
    if (e.check) {
      const [mark, cls] = IMP_MARK[e.check.verdict] || [e.check.verdict, ''];
      return h('button', { type: 'button', class: `badge vp-cell ${cls}`, title: e.check.note || '', onclick: () => open(e) }, mark);
    }
    const why = e.repo ? 'other repository: not asked'
      : !ASKED_CONFIDENCE.has(e.confidence) ? 'name match only: not asked'
        : !e.asked ? 'a test: covered by the test viewpoints'
          : !m.checked ? (d.validation ? 'reviewed before caller checks: re-run' : 'not reviewed yet')
            : m.unlinkedChecks?.length ? 'no unique check linked here' : 'no unit owns the changed file';
    return h('span', { class: 'muted small' }, why);
  };
  const callerRows = (callers) => h('div', { class: 'vp-wrap' }, readingTable('Direct callers', ['Caller', 'Verdict', 'Match', 'Call site'], callers.map((e) => [
    h('span', {}, e.repo ? h('span', { class: 'chip' }, e.repo) : null, ' ', h('strong', {}, e.from.symbol), e.note ? h('div', { class: 'small muted' }, e.note) : null),
    verdictCell(e),
    h('span', { class: 'mono small' }, `${e.confidence}${e.via ? ` via ${e.via}` : ''}`),
    h('ul', { class: 'evidence plain' }, evidenceItem(d, site(e))),
  ]), 'caller-list'));
  // Tests that call the changed code are many and not asked: folded.
  const isTest = (e) => !e.check && !e.repo && ASKED_CONFIDENCE.has(e.confidence) && !e.asked;
  const callerBlock = (callers) => {
    const tests = callers.filter(isTest);
    const rest = callers.filter((e) => !isTest(e));
    return [
      rest.length ? callerRows(rest) : null,
      tests.length ? h('details', { class: 'small' }, h('summary', {}, `${tests.length} caller(s) in tests — covered by the test viewpoints, not asked`), callerRows(tests)) : null,
    ];
  };
  const order = ['broken', 'cannot_determine', 'not_answered', 'compatible', 'not_affected'];
  const out = [
    h('p', { class: 'muted small mt12' }, `Call sites of the declarations this PR changes, from a ${m.engine} index of ${m.scanned} files (comments and strings ignored). Direct callers that resolve to the changed declaration are required checks: a reviewer answers each by reading the caller.`),
    indexNotice(m),
    callerScope(m),
    panel,
    d.behavior?h('details',{class:'panel'},h('summary',{},'Behavioral impact · ',d.behavior.mode||'unavailable',' · experimental'),
      h('p',{},'Caller and service links are static candidates. First 100 per group.'),
      behaviorPanel(d),
      d.behavior.totals?h('p',{},d.behavior.totals.join(' / '),' changes, callers, service links, gaps · ',d.behavior.elapsed_ms,' ms'):null,
      (d.behavior.changes||[]).filter(c=>c.field).map(c=>h('details',{},
        h('summary',{},c.state_category,' · ',c.object_key||'Unknown receiver',' · ',c.field),
        h('p',{},c.context_kind,' · ',c.origin,' · ',c.path,':',c.line),
        ['base','head'].map(side=>h('p',{},side,' · ',c[side]?
          [c[side].operation,c[side].expression,c[side].binding].join(' · '):'No corresponding write')),
        (d.behavior.readers||[]).filter(r=>r.change_id===c.id).map(r=>h('p',{},r.binding==='EXACT'?'Matching storage':'Field only',' · ',r.method,' · ',r.path,':',r.line)))),
      d.behavior.reader_count?h('p',{},'Field reads · ',d.behavior.readers.length,' shown of ',d.behavior.reader_count,' · runtime order unknown'):null,
      (d.behavior.impacts||[]).map(b=>h('details',{},h('summary',{},b.caller,' · ',b.category,' · ',b.feasibility),
        h('p',{},b.dependencies.join(' · '),b.excluded_effect?' · Exclusion covers only '+b.excluded_effect:''),
        h('pre',{},JSON.stringify(b,null,2)))),
      ['changes','readers','services','gaps'].map(k=>h('details',{},h('summary',{},k),h('pre',{},JSON.stringify(d.behavior[k]||[],null,2))))):null,
    d.flow_graph?.graph_v4 ? h('a',{class:'btn',href:'#/explore/'+encodeURIComponent(d.id)},'Explore frozen PR') : null,
    m.coverage?.gaps.length ? h('div',{class:'notice'},'Partial caller coverage · ',m.coverage.gaps.map(g=>g.reason).join(' · ')) : null,
    Object.keys(m.tally).length ? h('div', {},
      h('p', {class:'small muted'}, 'Counts are per unit check. A caller can have several answers. Expand them to compare evidence.'),
      h('div', { class: 'stats' }, order.filter((k) => m.tally[k]).map((k) => stat(m.tally[k], IMP_LABEL[k])))) : null,
    m.ast_error ? h('div', { class: 'notice' }, `javac call graph unavailable (${m.ast_error}); structural matching only.`) : null,
    ...m.ast_notes.map((n) => h('div', { class: 'notice' }, n)),
  ];
  const checkGroup = (rows, title) => {
    if (!rows?.length) return;
    const groups = new Map();
    for (const c of rows) {
      const key = JSON.stringify([c.repo, c.caller, c.from, c.to, c.confidence]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
    out.push(h('details', {class:'notice fold'},
      h('summary', {}, rows.length, title),
      [...groups.values()].map(checks => {
        const c = checks[0];
        return h('section', {class:'mt12'},
          h('strong', {}, c.repo ? c.repo + ' · ' : '', c.from.path, ':', c.from.line, ' → ', c.to.path, ' · ', c.to.symbol),
          checks.length > 1 ? compare(checks) : answer(c));
      })));
  };
  checkGroup(m.retainedChecks, ' checks for direct callers retained outside the graph');
  checkGroup(m.unlinkedChecks, ' checks without a unique match in this index');
  if (!m.declarations.length) out.push(h('p', { class: 'muted' }, 'No changed declarations listed in this graph.'));
  const testDecls = m.declarations.filter((x) => x.test && !x.callers.length);
  for (const decl of m.declarations.filter((x) => !testDecls.includes(x))) {
    out.push(h('h3', { class: 'mt12' }, h('span', { class: 'mono' }, decl.symbol), h('span', { class: 'muted small' }, ` ${decl.path}:${decl.lines[0]}-${decl.lines[1]} · ${decl.callers.length} direct caller(s)`)));
    out.push(...(decl.callers.length ? callerBlock(decl.callers) : [h('p', { class: 'muted small' }, 'No direct call sites listed for this declaration in the graph.')]));
  }
  if (testDecls.length) out.push(h('details', { class: 'small mt12' }, h('summary', {}, `${testDecls.length} changed test method(s) with no callers`), h('ul', {}, testDecls.map((x) => h('li', { class: 'mono' }, `${x.symbol} ${x.path}:${x.lines[0]}-${x.lines[1]}`)))));
  if (m.deeper.length) {
    out.push(h('h3', { class: 'mt12' }, 'How far it reaches'), h('p', { class: 'muted small' }, 'Callers of the callers: not checked one by one, but a defect in a direct caller travels this far.'));
    out.push(h('div', { class: 'vp-wrap' }, readingTable('Indirect callers', ['Level', 'Caller', 'Calls', 'Call site'], m.deeper.map((e) => [String(e.level), h('strong', {}, e.from.symbol), h('span', { class: 'mono small' }, e.to.symbol), h('ul', { class: 'evidence plain' }, evidenceItem(d, site(e)))]), 'deeper-list')));
  }
  if (m.related.length) out.push(h('p', { class: 'muted small' }, `Other repositories searched: ${m.related.map((r) => `${r.name} (${r.files} files)`).join(', ')}.`));
  out.push(detail);
  return out;
}

function unitsView(d) {
  const unitById = new Map(d.units.map((u) => [u.id, u]));
  return [readingTable('Review units', ['Unit', 'Role', 'Kind', 'Status', 'Description / first error'],
    d.validation.jobs.map(j => {
      const u = unitById.get(j.unit_id) || {};
      return [h('span', {class:'mono'}, j.unit_id), j.role, u.kind || '', statusBadge(j.status),
        [u.desc || '', j.errors?.[0] ? h('div', {class:'small err'}, j.errors[0]) : null]];
    }), 'unit-list')];
}

function costComparison(current) {
  const result = h('div', {role:'status', 'aria-live':'polite'});
  const box = h('textarea', {rows:3, cols:20, autocomplete:'off', spellcheck:'false',
    'aria-label':'Previous cost snapshot JSON', oninput:()=>result.replaceChildren()});
  const count = n => Number.isSafeInteger(n) && n >= 0;
  function valid(s) {
    return ['calls','planningCalls','repairCalls','reportedInput','reportedOutput','reportedTokens','repairTokens']
      .every(k => count(s[k])) && s.calls > 0 && s.planningCalls <= s.calls && s.repairCalls <= s.calls &&
      s.reportedInput + s.reportedOutput === s.reportedTokens && s.reportedTokens === s.totalTokens &&
      s.repairTokens <= s.totalTokens && (s.repairCalls > 0 || s.repairTokens === 0) &&
      (s.cachedInput === null || (count(s.cachedInput) && s.cachedInput <= s.reportedInput));
  }
  function compare() {
    const warn = message => result.replaceChildren(h('p', {class:'notice'}, message));
    if (box.value.length > 16384) return warn('Snapshot too large. Paste only the copied cost JSON.');
    let old;
    try { old = JSON.parse(box.value); } catch { return warn('Paste valid JSON from Copy cost snapshot.'); }
    if (!old || Array.isArray(old) || typeof old !== 'object' || !('reportedTokens' in old))
      return warn('Expected a cost snapshot. Use Copy cost snapshot.');
    const both = [old, current];
    const rows = [['totalTokens','Total tokens'], ['calls','Model calls'], ['repairCalls','Repair calls'],
      ['repairTokens','Repair tokens'], ['cachedInput','Cached input']];
    const issues = [];
    if (both.some(s => s.snapshotVersion !== 1)) issues.push('Unknown snapshot format. Copy again from the updated dashboard.');
    if (both.some(s => s.status !== 'EXECUTED_PASS' || s.reviewComplete !== true || s.gaps !== 0))
      issues.push('Check review status and coverage gaps.');
    if (both.some(s => s.missingCalls !== 0 || !valid(s))) issues.push('Check incomplete or inconsistent usage against receipts.');
    const digest = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
    const sha = x => digest(x) || (typeof x === 'string' && /^[a-f0-9]{40}$/.test(x));
    const named = x => typeof x === 'string' && x.trim().length > 0;
    const fields = [['prKey','PR'], ['base','base',sha], ['head','head',sha], ['patch','patch'], ['plan','plan'],
      ['model','model',named], ['effort','effort',named], ['execution','settings'], ['inputs','inputs']];
    const different = fields.filter(([k,,check=digest]) => !both.every(s => check(s[k])) || old[k] !== current[k]);
    if (different.length) issues.push('Different or unknown fields — check ' + different.map(f => f[1]).join(', ') + '.');
    if (!both.every(s => digest(s.receipts)) || old.receipts === current.receipts)
      issues.push('Use two distinct recorded runs. Receipts match or are unknown.');
    if (!both.every(s => digest(s.tool))) issues.push('Runtime digest unknown.');
    const delta = issues.length ? null : current.totalTokens - old.totalTokens;
    const show = n => count(n) ? fmtNum(n) : '—';
    const signed = n => (n > 0 ? '+' : '') + fmtNum(n);
    function breakdown() {
      // Repair tokens already belong to input or output. Never add them twice.
      const input = current.reportedInput - old.reportedInput;
      const output = current.reportedOutput - old.reportedOutput;
      const cache = both.every(s => count(s.cachedInput)) ? current.cachedInput - old.cachedInput : null;
      return h('p', {}, h('strong', {}, 'Change by token type'), h('br'),
        cache === null ? 'Input ' + signed(input) :
          'Uncached input ' + signed(input - cache) + ' · Cached input ' + signed(cache),
        ' · Output ' + signed(output), cache === null ? ' · Cache split unavailable' : '');
    }
    result.replaceChildren(
      issues.length ? h('p', {class:'notice'}, 'No delta. ', issues.join(' ')) :
        h('p', {}, h('strong', {}, 'Observed change · ', signed(delta), ' tokens'),
          old.tool === current.tool ? ' · Same runtime digest' : ' · Runtime digest changed'),
      ...(delta === null ? [] : [breakdown()]),
      h('p', {class:'small'}, 'Previous → current · as reported, unverified. Repairs and cache are included.'),
      h('ul', {}, rows.map(([k,label]) => h('li', {}, label, ' · ', show(old[k]), ' → ', show(current[k])))),
      h('p', {class:'small muted'}, 'The runtime digest excludes the dashboard. One pair cannot establish version savings.'));
  }
  return h('details', {class:'panel fold'}, h('summary', {}, 'Compare with a previous run'),
    h('p', {class:'small'}, 'Paste a previous cost snapshot here. Processed locally in this tab only.'),
    box, h('div', {class:'row'}, h('button', {type:'button', class:'btn', onclick:compare}, 'Compare costs')), result);
}

function jobCostView(d, selectView) {
  const costs = d.jobCosts;
  if (costs === undefined || !d.validation.jobs?.length) return null;
  if (!costs) return h('p', {class:'small muted'},
    'Job costs unavailable. Check usage, receipts and saved review files before comparing jobs.');
  const jobs = d.validation.jobs.map((job, i) => {
    const row = costs.rows[i];
    const {input,cached} = row;
    const known = row.calls && Number.isSafeInteger(input) && Number.isSafeInteger(cached) &&
      cached >= 0 && cached <= input && input <= row.tokens;
    return {job, ...row, uncached:known ? input-cached : null};
  });
  const passed = jobs.filter(r => r.job.status === 'EXECUTED_PASS');
  const open = jobs.filter(r => r.job.status !== 'EXECUTED_PASS');
  const sum = (list, key) => fmtNum(list.reduce((n, r) => n + r[key], 0));
  function split({job, calls, tokens, prior, followup}) {
    if (!calls) return null;
    if (followup == null) return h('div', {class:'small'}, 'Call order unknown. Cannot separate follow-up calls.');
    const first = tokens - followup;
    const unmatched = job.status === 'EXECUTED_PASS' && prior == null;
    if (calls === 1 && !unmatched) return null;
    return h('div', {class:'small'},
      calls > 1 ? ['First call ', fmtNum(first), prior == null ? [' · Later calls ', fmtNum(followup)] : [
        calls > 2 ? [' · Middle ',fmtNum(prior-first)] : null,
        ' · Final ', fmtNum(tokens-prior), ' (matches the saved result)']] : null,
      unmatched ? h('div', {}, 'No unique match to the saved result on the last call.') : null);
  }

  function group(list, title) {
    if (!list.length) return null;
    const rows = h('ol', {class:'job-cost-list'});
    const controls = h('div', {class:'row'});
    const recorded = list.filter(r=>r.calls);
    const complete = recorded.every(r=>r.uncached != null);
    const order = h('select', {'aria-label':title+' order', onchange:()=>{
      shown = 0;
      rows.replaceChildren();
      more();
    }}, h('option',{value:'total'},'Total tokens'), h('option',{value:'uncached'},'Uncached input'));
    const sortControl = !complete ?
      h('p',{class:'small'},'Uncached input order unavailable. Some calls have unknown cache counts.') :
      recorded.length>1 ? h('label',{class:'row'},'Highest first ',order) : null;
    let sorted;
    let shown = 0;
    function more() {
      if (!shown) sorted = list.slice().sort(complete && order.value==='uncached' ?
        (a,b)=>(b.uncached ?? -1)-(a.uncached ?? -1) : (a,b)=>b.tokens-a.tokens);
      for (const entry of sorted.slice(shown, shown + 10)) {
        const {job, calls, tokens} = entry;
        const badge = statusBadge(job.status);
        if (job.status === 'EXECUTED_PASS') badge.textContent = 'Job passed';
        if (job.status === 'EXECUTED_FAIL') badge.textContent = 'Job failed';
        if (job.status === 'NOT_RUN') badge.textContent = 'Not run';
        add(rows, h('li', {},
          h('div', {class:'row'}, h('strong', {}, job.unit_id, ' · ', job.role),
            badge, h('span', {class:'spacer'}),
            calls ? fmtNum(tokens) + ' tokens · ' + fmtNum(calls) + (calls === 1 ? ' call' : ' calls')
              : 'No recorded call'),
          calls ? h('div',{class:'small'},entry.uncached == null ? 'Uncached input unknown' :
            [h('strong',{},fmtNum(entry.uncached),' uncached input'),' · ',cacheLabel(entry.input,entry.cached)]) : null,
          split(entry),
          job.errors?.[0] ? h('div', {class:'small err'}, job.errors[0]) : null));
        shown++;
      }
      if (list.length > 10) {
        next.disabled = shown === list.length;
        next.textContent = next.disabled ? 'All jobs shown' : 'Show next ' + Math.min(10,list.length-shown);
        progress.textContent = fmtNum(shown) + ' of ' + fmtNum(list.length) + ' jobs shown';
      }
    }
    const next = h('button', {type:'button',class:'btn',onclick:more});
    const progress = h('span', {class:'small',role:'status'});
    if (list.length > 10) add(controls,next,progress);
    const details = h('details', {class:'fold',ontoggle:()=>{ if (details.open && !shown) more(); }},
      h('summary', {}, title, ' (', fmtNum(list.length), ') · ', h('strong', {}, sum(list,'tokens'), ' tokens'),
        list.some(r=>r.followup == null) ? ' · Follow-up costs unknown' :
          list.some(r=>r.calls > 1) ? ' · '+sum(list,'followup')+' on follow-up calls (included)' : null),
      sortControl, rows, controls);
    return details;
  }
  return h('section', {class:'job-costs panel'},
    h('div', {class:'row'}, h('h3', {}, 'Cost by job outcome'), h('span',{class:'spacer'}),
      d.validation.gaps?.length ? h('button', {type:'button',class:'btn',
        onclick:()=>selectView('Spec & Coverage','Verification')}, 'Check coverage gaps') : null,
      h('button', {type:'button',class:'btn',onclick:()=>selectView('Diagnostics','Calls')}, 'See calls')),
    h('p', {}, fmtNum(passed.length), ' of ', fmtNum(jobs.length), jobs.length === 1 ? ' job passed' : ' jobs passed',
      d.validation.gaps?.length ? ' · '+fmtNum(d.validation.gaps.length)+' coverage gap'+(d.validation.gaps.length===1?'':'s') : null),
    d.legacyUnbound ? h('p', {class:'notice small'},
      'Older review. Receipts can match files, but the original validation has no file hashes.') : null,
    group(open,'Unfinished jobs'), group(passed,'Passed jobs'),
    h('p', {class:'small'}, 'Also in the total · ',fmtNum(costs.planning),' planning · ',fmtNum(costs.other),' other review tokens'),
    h('p', {class:'small muted'}, 'Uncached input is input minus cached tokens across all recorded calls per job. ',
      'Follow-up calls include every attempt after the first in each job. ',
      'A pass applies to that job alone. Savings on a re-run are unknown.'));
}

function tokenShare(total, part) {
  if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(part) ||
      part < 0 || part > total) return null;
  const percent = value => value.toLocaleString(undefined, {minimumFractionDigits:2, maximumFractionDigits:2}) + '%';
  const rate = part / total * 100;
  if (part > 0 && rate < 0.01) return '<' + percent(0.01);
  if (part < total && rate > 99.99) return '>' + percent(99.99);
  return percent(rate);
}

function cacheRate(input, cached) {
  return tokenShare(input, cached);
}

function cacheLabel(input, cached) {
  const rate = cacheRate(input, cached);
  if (!rate) return input === 0 && cached === 0 ? 'No input tokens' : 'Input cache unknown';
  return rate + ' cached · ' + fmtNum(cached) + ' of ' + fmtNum(input) + ' input tokens';
}

function costCount(n, noun) {
  return fmtNum(n) + ' ' + noun + (n === 1 ? '' : 's');
}

function costStage(name, usage, cost) {
  const input = usage?.input_tokens;
  const cache = cost?.cachedInput;
  const rate = cacheRate(input, cache);
  return h('section', {class:'cost-stage', 'aria-label':name},
    h('div', {}, h('strong', {}, name), ' · ', costCount(usage?.calls,'call'),
      usage?.repair_calls ? ' · ' + costCount(usage.repair_calls, 'repair call') : null,
      usage?.elapsed_ms == null ? null : ' · ' + fmtMs(usage.elapsed_ms) + ' model time'),
    h('div', {class:'small'}, !cost ? name + ' receipts missing or inconsistent'
      : cost.missingCalls ? 'Incomplete usage for ' + costCount(cost.missingCalls,'call')
      : cacheLabel(input, cache)),
    h('div', {class:'small muted'},
      !rate ? fmtNum(input) + ' reported input · ' : null,
      fmtNum(usage?.output_tokens), ' output',
      cost?.repairTokens != null && (cost.repairTokens || usage?.repair_calls)
        ? ' · ' + fmtNum(cost.repairTokens) + ' repair tokens included' : null));
}

function costSummary(s, usage, stages) {
  const partial = s.totalTokens == null;
  const cache = partial ? null : s.cachedInput;
  const rate = cacheRate(s.reportedInput, cache);
  const missing = ['Planning','Review'].filter(name => !stages?.[name.toLowerCase()]);
  const reason = missing.length ? missing.join(' and ') + ' receipts are missing or do not match this review.'
    : s.missingCalls ? 'Incomplete usage for ' + costCount(s.missingCalls,'call') + '.'
    : 'The combined counts cannot be verified.';
  return h('section', {class:'cost-overview', 'aria-label':'Planning and review usage'},
    partial ? h('p', {class:'notice'}, 'Total unknown. ', reason, ' Only reported subtotals are shown.') : null,
    h('div', {class:'cost-totals'},
      h('div', {}, h('div', {class:'muted'}, partial ? 'Reported tokens' : 'Total tokens'),
        h('strong', {}, fmtNum(s.reportedTokens)),
        h('div', {class:'small'}, fmtNum(s.reportedInput), ' input + ', fmtNum(s.reportedOutput), ' output')),
      h('div', {class:'cost-cache'}, h('div', {class:'muted'}, 'Input from cache'),
        h('strong', {}, rate || (s.reportedInput === 0 && cache === 0 ? 'No input' : 'Unknown')),
        rate ? [
          h('meter', {min:0, max:s.reportedInput, value:cache, 'aria-hidden':'true'}),
          h('div', {class:'small'}, fmtNum(cache), ' of ', fmtNum(s.reportedInput), ' input'),
          h('div', {class:'small muted'}, fmtNum(s.reportedInput - cache), ' uncached'),
        ] : h('div', {class:'small'}, partial ? 'See the available stages below.'
          : cache == null ? 'Missing or invalid cache counts.' : 'No rate to calculate.')),
      h('div', {}, h('div', {class:'muted'}, 'Repair tokens'),
        h('strong', {}, s.repairTokens == null ? 'Unknown' : fmtNum(s.repairTokens)),
        h('div', {class:'small'}, costCount(s.repairCalls, 'repair call'), ' · ', costCount(s.calls, 'call'), ' in total'))),
    h('div', {class:'cost-stages'},
      costStage('Planning', usage?.plan, stages?.planning),
      costStage('Review', usage, stages?.review)),
    h('p', {class:'small muted'}, 'Cached tokens count as input. Repair tokens are already included in the totals.'));
}

function costView(d, selectView) {
  const s = d.costSnapshot;
  const u = d.validation.usage || {};
  if (s) {
    const json = JSON.stringify(s, null, 2);
    return [
      h('div', {class:'row cost-title'}, h('h2', {}, 'Planning + review'),
        h('span', {class:'spacer'}),
        h('button', {class:'btn', onclick:()=>copyText(json, 'Cost snapshot copied')}, 'Copy cost snapshot')),
      h('p', {class:s.reviewComplete && s.status === 'EXECUTED_PASS' ? 'small' : 'notice'},
        statusText(s.status), s.reviewComplete ? ' · Review complete' : ' · Review incomplete',
        ' · ', costCount(s.gaps, 'gap')),
      costSummary(s, u, d.costStages),
      !d.jobCosts ? h('button',{type:'button',class:'btn',onclick:()=>selectView('Diagnostics','Calls')}, 'See calls') : null,
      jobCostView(d, selectView),
      costComparison(s),
      h('details', {class:'panel fold'}, h('summary', {}, 'Snapshot for manual comparison'),
        h('pre', {tabindex:0}, json)),
    ];
  }
  if (d.costStages) return h('div', {class:'cost-stages'},
    costStage('Planning', u.plan, d.costStages.planning),
    costStage('Review', u, d.costStages.review));
  const p = u.plan || {};
  return [
    h('div', { class: 'stats mt12' },
      stat(u.calls, 'review calls'), stat(u.repair_calls, 'repairs'), stat(u.input_tokens, 'input tokens'),
      stat(u.output_tokens, 'output tokens'), stat(fmtMs(u.elapsed_ms), 'model time (sum)')),
    h('p', { class: 'muted small' }, 'Planning · ', costCount(p.calls, 'call'), ' · ',
      fmtNum(p.input_tokens), ' input · ', fmtNum(p.output_tokens), ' output. See Calls for recorded cache counts.'),
  ];
}

function flowsView(d, onJumpFinding = null) {
  if (typeof window !== 'undefined' && typeof window.renderFlowGraphView === 'function') {
    return window.renderFlowGraphView(d, { h, put, onJumpFinding, inlineSourceToggle });
  }
  const fg = d && d.flow_graph;
  if (!fg) return [h('p', { class: 'muted' }, 'No flow graph for this run. Re-run with ARW_FULL_FLOW=auto to trace flows.')];
  const allFlows = [...(fg.flows || []), ...(fg.witness_flows || [])];
  const out = [
    h('div', { class: 'row small muted mt12' },
      h('span', { class: 'badge' }, `mode: ${fg.fanout_mode || 'full'}`),
      h('span', { class: 'badge' }, `${fg.entrypoints || allFlows.length} entrypoint(s)`),
      fg.fanout_capped ? h('span', { class: 'badge warn' }, 'witness mode (capped)') : null),
    fg.note ? h('div', { class: 'notice' }, fg.note) : null,
  ];
  const topGuards = Array.isArray(fg.global_guards) ? fg.global_guards : [];
  if (topGuards.length) {
    out.push(h('section', { class: 'panel mt12' },
      h('h3', {}, `Global guards & middleware (${topGuards.length})`),
      h('ul', { class: 'small' }, topGuards.map((g) => h('li', {},
        h('span', { class: `badge ${g.permit_all ? 'warn' : 'ok'}` }, `${g.framework}:${g.kind}${g.permit_all ? ' permitAll' : ''}`),
        g.route_prefix ? [' ', h('code', {}, g.route_prefix)] : null,
        ' ', h('span', { class: 'mono muted' }, `${g.path}:${g.line}`),
        g.detail ? ` — ${g.detail}` : '')))));
  }
  if (!allFlows.length) {
    out.push(h('p', { class: 'muted mt12' }, 'No HTTP/event/scheduled execution spines reached from the changed declarations.'));
    return out;
  }
  for (const fl of allFlows.flatMap(f=>f.paths?.length ? f.paths.map(p=>({...f,chain:p.nodes,sinks:p.sinks})):[f])) {
    const ep = fl.entrypoint || {};
    const chainEls = [];
    (fl.chain || []).forEach((n, idx) => {
      if (idx > 0) chainEls.push(h('span', { class: 'flow-arrow', 'aria-hidden': 'true' }, '→'));
      chainEls.push(h('div', { class: `flow-node${n.changed ? ' changed' : ''}` },
        h('div', { class: 'row' },
          h('strong', { class: 'mono small' }, n.symbol),
          n.changed ? h('span', { class: 'badge bad' }, 'CHANGED') : null,
          n.via ? h('span', { class: 'chip' }, n.via) : null),
        h('div', { class: 'mono small muted' }, `${n.path}:${n.line}`),
        (n.tags || []).length ? h('div', { class: 'row mt8' }, n.tags.map((t) => h('span', { class: 'badge ok' }, t))) : null));
    });
    const sinks = fl.sinks || [];
    const guards = fl.global_guards || [];
    out.push(h('section', { class: 'panel flow-card mt12' },
      h('div', { class: 'row' },
        h('span', { class: 'badge' }, fl.id || 'FLOW'),
        h('strong', {}, ep.label || ep.symbol || 'Entrypoint'),
        (ep.tags || []).map((t) => h('span', { class: 'badge ok' }, t)),
        guards.map((g) => h('span', { class: 'badge ok' }, `guard:${g.framework}`)),
        fl.crosses_outside_diff ? h('span', { class: 'badge warn' }, 'crosses diff boundary') : null),
      h('div', { class: 'flow-chain mt8' }, chainEls),
      sinks.length ? h('div', { class: 'flow-sinks mt8' },
        h('span', { class: 'label' }, 'Sinks '),
        sinks.map((s) => h('span', { class: `chip${s.in_tx ? ' flow-sink-tx' : ''}` },
          `${s.kind}${s.in_tx ? ' [in-tx]' : ''}${s.kind === 'Event/Outbox' && s.in_tx && !s.outbox_guarded ? ' [no-outbox]' : ''}${s.depth ? ` @hop${s.depth}` : ''}: ${s.symbol} (${s.path || ''}:${s.line || ''})`))) : null,
      (fl.async_consumers || []).length ? h('p', { class: 'small mt8' }, h('span', { class: 'label' }, 'Async consumers '), fl.async_consumers.map((c) => `${c.via}(${c.topic_or_event}) -> ${c.symbol} (${c.path}:${c.line})`).join('; ')) : null,
      (fl.downstream_repos || []).length ? h('p', { class: 'small mt8' }, h('span', { class: 'label' }, 'Downstream repos '), fl.downstream_repos.map((r) => `${r.repo}: ${r.caller_symbol} -> ${r.target_symbol}`).join('; ')) : null,
      (fl.siblings || []).length ? h('p', { class: 'small muted mt8' }, h('span', { class: 'label' }, 'Siblings '), fl.siblings.map((s) => `${s.label} (${s.symbol})`).join('; ')) : null,
      (fl.entity_siblings || []).length ? h('p', { class: 'small muted mt8' }, h('span', { class: 'label' }, 'Entity siblings '), fl.entity_siblings.map((s) => `${s.entity}: ${s.label} (${s.symbol})`).join('; ')) : null,
      (fl.delta || []).length ? h('p', { class: 'small mt8' }, h('span', { class: 'label' }, 'Base -> Head delta '), fl.delta.join('; ')) : null));
  }
  return out;
}

// Only the latest successful preview can authorize its own options in the UI.
function previewGuard() {
  let current, accepted;
  return {
    begin(key) { accepted = null; return current = {key}; },
    current(request) { return request === current; },
    accept(request) {
      if (request !== current) return false;
      accepted = request;
      return true;
    },
    ready(key) { return Boolean(accepted && accepted.key === key); },
  };
}

async function openPublish(d) {
  const guard = previewGuard();
  const publish = h('button',{class:'btn primary',disabled:true,title:isDemoMode()?'Disabled in demo mode (read-only)':null,onclick:async () => {
    if (isDemoMode() || d.identity.local || !guard.ready(min.value)) return;
    if (!confirm('Create a pending GitHub review for '+d.identity.repo+'#'+d.identity.pr+' at '+min.value+' and above?')) return;
    guard.begin(null);
    publish.disabled = min.disabled = true;
    await startJob(api('POST','/api/prs/'+encodeURIComponent(d.id)+'/publish',{minSeverity:min.value}),'Publish');
    min.disabled = false;
    if (publish.isConnected && location.hash.startsWith('#/publish/')) load();
  }},'Create pending review');
  const min = h('select', {'aria-label':'Minimum severity'}, ['P1', 'P2', 'P3', 'P4'].map((s) => h('option', { value: s, selected: s === 'P3' }, `${s} and above`)));
  const preview = h('div', {}, h('p', { class: 'muted' }, 'Loading preview…'));
  const load = async () => {
    const request = guard.begin(min.value);
    publish.disabled = true;
    put(preview,'Loading preview…');
    try {
      const r = await api('GET', `/api/prs/${encodeURIComponent(d.id)}/publish-preview?min=${min.value}`);
      if (!guard.current(request)) return;
      const nv = r.needs_verification || [];
      put(preview,
        h('p', {}, `${r.comments.length} inline comment(s), ${r.summary_only.length} in the summary${nv.length ? `, ${nv.length} in Needs verification` : ''}. It is created as a PENDING review: only you see it until you submit it on GitHub.`),
        nv.length ? h('div', { class: 'notice' }, h('strong', {}, `Needs verification (${nv.length} single-pass / unverified — posted in review body, not inline):`),
          nv.map((x) => h('div', { class: 'small' }, h('span', { class: 'mono' }, x.finding_id), ` [${x.severity}] ${x.title} (${x.trust_tier || 'SINGLE_PASS'} · ${x.state})`))) : null,
        r.omitted && r.omitted.length ? h('div', { class: 'notice' }, h('strong', {}, `Left out (${r.omitted.length}) — rejected before: `),
          r.omitted.map((o) => h('div', { class: 'small' }, h('span', { class: 'mono' }, o.finding_id), ` [${o.severity}] ${o.title} — ${o.rejected.reason}`))) : null,
        h('h3', {}, 'Review body'), h('pre', { class: 'log' }, r.body),
        ...r.comments.map((c) => [h('h3', { class: 'mono' }, `${c.path}:${c.line}`), h('pre', { class: 'log' }, c.body)]),
        (r.refactor_comments || []).length ? h('p', {}, `${r.refactor_comments.length} refactor suggestion(s) verified by tests go inline as GitHub suggestions; they are not findings.`) : null,
        ...(r.refactor_comments || []).map((c) => [h('h3', { class: 'mono' }, `${c.path}:${c.start_line ? `${c.start_line}-` : ''}${c.line}`), h('pre', { class: 'log' }, c.body)]),
      );
      if (guard.accept(request)) publish.disabled = false;
    } catch (err) {
      if (guard.current(request)) put(preview, h('div', { class: 'notice bad' }, err.message,
        h('button',{class:'btn',onclick:load},'Retry preview')));
    }
  };
  min.addEventListener('change', load);
  put($main, 
    h('a', { href: `#/pr/${d.id}` }, '← back'),
    h('h1', {}, `Publish ${d.identity.repo}#${d.identity.pr}`),
    h('div', { class: 'row' }, min,
      d.identity.local
        ? h('span', { class: 'muted small' }, 'Local review: preview only. Open a PR and review it to publish.')
        : publish),
    preview,
  );
  load();
}

// ---------- ticket view ----------
function handoffView(t) {
  if (!t || !t.handoff) return [];
  return section('Behavior handoff (handoff.md)',
    h('div', { class: 'row handoff-bar mb8' },
      h('span', { class: 'small muted' }, 'Generated contract for developer implementation / QA verification.'),
      h('button', { type: 'button', class: 'btn', onclick: () => copyText(t.handoff, 'Handoff copied') }, 'Copy handoff')),
    h('pre', { class: 'log' }, t.handoff));
}

// Read the saved requirements as-is. Only suppress the exact placeholder
// pair that splitGWT adds to single-sentence criteria. The raw table stays available.
function requirementsBrief(t) {
  const req = t.requirements;
  const items = req.items;
  const missing = t.stages?.spec?.missing_dimensions;
  const row = item => {
    const plain = plainCriterion(item);
    const quote = item.evidence?.quote;
    const source = item.evidence?.source || 'Source';
    const label = item.id + ' · ' + (quote ? source : 'No source quote');
    return h('li', {},
      item.kind === 'inferred' ? h('strong', {class:'spec-caution'}, 'Inferred') : null,
      h('div', {class:'spec-quote'}, item.then),
      !plain && item.given ? h('div', {}, h('span', {class:'muted'}, 'Context · '), item.given) : null,
      !plain && item.when ? h('div', {}, h('span', {class:'muted'}, 'When · '), item.when) : null,
      quote && quote !== item.then
        ? h('details', {class:'fold small'}, h('summary', {}, label), h('div', {class:'spec-quote'}, quote))
        : h('div', {class:'small muted'}, label),
      manualCheck([item]));
  };
  return h('section', {class:'requirements-brief'},
    h('h2', {}, 'What should happen · ' + items.length),
    t.state === 'LIGHTWEIGHT_READY'
      ? h('p', {class:'muted'}, 'Use these criteria to review the change. No formal approval recorded.')
      : h('p', {class:'notice'}, 'Saved requirements only. Check the run status before using them.'),
    req.note ? h('p', {class:'notice'}, req.note) : null,
    t.state === 'LIGHTWEIGHT_READY' ? testPlan(criterionLinks(items), [t.key, 'Unconfirmed requirements',
      t.requirements_version || 'Version unavailable'].filter(Boolean).join(' · ')) : null,
    h('ol', {}, items.slice(0, 6).map(row)),
    items.length > 6 ? h('details', {class:'fold'}, h('summary', {}, 'More requirements (' + (items.length - 6) + ')'),
      h('ol', {start:7}, items.slice(6).map(row))) : null,
    missing > 0 ? h('p', {class:'spec-caution'}, 'Topics to clarify · ' + missing,
      t.handoff ? '. See the developer and QA handoff.' : '') : null);
}

function ticketTitle(t) {
  const origin = t.stages.intake;
  const fromPR = origin?.intent === 'pr';
  if (!fromPR && !/^PASTE[A-F0-9]{24}-\d+$/.test(t.key)) return t.key;
  const heading = !t.spec && t.evidence?.match(/^#[ \t]+([^\r\n]{1,160})$/m)?.[1]?.trim();
  return heading || (fromPR ? 'Pull request requirements' : 'Pasted specification');
}

async function renderTicket(key, signal) {
  const job = activeJobFor('ticket', key);
  let t;
  try {
    t = await api('GET', `/api/tickets/${encodeURIComponent(key)}`, undefined, signal);
  } catch (err) {
    if (signal?.aborted) return;
    // A brand-new ticket has no run yet while its first job is running.
    if (job) return put($main, h('h1', {}, key), livePanel(job));
    throw err;
  }
  const extras = await ticketExtras(key).catch(() => []);
  if (signal?.aborted || (location.hash !== '#/ticket/' + encodeURIComponent(key) && location.hash !== '#/ticket/' + key)) return;
  const repo = repoSelect(true);
  const advance = (redo) => () => startJob(api('POST', `/api/tickets/${encodeURIComponent(key)}/advance`, { repo: repo.value || undefined, redo }), 'Ticket');
  const s = t.spec;
  const title = ticketTitle(t);
  const fromPR = t.stages.intake?.intent === 'pr';
  const light = t.state === 'LIGHTWEIGHT_READY';
  put($main,
    h('a', { href: '#/tickets', class: 'small' }, '← Tickets'),
    h('h1', {class:'ticket-title'}, title),
    h('div', { class: 'row' }, statusBadge(t.state),
      s ? h('span', {class:'muted'}, s.clean ? 'No open rule gaps or conflicts' : 'Check the assumptions and open questions') : null),
    fromPR ? h('p', {class:'muted'}, 'Based on the author’s description and related material from ',
      String(t.stages.intake.source).replace(/^github-pr:/, ''), '. Confirm the intent with the owner.') : null,
    job ? livePanel(job) : null,
    s ? specDecision(key, t) : t.requirements?.items?.length ? requirementsBrief(t)
      : h('p', {class:'notice'}, t.state === 'REQUIREMENTS_UNAVAILABLE'
        ? 'Could not read the saved requirements. Check the original text and stage history.'
        : 'No requirements available yet. Check the input and stage history.'),
    h('div', { class: 'panel' },
      h('div', { class: 'row' }, h('span', { class: 'label' }, 'Pipeline'), repo,
        h('button', { class: 'btn primary', onclick: advance() }, 'Continue'),
        h('button', { class: 'btn', onclick: advance('spec') }, 'Rebuild spec'),
        h('button', { class: 'btn', onclick: advance('analysis') }, 'Redo analysis')),
      h('p', { class: 'small muted' }, light
        ? 'You can read and use these criteria now. Decision tables and approval require a formal spec.'
        : 'A formal spec needs approval before repository analysis.')),
    t.analysis ? analysisView(t.analysis, s) : [],
    t.evidence ? h('details', {class:'panel fold'}, h('summary', {}, 'Original ticket text (untrusted)'),
      h('pre', {class:'log'}, t.evidence)) : null,
    t.handoff ? h('details', {class:'panel fold'}, h('summary', {}, 'Developer and QA handoff'), handoffView(t)) : null,
    s ? specTables(s) : null,
    t.requirements ? h('details', {class:'panel fold'}, h('summary', {}, 'Extracted requirements and quotes'), requirementsTable(t.requirements)) : null,
    h('details', {class:'panel fold'}, h('summary', {}, 'Run details and model usage'),
      h('p', {class:'ticket-title'}, key),
      h('p', {}, `Model calls ${t.usage.calls} · ${fmtNum(t.usage.input_tokens)} input tokens`), extras),
    h('details', { class: 'panel fold' }, h('summary', {}, 'Stage history (' + Object.keys(t.stages).length + ')'), h('table', {}, h('tbody', {}, Object.entries(t.stages).map(([name, st]) => h('tr', {}, h('td', {}, name), h('td', {}, statusBadge(st.status)), h('td', { class: 'small muted' }, fmtTime(st.at))))))),
  );
}

function specTables(s) {
  return h('details', {class:'panel fold'}, h('summary', {}, 'Decision tables, scenarios and review items'), specView(s));
}

function specLabel(label) {
  return String(label).replace(/_/g, ' ');
}

// Pair scenarios by their saved IDs within the feature. Matching a value
// by itself would lose other inputs, and scenario order can differ.
function boundaryExamples(features) {
  const pairs = [];
  for (const f of features) {
    if (!f.boundaries?.length) continue;
    const scenarios = new Map(f.scenarios.map(s => [s.id, s]));
    const rules = new Map(f.decision_table.map(r => [r.rule, r]));
    const units = new Map(f.variables.map(v => [v.id, v.unit]));
    const value = (id, v) => units.get(id) && v !== '(missing)' ? v + ' ' + units.get(id) : v;
    const side = (id, variable) => {
      const sc = scenarios.get(id);
      if (!sc || sc.values?.[variable] == null) return h('div', {class:'spec-caution'}, 'Example unavailable');
      const matches = sc.rules.map(r => rules.get(r));
      // Compatible overlapping rules can have different prose. Use structured
      // fields only for the exact recorded outcome, never the first rule by default.
      const match = matches.find(r => r && Object.entries(r.results).map(([k,v]) => k + '=' + v).join(', ') === sc.expected);
      const gap = sc.kind === 'gap';
      const conflict = sc.kind === 'conflict' || sc.kind === 'contradiction';
      const inferred = matches.some(r => r?.label === 'INFERRED');
      const sourced = sc.kind === 'rule' && match?.quote && match.acs?.length && matches.every(r => r?.label === 'CONFIRMED');
      const label = gap ? 'No rule' : conflict ? 'Conflicting rules' : inferred ? 'Inferred'
        : sourced ? 'Rule linked to ' + match.acs.join(', ') : 'Check the source';
      return h('div', {class:'spec-side'},
        h('strong', {}, value(variable, sc.values[variable])),
        Object.entries(sc.values).filter(([k]) => k !== variable).map(([k,v]) =>
          h('div', {}, specLabel(k), ' · ', value(k,v))),
        h('div', {class:sourced ? 'muted' : 'spec-caution'}, label),
        sc.kind === 'rule' && match ? Object.entries(match.results).map(([k,v]) =>
          h('div', {}, specLabel(k), ' · ', h('strong', {}, v))) : gap ? null : h('div', {}, sc.expected),
        h('div', {class:'small muted'}, [sc.id, ...sc.rules].join(' · ')));
    };
    for (const b of f.boundaries) {
      const [left, right] = b.scenarios;
      pairs.push(h('div', {class:'spec-pair'},
        h('h4', {}, specLabel(f.name), ' · ', specLabel(b.variable)),
        h('div', {class:'spec-sides'}, side(left, b.variable), side(right, b.variable))));
    }
  }
  if (!pairs.length) return null;
  return h('section', {class:'spec-examples'},
    h('h3', {}, 'Boundary examples'),
    h('p', {class:'muted'}, 'What should happen on each side of the limit? The examples show expectations only.'),
    pairs.slice(0, 2),
    pairs.length > 2 ? h('details', {class:'fold'}, h('summary', {}, 'More comparisons (' + (pairs.length - 2) + ')'), pairs.slice(2)) : null);
}

// A decision-table example is a draft. A rule label alone cannot establish
// that the related criteria have a source, or that the SPEC was approved.
function scenarioDrafts(key, ticket) {
  const spec = ticket.spec;
  const rows = spec.features.flatMap(f => (f.scenarios || []).map(sc => ({ f, sc })));
  if (!rows.length) return null;
  const text = v => typeof v === 'string' && v.trim();
  const literal = value => JSON.stringify(value).replace(/[\u0085\u2028\u2029]/g, c =>
    '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const unique = (list, field, id) => {
    const matches = list.filter(x => x[field] === id);
    return matches.length === 1 && matches[0];
  };
  const counts = new Map();
  for (const { sc } of rows) counts.set(sc.id, (counts.get(sc.id) || 0) + 1);
  function describe({ f, sc }) {
    const stop = (reason, group = 'Check source') => ({ reason, group });
    if (sc.kind === 'gap') return stop('No expected result. Ask the owner to define the missing rule.', 'Missing outcome');
    if (sc.kind === 'conflict') return stop('Rules conflict. Resolve the expected result before writing a test.', 'Conflicts');
    if (!/^[a-f0-9]{64}$/.test(ticket.spec_version || '')) return stop('Reload a versioned SPEC to draft this test.');
    if (sc.kind !== 'rule' || !/^S\d+$/.test(sc.id) || counts.get(sc.id) !== 1 ||
        !/^F\d+$/.test(f.id) || f.id !== sc.feature || !unique(spec.features, 'id', f.id) ||
        !Array.isArray(sc.rules) || sc.rules.length !== 1 || !/^R\d+$/.test(sc.rules[0])) {
      return stop('Check the scenario and rule links in the decision table.');
    }
    const rule = unique(f.decision_table, 'rule', sc.rules[0]);
    if (!rule || rule.label !== 'CONFIRMED' || !text(rule.quote)) {
      return stop('Check the source of this rule. An inferred or unverified rule needs confirmation.', 'Check rule');
    }
    if (!Array.isArray(rule.acs) || !rule.acs.length || rule.acs.some(id => {
      const ac = unique(spec.requirement_items || [], 'id', id);
      return !/^AC\d+$/.test(id) || !ac || !['acceptance','constraint','edge-case'].includes(ac.kind) || !text(ac.evidence?.quote);
    })) return stop('Confirm the linked acceptance criteria and their sources first.', 'Check criteria');
    const names = (f.variables || []).map(v => v.id);
    if (!names.length || names.length !== new Set(names).size || names.length !== Object.keys(sc.values || {}).length ||
        !names.every(n => text(n) && Object.hasOwn(sc.values, n) &&
          (text(sc.values[n]) || typeof sc.values[n] === 'boolean' || Number.isFinite(sc.values[n]))) ||
        !text(f.name) || !text(sc.expected) || /^(UNSPECIFIED|CONFLICT)$/i.test(sc.expected.trim())) {
      return stop('Check the inputs and expected result in the saved SPEC.');
    }
    const draft = [
      '# Draft only · No test has run',
      '# ' + literal(key) + ' · SPEC ' + ticket.spec_version,
      '# ' + f.id + ' · ' + rule.rule + ' · ' + rule.acs.join(', '),
      'Feature: ' + literal(f.name),
      '  Scenario: ' + sc.id + (sc.boundary ? ' · Boundary' : ''),
      ...names.map((n, i) => '    ' + (i ? 'And' : 'Given') + ' ' + literal(n) + ' is ' + literal(sc.values[n])),
      '    When the rule is evaluated',
      '    Then the expected result is ' + literal(sc.expected),
    ].join('\n');
    function worksheet() {
      return [
        'UAT worksheet · ' + literal(f.name) + ' · ' + sc.id + (sc.boundary ? ' · Boundary' : ''),
        'Ticket · ' + literal(key) + ' · SPEC ' + ticket.spec_version,
        'Source · ' + f.id + ' · ' + rule.rule + ' · ' + rule.acs.join(', '),
        'Rule · ' + literal(rule.quote),
        '',
        'Before testing',
        'Tester and date · ___',
        'Build and environment · ___',
        ...names.map(n => literal(n) + ' = ' + literal(sc.values[n])),
        '',
        'Action · Describe the steps or request you used · ___',
        'Expected · ' + literal(sc.expected),
        'Observed · ___',
        'Evidence · Link a redacted report or screenshot · ___',
        'Decision · Pending (record pass, fail or blocked and why) · ___',
      ].join('\n');
    }
    return { draft, quote: rule.quote, worksheet, group: 'Drafts' };
  }
  const examples = rows.map(describe);
  const available = examples.filter(row => row.draft).length;
  const output = h('div', { class: 'scenario-preview', 'aria-live': 'polite' });
  const picker = h('select', { 'aria-label': 'Scenario example', onchange: show });
  // Keep original row indices even when IDs are ambiguous across features.
  const all = rows.map((_, i) => i);
  const groups = new Map([['All', all]]);
  examples.forEach(({ group }, i) => {
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(i);
  });
  function filter(indices) {
    const current = Number(picker.value);
    put(picker, indices.map(i => {
      const { f, sc } = rows[i];
      return h('option', { value: String(i) }, sc.id, ' · ', examples[i].draft ? 'Draft' : examples[i].group,
        ' · ', specLabel(f.name), sc.boundary ? ' · Boundary' : '');
    }));
    picker.value = String(indices.includes(current) ? current : indices[0]);
    show();
  }
  const filters = groups.size > 2 ? h('fieldset', { class: 'scenario-filters' },
    h('legend', {}, 'Show scenarios by first check needed'),
    Array.from(groups, ([label, indices]) => h('label', {},
      h('input', { type: 'radio', name: 'scenario-filter', value: label, checked: indices === all,
        onchange: () => filter(indices) }), label + ' (' + indices.length + ')'))) : null;
  function show() {
    const { reason, draft, quote, worksheet } = examples[Number(picker.value)];
    if (reason) return put(output, h('p', { class: 'notice' }, reason));
    const sheet = worksheet();
    put(output, h('p', {}, h('strong', {}, 'Rule source · '), quote),
      h('pre', { class: 'code' }, draft),
      h('button', { type: 'button', class: 'btn', onclick: () => copyText(draft, 'Scenario draft copied') }, 'Copy Gherkin draft'),
      h('details', { class: 'uat-sheet' },
        h('summary', {}, 'UAT worksheet · Record a manual test'),
        h('p', { class: 'muted small' }, 'Copy and complete outside ARW. No test has run. Keep private data out of the report.'),
        h('pre', { class: 'code' }, sheet),
        h('button', { type: 'button', class: 'btn', onclick: () => copyText(sheet, 'UAT worksheet copied') }, 'Copy UAT worksheet')));
  }
  filter(all);
  return h('details', { class: 'panel fold scenario-drafts' },
    h('summary', {}, 'Scenario examples · ' + available + ' drafts · ' + (rows.length - available) + ' to check'),
    h('p', { class: 'muted' }, 'Choose a case to check its inputs and expected result. Confirm the action and units before testing.'),
    filters, picker, output);
}


function refinementPanel(key, ticket) {
  const spec = ticket.spec;
  if (!spec.questions?.length) return null;
  function index(rows) {
    const byId = new Map();
    for (const row of rows || []) {
      if (typeof row?.id === 'string' && row.id.trim()) byId.set(row.id, byId.has(row.id) ? null : row);
    }
    return byId;
  }
  const questions = index(spec.questions), items = index(spec.review_items);
  const criteria = index(spec.requirement_items), features = index(spec.features);
  const scenarios = new Map();
  for (const feature of spec.features) scenarios.set(feature.id, index(feature.scenarios));
  function resolve(ids, lookup) {
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) return [];
    const rows = ids.map(lookup);
    return rows.every(Boolean) ? rows : [];
  }
  function decision(q) {
    const feature = features.get(q.feature), item = items.get(q.item);
    const kind = q.kind === 'gap' ? 'gap' : q.kind === 'contradiction' ? 'conflict' : null;
    const linked = kind && feature && questions.get(q.id) === q && item &&
      item.feature === q.feature && item.kind === q.kind;
    const acs = resolve(linked && item.acs, id => criteria.get(id)).map(ac =>
      ac.id + (ac.kind === 'inferred' ? ' · Inferred' : '') + ' · ' + (ac.then || 'Expected result unavailable'));
    const examples = resolve(linked && item.scenarios, id => {
      const row = scenarios.get(q.feature).get(id);
      return row?.feature === q.feature && row.kind === kind && row;
    }).map(row => {
      const inputs = Object.entries(row.values || {}).map(([name, value]) =>
        specLabel(name) + ' = ' + JSON.stringify(value));
      return row.id + ' · ' + (inputs.join(', ') || 'Inputs unavailable');
    });
    const title = [q.id, feature ? specLabel(feature.name) : q.feature, q.kind].join(' · ');
    const next = kind === 'gap' ? 'Specify the expected result.' : kind === 'conflict'
      ? 'Decide which rule applies and why.' : 'Clarify the intended behavior.';
    const group = (heading, rows, empty) => rows.length
      ? h('div', {}, h('strong', {}, heading), h('ul', {}, rows.map(row => h('li', {}, row))))
      : h('p', { class: 'small muted' }, empty);
    const noAC = 'No verified criterion link in this SPEC.';
    const noScenario = 'No verified scenario link in this SPEC.';
    const copy = () => copyText([key + ' · SPEC ' + (ticket.spec_version || 'version unavailable'),
      title, q.text, next, '', 'Related criteria', ...(acs.length ? acs : [noAC]),
      '', 'Scenario inputs', ...(examples.length ? examples : [noScenario]),
      '', 'Decision and reason:', 'Source or owner:'].join('\n'), 'Question copied');
    return h('details', { class: 'refinement-question' },
      h('summary', {}, h('span', { class: 'small muted' }, title), h('strong', {}, q.text)),
      h('div', { class: 'refinement-context' },
        h('p', {}, next),
        group('Related criteria', acs, noAC),
        group('Scenario inputs', examples, noScenario),
        h('button', { type: 'button', class: 'btn', onclick: copy, 'aria-label': 'Copy question ' + q.id }, 'Copy question')));
  }
  return h('section', { class: 'panel refinement' },
    h('h2', {}, 'Open questions · ' + spec.questions.length),
    h('p', { class: 'muted' }, 'Check the linked examples with the owner before approving this SPEC.'),
    spec.questions.map(decision));
}


// Use the requirements captured in this SPEC. Separately extracted items
// below the pipeline may belong to a newer intake.
function specDecision(key, t) {
  const s = t.spec;
  const items = s.requirement_items || [];
  const source = item => {
    const quote = item.evidence?.quote;
    return h('li', {},
      h('div', { class: 'small muted' }, item.id, item.kind === 'inferred' ? ' · Inferred' : '', quote ? ' · ' + (item.evidence.source || 'Source') : ' · No source quote'),
      quote ? h('div', { class: 'spec-quote' }, quote) : null,
      item.then && item.then !== quote ? h('div', {}, h('strong', {}, 'Expected result · '), item.then) : null,
      manualCheck([item]));
  };
  const assumptions = s.features.flatMap(f => f.decision_table.filter(r => r.label === 'INFERRED').map(r =>
    h('li', {}, h('strong', {}, specLabel(f.name) + ' · ' + r.rule),
      h('div', {}, h('strong', {}, 'When '), Object.entries(r.conditions).map(([k, v]) => specLabel(k) + ' = ' + v.join(' or ')).join(' and ')),
      h('div', {}, h('strong', {}, 'Then '), Object.entries(r.results).map(([k, v]) => specLabel(k) + ' = ' + v).join(', ')))));
  return h('div', { class: 'spec-decision' },
    refinementPanel(key, t),
    scenarioDrafts(key, t),
    h('section', { class: 'panel' },
      h('h2', {}, 'What the requirements say'),
      testPlan(criterionLinks(items, s.review_items),
        [key, 'SPEC', t.spec_version || 'Version unavailable', 'Check the decision before use'].join(' · '), Boolean(s.review_items)),
      items.length ? [h('ul', { class: 'spec-sources' }, items.slice(0, 6).map(source)),
        items.length > 6 ? h('details', {class:'fold'}, h('summary', {}, 'More sources (' + (items.length - 6) + ')'),
          h('ul', {class:'spec-sources'}, items.slice(6).map(source))) : null]
        : h('p', { class: 'notice' }, 'No requirement items in this SPEC. Check the original evidence before deciding.'),
      boundaryExamples(s.features),
      assumptions.length ? h('div', {}, h('h3', {}, 'Inferred rules · ' + assumptions.length),
        h('p', { class: 'small muted' }, 'Check these assumptions against the intended behavior.'),
        h('ul', {}, assumptions)) : null,
      s.warnings.length ? h('div', { class: 'notice' }, s.warnings.join(' · ')) : null),
    specGate(key, t));
}

function specGate(key, t) {
  const g = t.gates.SPEC || { decision: 'NOT_RECORDED' };
  const link = h('input', { type: 'text', placeholder: 'Optional reviewer link: owner/repo#123', value: g.for_pr || '' });
  const note = h('textarea', { class: 'wide', placeholder: 'Rejection note: what is wrong or missing. It is sent to the model to rebuild the spec.' });
  const problem = h('div', { class: 'notice', role: 'alert', hidden: true });
  const decide = (decision) => async () => {
    if (!t.spec_version) return toast('Reload to read the current SPEC before deciding.');
    if (decision === 'rejected' && !note.value.trim()) return toast('Write what is wrong first: the note drives the rebuild.');
    if (!confirm(`${decision === 'approved' ? 'Approve' : 'Reject'} the requirements for ${key}? ${decision === 'approved' ? 'Approval applies to this version.' : 'A model will rebuild them using your note.'}`)) return;
    try {
      await api('POST', `/api/tickets/${encodeURIComponent(key)}/gate`, { gate: 'SPEC', expected: t.spec_version, decision, note: note.value, for_pr: link.value.trim() });
      toast(`SPEC ${decision}`);
      if (decision === 'rejected') startJob(api('POST', `/api/tickets/${encodeURIComponent(key)}/advance`, {}), 'Spec rebuild');
      else render();
    } catch (err) {
      problem.hidden = false;
      put(problem, err.message, ' ', h('a', { href: '#/ticket/' + encodeURIComponent(key), target: '_blank', rel: 'noopener' },
        'Open the current SPEC in a new tab'), '. Your draft stays here.');
    }
  };
  return h('div', { class: 'panel' },
    h('div', { class: 'row' }, h('span', { class: 'label' }, 'Requirements decision'), statusBadge(g.decision, !g.valid),
      g.decision !== 'NOT_RECORDED' ? h('span', { class: 'small muted' }, `${g.by || ''} ${fmtTime(g.at)}${g.valid ? '' : ' — not bound to the current spec'}`) : null),
    g.note ? h('p', { class: 'small' }, h('span', { class: 'label' }, 'Last note '), g.note) : null,
    h('label', { class: 'field' }, 'Reviewer PR link (optional)', link),
    note, problem,
    h('div', { class: 'row mt8' }, h('button', { class: 'btn primary', onclick: decide('approved') }, 'Approve spec'), h('button', { class: 'btn danger', onclick: decide('rejected') }, 'Reject and rebuild'),
      prReviewAfterIntent(t, g)));
}

// A ticket derived from a PR: once its intent is confirmed, review that PR.
function prReviewAfterIntent(t, g) {
  const m = t.stages.intake && t.stages.intake.intent === 'pr' && String(t.stages.intake.source).match(/^github-pr:([\w.-]+\/[\w.-]+)#(\d+)$/);
  if (!m) return null;
  const ready = g.decision === 'approved' && g.valid;
  return h('button', {
    class: 'btn',
    disabled: !ready,
    title: ready ? '' : 'Approve the spec first: the review grades the PR against the confirmed intent',
    onclick: () => startJob(api('POST', '/api/reviews', { repo: m[1], pr: Number(m[2]), refresh: true }), 'Review'),
  }, `Review ${m[1]}#${m[2]} with this spec`);
}

function specView(s) {
  const st = s.stats;
  const out = [
    h('h2', {}, 'Spec'),
    h('div', { class: 'stats' }, stat(st.rules, 'rules'), stat(st.combinations, 'combinations checked'), stat(st.scenarios, 'scenarios'), stat(st.items, 'review items'),
      stat(st.gaps, 'gaps'), stat(st.contradictions, 'contradictions'), stat(st.inferred_rules, 'inferred rules')),
  ];
  for (const f of s.features) {
    const vars = f.variables.map((v) => v.id);
    const outs = f.outcomes.map((o) => o.id);
    out.push(
      h('h3', {}, `${f.id} — ${f.name} `, h('span', { class: `badge ${f.nature === 'technical' ? '' : 'ok'}`, title: f.nature === 'technical' ? 'A contract of the code: a field or setting, its default, limits, errors, compatibility' : 'What users or the business care about' }, f.nature || 'business')),
      h('p', { class: 'small muted' }, `${f.combinations} value combinations checked exhaustively · scenarios ${f.mode} · ${f.gaps} uncovered combinations`),
      h('div', { class: 'label' }, 'Input matrix'),
      table(['Variable', 'Type', 'Class', 'Validity', 'Range / value', 'Example'], f.variables.flatMap((v) => v.classes.map((c) => [v.id, `${v.type}${v.unit ? ` (${v.unit})` : ''}`, c.label, statusBadge(c.validity === 'valid' ? 'valid' : 'INVALID'), h('code', {}, c.range), c.example]))),
      h('div', { class: 'label mt12' }, 'Decision table'),
      table(['Rule', ...vars, ...outs.map((o) => `→ ${o}`), 'AC', 'Label'], f.decision_table.map((r) => [h('strong', {}, r.rule), ...vars.map((v) => r.conditions[v].join(', ')), ...outs.map((o) => h('strong', {}, r.results[o])), r.acs.join(', '), statusBadge(r.label)])),
      h('div', { class: 'label mt12' }, 'Scenarios'),
      table(['ID', ...vars, 'Expected', 'Rule'], f.scenarios.map((sc) => [sc.boundary ? h('span', {}, sc.id, ' ', h('span', { class: 'badge warn' }, 'boundary')) : sc.id, ...vars.map((v) => h('code', {}, sc.values[v])), sc.kind === 'rule' ? sc.expected : h('span', { class: 'badge bad' }, sc.expected), sc.rules.join(', ') || '—'])),
    );
  }
  out.push(h('h3', {}, 'Review items'), table(['ID', 'Kind', 'Risk', 'Label', 'Item'], s.review_items.map((i) => [h('strong', {}, i.id), i.kind, i.risk !== 'normal' ? h('span', { class: 'badge warn' }, i.risk) : 'normal', statusBadge(i.label), i.text])));
  return out;
}

// Keep one set of rows for filters and expanded evidence. Narrow views
// repeat each column name visually while retaining the table for readers.
function readingTable(name, cols, rows, layout = '') {
  return h('table', {class:'reading-table ' + layout, role:'table', 'aria-label':name},
    h('thead', {role:'rowgroup'}, h('tr', {role:'row'}, cols.map(c =>
      h('th', {role:'columnheader', scope:'col'}, c)))),
    h('tbody', {role:'rowgroup'}, rows.map(row => h('tr', {role:'row'}, row.map((value, i) =>
      h('td', {role:'cell', 'data-field':cols[i]}, value))))));
}

function table(cols, rows) {
  return h('table', {}, h('thead', {}, h('tr', {}, cols.map((c) => h('th', {}, c)))), h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, c))))));
}

function requirementsTable(req) {
  return [
    h('p', { class: 'small muted' }, `extraction ${req.extraction || 'unknown'} · sources ${Array.isArray(req.sources) ? req.sources.join(', ') : 'unknown'}`),
    req.note ? h('div', { class: 'notice' }, req.note) : null,
    table(['ID', 'Kind', 'Risk', 'Given', 'When', 'Then', 'Quote'], req.items.map((i) => [i.id, i.kind, i.risk, i.given, i.when, i.then, h('span', { class: 'small muted' }, i.evidence?.quote || 'No source quote')])),
  ];
}

function analysisView(a, s) {
  const items = new Map(((s && s.review_items) || []).map((i) => [i.id, i]));
  const statusCls = { matches: 'ok', differs: 'bad', not_implemented: 'warn', unknown: 'warn' };
  return [
    h('h2', {}, 'Analysis against the repository'),
    table(['Item', 'Expected', 'Current behaviour', 'Status', 'Label'], a.items.map((x) => [h('strong', {}, x.item), (items.get(x.item) || {}).expected || '', x.current, h('span', { class: `badge ${statusCls[x.status]}` }, x.status), statusBadge(x.label)])),
    a.questions.length ? [h('h3', {}, 'Questions'), h('ul', {}, a.questions.map((q) => h('li', {}, h('strong', {}, q.id), ` ${q.question} `, h('span', { class: 'muted' }, `— ${q.why}`))))] : [],
    h('h3', {}, 'Impacted'),
    h('ul', {}, a.impacted.map((x) => h('li', {}, h('code', {}, x.path), x.symbol ? ` (${x.symbol})` : '', ' ', statusBadge(x.label), ` ${x.reason}`))),
    a.options.length ? [h('h3', {}, 'Options'), h('ul', {}, a.options.map((o) => h('li', {}, h('strong', {}, o.name), ` — ${o.summary} `, h('span', { class: 'muted' }, `Trade-offs: ${o.tradeoffs}`))))] : [],
    h('h3', {}, 'Acceptance tests'),
    h('ul', {}, a.acceptance_tests.map((x) => h('li', {}, h('strong', {}, x.item), ` ${x.test}`, x.existing_test ? h('span', { class: 'muted small' }, ` (existing: ${x.existing_test})`) : ''))),
  ];
}

// ---------- forms ----------
function repoSelect(optional) {
  return h('select', { 'aria-label': 'repository' },
    optional ? h('option', { value: '' }, '(no repository)') : null,
    state.config.repos.map((r) => h('option', { value: r }, r)));
}

function reviewLimitSummary(limits, batch) {
  const show = value => !Number.isSafeInteger(value) || value < 0 ? 'unknown'
    : value === 0 ? 'uncapped' : fmtNum(value);
  const calls = show(limits?.calls), input = show(limits?.input);
  const unknown = calls === 'unknown' || input === 'unknown';
  return h('div', { class: 'small' },
    h('strong', {}, batch ? 'Limits per PR' : 'Review limits'),
    ' · Calls ' + calls + ' · Input tokens ' + input,
    h('div', { class: 'muted' }, 'Settings snapshot. ',
      unknown ? 'Check unknown limits in Settings before starting.' :
        limits.input ? 'Input checks use estimates. Actual usage can exceed the limit.' :
          'No input token limit is configured.'));
}

function reviewScope(raw, local) {
  const numbers = [...new Set(raw.split(/[\s,]+/).filter(Boolean).map(Number))];
  const batch = !local && numbers.length > 1;
  return { numbers, batch };
}

const REPOSITORY_REVIEWS = '/api/repository-reviews';

function repositoryForm() {
  if (!state.config.repos.length) return h('p',{class:'notice'},
    h('a',{href:'#/settings/workspace'},'Add a local checkout'), ' to preview it here. You can also run ',
    h('code',{},'arw review --all-source --local <dir> --dry-run'), ' in a terminal.');
  const repo = repoSelect(false);
  const head = h('input',{type:'text',value:'HEAD',required:true,maxlength:256});
  const exclude = h('textarea',{rows:3,placeholder:'vendor/\nfixtures/private.json',spellcheck:false});
  const evidence = h('select',{},
    h('option',{value:'literal'},'Exact line and quote (default)'),
    h('option',{value:'quote'},'Correct line numbers for unique quotes (experimental)'),
    h('option',{value:'id'},'Select a line ID (experimental)'));
  const submit = h('button',{type:'submit',class:'btn primary'},'Preview scope');
  return h('form',{class:'stack panel',onsubmit:async e => {
    e.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      await startJob(api('POST',REPOSITORY_REVIEWS+'/preview',{
        repo:repo.value, head:head.value.trim(), exclude:exclude.value.split('\n').map(s=>s.trim()).filter(Boolean),
        evidenceMode:evidence.value,
      }),'Repository preview');
    } finally { submit.disabled = false; }
  }},
  h('div',{class:'mode-grid'},h('label',{class:'field'},'Repository',repo),h('label',{class:'field'},'Local branch, tag or commit',head)),
  h('label',{class:'field'},'Source evidence',evidence),
  h('label',{class:'field'},'Exclude files or directories (optional)',exclude),
  h('div',{class:'muted small'},'One exact path per line, relative to the repository root. Use forward slashes. No wildcards.'),
  h('div',{class:'row'},submit,h('span',{class:'small muted'},'Reads local Git objects only. No model calls.')));
}

// Compare saved metadata only. The launch form remains bound to the current preview.
function scopeComparison(before, current) {
  const invalid = () => { throw Error('Incomplete preview data. Generate both previews again.'); };
  const count = n=>Number.isSafeInteger(n) && n>=0;
  function inventory(doc) {
    const c = doc.coverage;
    if (doc.kind!=='repository' || doc.status!=='PLANNED' || !Array.isArray(doc.files) ||
        !c || doc.files.length!==c.tracked || !count(c.units) || doc.minimum_calls!==c.units ||
        !count(c.test_pairs) || !count(c.paired_in_unit) || c.paired_in_unit>c.test_pairs) invalid();
    const map = new Map();
    let eligible=0, excluded=0, bytes=0;
    for (const f of doc.files) {
      if (!f || !f.path || typeof f.path!=='string' || map.has(f.path)) invalid();
      if (f.state==='included') {
        if (!count(f.bytes)) invalid();
        eligible++;
        bytes+=f.bytes;
      } else if (f.state==='excluded') excluded++;
      else if (f.state!=='gap') invalid();
      map.set(f.path,f);
    }
    if (eligible!==c.eligible || excluded!==c.excluded || bytes!==c.source_bytes ||
        map.size-eligible-excluded!==c.withheld) invalid();
    return map;
  }
  if (!['literal','quote','id'].includes(before.evidence_mode??'literal') ||
      !before.project || before.project!==current.project || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(before.sha) ||
      before.sha!==current.sha || (before.evidence_mode??'literal')!==(current.evidence_mode??'literal'))
    throw Error('Choose a preview of the same repository, commit and evidence mode.');
  const old = inventory(before), files = inventory(current);
  if (old.size!==files.size) invalid();
  const describe = f=>(f.state==='gap'?'withheld':f.state)+(f.reason?' ('+f.reason+')':'');
  const changed=[];
  let left=0, entered=0, hidden=0;
  for (const [path,file] of files) {
    const prior=old.get(path);
    if (!prior || prior.bytes!==file.bytes) invalid();
    if (prior.state===file.state && prior.reason===file.reason) continue;
    if (prior.state==='included' && file.state!=='included') left++;
    if (prior.state!=='included' && file.state==='included') entered++;
    if (prior.state==='gap' && file.state==='excluded') hidden++;
    changed.push({path,state:file.state,reason:describe(prior)+' → '+describe(file)});
  }
  const a=before.coverage, b=current.coverage;
  const metric=(name,key)=>h('div',{},name+' · '+fmtNum(a[key])+' → '+fmtNum(b[key]));
  return h('div',{class:'stack'},h('strong',{},'Reference → current preview'),
    metric('Minimum initial calls','units'),metric('Eligible source bytes','source_bytes'),
    metric('Eligible files','eligible'),metric('Withheld files','withheld'),
    metric('Test name matches','test_pairs'),metric('Matches in the same unit','paired_in_unit'),
    h('p',{class:'small'},'Initial calls exclude retries and assessments. File counts describe planned scope only.'),
    h('div',{class:left||hidden?'notice':'small'},fmtNum(left)+' left scope · '+fmtNum(entered)+' entered scope · '+
      fmtNum(hidden)+' withheld → excluded. Excluded files remain unchecked.'),
    changed.length ? repositoryInventory({files:changed},true) : h('p',{},'No file status changes.'));
}

function comparePreviews(doc,signal) {
  const input=h('input',{type:'text',required:true,placeholder:'Preview URL or ID','aria-label':'Reference preview URL or ID'});
  const submit=h('button',{type:'submit',class:'btn'},'Compare scopes');
  const message=h('div',{role:'status'}), result=h('div',{});
  input.addEventListener('input',()=>{ put(message); put(result); });
  return h('details',{class:'panel fold'},h('summary',{},'Compare with another preview'),
    h('p',{class:'small'},'Preview the same commit with different exclusions. Paste its link here to compare without starting a review. Start always uses the current preview.'),
    h('form',{class:'stack',onsubmit:async e=>{
      e.preventDefault();
      if (submit.disabled) return;
      const match=/^(?:.*#\/repository\/preview\/)?([a-f0-9]{32})$/.exec(input.value.trim());
      put(result);
      if (!match || match[1]===doc.id) return put(message,'Enter a different preview URL or ID.');
      input.readOnly=submit.disabled=true;
      put(message,'Loading reference preview…');
      try {
        const ref=await api('GET',REPOSITORY_REVIEWS+'/preview/'+match[1],undefined,signal);
        if (ref.id!==match[1]) throw Error('Reference preview changed. Try again.');
        put(result,scopeComparison(ref,doc));
        put(message,'Comparison ready.');
      } catch (err) { put(message,err.message); }
      finally { input.readOnly=submit.disabled=false; }
    }},h('label',{class:'field'},'Reference preview',input),h('div',{},submit)),message,result);
}

// Count jobs in this saved report, not files or claims. One assessment
// covers all findings from its unit. A continuation revalidates the snapshot.
function repositoryPending(doc) {
  const count=(n,label)=>fmtNum(n)+' '+label+(n===1?'':'s');
  const ranges=doc.checks.filter(c=>c.verdict==='not_answered');
  const claims=doc.findings.filter(f=>!f.assessment);
  const reviews=new Set(ranges.map(c=>c.unit)).size;
  const assessments=new Set(claims.map(f=>f.id.split('-')[0])).size;
  const jobs=reviews+assessments;
  const uncertain=doc.checks.filter(c=>c.verdict==='cannot_determine').length;
  const undecided=doc.findings.filter(f=>f.assessment?.verdict==='cannot_determine').length;
  const manual=uncertain || undecided ? h('p',{class:'notice'},
    jobs ? '' : 'No pending jobs. ',count(uncertain,'range')+' and '+count(undecided,'assessment')+
    ' marked cannot determine. Check these manually. Continuing does not repeat answered work.') : null;
  const summary=jobs ? h('div',{class:'stack'},
    h('strong',{},count(jobs,'pending job')+' in this report'),
    h('div',{},count(reviews,'review job')+' · '+count(ranges.length,'unanswered range')),
    h('div',{},count(assessments,'assessment job')+' · '+count(claims.length,'pending finding')),
    h('div',{class:'small'},'Each pending job needs at least one call. The snapshot is checked again before work resumes.'),
    manual) : manual;
  return {jobs,summary};
}

function repositoryStart(doc, preview) {
  const pending = preview ? null : repositoryPending(doc);
  if (preview && !doc.coverage.eligible) return h('p',{class:'notice'},'No eligible text to send. Change the scope and preview again.');
  if (pending && !pending.jobs) return pending.summary;
  if (!doc.project) return h('div',{class:'notice'},pending?.summary,'Continue this local review from the CLI with the same scope and ',
    h('code',{},'--continue-from '+doc.id+' --repository-evidence '+(doc.evidence_mode || 'literal')));
  const workers = h('input',{type:'number',min:1,max:8,value:Math.max(1,Math.min(8,state.config.workers)),required:true});
  const limit = h('input',{type:'number',min:1,placeholder:'No additional limit'});
  const warning=h('div',{role:'status'});
  if (pending) limit.addEventListener('input',()=>{
    const value=Number(limit.value);
    put(warning,Number.isSafeInteger(value) && value>0 && value<pending.jobs ?
      h('div',{class:'notice'},'This limit is below the pending job count. You can still run a partial review.') : null);
  });
  const submit = h('button',{class:'btn primary',type:'submit'},preview?'Start repository review':'Continue remaining work');
  return h('form',{class:'panel stack',onsubmit:async e=>{
    e.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      await startJob(api('POST',REPOSITORY_REVIEWS,{
        ...(preview ? {previewId:doc.id} : {continueFrom:doc.id}),
        workers:Number(workers.value), ...(limit.value ? {maxCalls:Number(limit.value)} : {}),
      }),'Repository review');
    } finally { submit.disabled = false; }
  }},
  preview ? h('strong',{},'At least '+fmtNum(doc.minimum_calls)+' initial model '+(doc.minimum_calls===1?'call':'calls')+' for full coverage') : pending.summary,
  h('div',{class:'small'},'Assessments and retries can add calls. A limit stops new calls and leaves a partial report.'),
  h('div',{class:'mode-grid'},h('label',{class:'field'},'Parallel workers',workers),h('label',{class:'field'},'Call limit for this run (optional)',limit)),
  pending ? warning : null,
  h('div',{class:'notice'},'Starting sends eligible source to the configured model. Automatic filters can miss private data. Review the file list first. ',
    h('span',{class:'small muted'},[state.config.repository_executor,state.config.repository_model,state.config.effort].filter(Boolean).join(' · '))),
  h('div',{},submit));
}

// Only build the visible part of the inventory, even on very large trees.
function repositoryInventory(doc, comparison=false) {
  const checks = new Map();
  for (const c of doc.checks || []) {
    if (!checks.has(c.path)) checks.set(c.path,[]);
    checks.get(c.path).push(c);
  }
  const search = h('input',{type:'search',placeholder:'Filter by path or reason','aria-label':comparison?'Filter changed paths':'Filter repository files'});
  const filter = h('select',{'aria-label':comparison?'Current file status':'File status'},h('option',{value:''},'All files'),
    [...new Set(doc.files.map(f=>f.state))].map(key=>h('option',{value:key},key==='gap'?'withheld':key)),
    comparison ? null : h('option',{value:'warnings'},'Instruction-like text'));
  const results = h('div',{class:'repo-files'});
  let limit = 50;
  function draw() {
    const term = search.value.trim().toLowerCase();
    const items = doc.files.filter(f => (filter.value==='warnings' ? f.warnings : !filter.value || f.state===filter.value) &&
      (f.path+' '+(f.reason||'')).toLowerCase().includes(term));
    put(results,h('p',{class:'small muted',role:'status'},fmtNum(items.length)+' files'),
      items.slice(0,limit).map(file=>{
        const rows = checks.get(file.path);
        const label = [h('code',{},file.path),' · ',file.reason || file.state,
          rows ? ' · '+file.reviewed+'/'+file.ranges+' ranges' : null,
          file.warnings ? ' · '+file.warnings+' instruction-like lines' : null];
        return rows ? h('details',{class:'fold'},h('summary',{},label),rows.map(row=>h('div',{},
          h('p',{},row.unit+' · lines '+row.start+'–'+row.end+' · '+row.verdict+' · ',row.note || 'No accepted response'),
          row.quote ? h('pre',{},'L'+row.line+'  '+row.quote) : null))) : h('div',{},label);
      }), items.length>limit ? h('button',{class:'btn',onclick:()=>{limit+=50;draw();}},'Show more') : null);
  }
  search.oninput = filter.onchange = () => {limit=50;draw();};
  draw();
  return h('details',{class:'panel fold',open:!doc.checks},h('summary',{},(comparison?'Changed paths · ':'File inventory · ')+fmtNum(doc.files.length)),
    h('div',{class:'row my10'},search,filter),results);
}

function assessmentFilters(findings, cards) {
  const verdicts = findings.map(f=>f.assessment ? f.assessment.verdict : 'pending');
  const matches = (v,choice) => choice==='all' || (choice==='unresolved' ?
    ['disputed','cannot_determine','pending'].includes(v) : v===choice);
  const choices = [['all','All assessments'],['unresolved','Disputed, unclear or pending'],
    ['supported','Supported'],['disputed','Disputed'],['cannot_determine','Cannot determine'],['pending','Pending']];
  const select = h('select',{onchange:update},choices.map(([value,label])=>h('option',{value},label)));
  const high = h('input',{type:'checkbox',onchange:update});
  const status = h('span',{role:'status',class:'small muted'});
  function update() {
    let shown=0;
    cards.forEach((card,i)=>{
      card.hidden = !matches(verdicts[i],select.value) || (high.checked && !['P1','P2'].includes(findings[i].severity));
      if (!card.hidden) shown++;
    });
    status.textContent = shown ? 'Showing '+shown+' of '+cards.length : 'No matches. Reset filters to see all '+cards.length+' findings.';
  }
  function reset() {
    select.value='all';
    high.checked=false;
    update();
  }
  reset();
  return h('div',{class:'row'},
    h('label',{class:'field'},'Assessment',select),
    h('label',{class:'row'},high,'P1 and P2 only'),
    h('button',{type:'button',class:'btn',onclick:reset},'Reset filters'),status);
}

function repositoryFindings(doc) {
  const cites = refs => refs.map(e=>h('div',{},h('code',{},e.path+':'+e.line),h('pre',{},e.quote)));
  const cards = doc.findings.map(f=>h('article',{class:'panel'},
    h('div',{class:'row'},h('span',{class:'badge '+f.severity},f.severity),h('strong',{},f.title),h('span',{class:'small muted'},f.id)),
    h('p',{},h('strong',{},'Independent assessment · '),f.assessment ? f.assessment.verdict : 'Pending'),
    f.assessment ? [h('p',{},f.assessment.reason),cites(f.assessment.evidence)] : null,
    h('p',{},h('strong',{},'Trigger · '),f.trigger),h('p',{},h('strong',{},'Impact · '),f.impact),cites(f.evidence),
    h('p',{},h('strong',{},'Suggested correction · '),f.fix)));
  return [
    h('h2',{},'Findings · '+cards.length),
    cards.length ? assessmentFilters(doc.findings,cards) : h('p',{class:'muted'},'No accepted findings in completed units.'),
    cards,
    doc.gaps.length ? h('details',{class:'panel fold',open:doc.gaps.length<=10},h('summary',{},'Coverage gaps · '+doc.gaps.length),
      doc.gaps.map(g=>h('p',{},[g.unit,g.range,g.finding,g.path,g.reason].filter(Boolean).join(' · ')))) : null,
  ];
}

function repositoryCallDetails(doc,signal) {
  const status=h('div',{role:'status'});
  const content=h('div',{class:'stack'});
  const button=h('button',{type:'button',class:'btn',onclick:async()=>{
    if (button.disabled) return;
    if (content.childNodes.length) {
      content.hidden=!content.hidden;
    } else {
      button.disabled=true;
      put(status,'Checking saved call totals…');
      try {
        const groups=await api('GET',REPOSITORY_REVIEWS+'/'+doc.id+'/usage?digest='+encodeURIComponent(doc.receipts_sha256),undefined,signal);
        const labels={first:'First calls',repair:'Repairs',other:'Other repeats'};
        put(content,h('p',{class:'small'},'Each job has one first call. Later calls include repairs, retries and continued work. Input includes cached tokens.'),
          groups.some(g=>g.missing) ? h('p',{class:'notice'},'Groups with incomplete usage show lower bounds. Missing usage is not zero cost.') : null,
          ['review','assessment'].map(stage=>{
            const rows=groups.filter(g=>g.stage===stage);
            return rows.length ? h('div',{class:'repo-files'},h('strong',{},stage==='review'?'Source review':'Finding assessment'),
              rows.map(g=>h('div',{},h('strong',{},labels[g.kind]+' · '+fmtNum(g.calls)+(g.calls===1?' call':' calls')),
                h('div',{},fmtNum(g.input_tokens)+' input · '+fmtNum(g.output_tokens)+' output tokens'),
                g.missing ? h('span',{class:'small'},fmtNum(g.missing)+' with incomplete usage') : null))) : null;
          }));
        put(status);
      } catch (err) { put(status,err.message); return; }
      finally { button.disabled=false; }
    }
    button.setAttribute('aria-expanded',String(!content.hidden));
    button.textContent=content.hidden?'Show usage by stage':'Hide usage by stage';
  },'aria-expanded':'false'},'Show usage by stage');
  return h('div',{class:'panel stack'},h('div',{},button),status,content);
}

async function renderRepository(arg,signal) {
  const back = h('a',{href:'#/repository'},'Repository reviews');
  if (!arg) {
    const history = await api('GET',REPOSITORY_REVIEWS,undefined,signal);
    put($main,h('div',{class:'repo-review'},
      h('h1',{},'Repository reviews'),
      h('p',{},'Review the committed source at one revision, including existing code, tests and documentation. Uncommitted changes and untracked files stay outside scope.'),
      repositoryForm(),h('h2',{},'Review history'),
      history.length ? history.map(r=>h('div',{class:'panel row'},
        h(r.status==='INVALIDATED'?'span':'a',r.status==='INVALIDATED'?{}:{href:'#/repository/'+r.id},
          (r.project || 'Local checkout')+' · '+r.sha.slice(0,10)),statusBadge(r.status,true),
        h('span',{},r.coverage.reviewed+'/'+r.coverage.eligible+' files · '+r.finding_count+(r.finding_count===1?' finding':' findings')+' · '+r.gap_count+(r.gap_count===1?' gap':' gaps')),
        h('span',{class:'spacer'}),h('span',{class:'muted small'},fmtTime(r.finished_at)))) : h('p',{class:'muted'},'No repository reports yet.')));
    return;
  }
  if (!/^(?:preview\/)?[a-f0-9]{32}$/.test(arg)) throw Error('Invalid repository review ID');
  const preview = arg.startsWith('preview/');
  const job = state.jobs.find(j => j.target && targetHash(j.target)==='#/repository/'+arg);
  const log = job ? h('a',{class:'btn',href:'#/job/'+job.id},'View job log') : null;
  if (job && !job.hasReport && !['succeeded','partial'].includes(job.status)) {
    const busy = ['running','queued'].includes(job.status);
    put($main,back,h('h1',{},job.title),h('div',{class:'row'},statusBadge(job.status),log),
      h('p',{},busy ? 'This page updates when the job finishes. You can leave it open or return from Jobs.' : 'Open the job log to see where the run stopped.'));
    return;
  }
  const doc = await api('GET',REPOSITORY_REVIEWS+'/'+arg,undefined,signal);
  const c = doc.coverage;
  put($main,h('div',{class:'repo-review'},
    h('div',{class:'row'},back,h('span',{class:'spacer'}),log),
    h('h1',{},preview?'Preview scope':'Repository review'),
    h('div',{class:'row'},h('strong',{},doc.project || 'Local checkout'),h('code',{},doc.ref+' · '+doc.sha),
      preview ? h('span',{class:'chip'},'0 model calls') : statusBadge(doc.status,true)),
    h('p',{class:'small muted'},doc.exclude.length?'Excluded by request · '+doc.exclude.join(', '):'No manual exclusions'),
    h('p',{class:'small muted'},'Source evidence · '+(doc.evidence_mode || 'literal'),
      !preview && doc.evidence_mode==='quote' ? ' · '+doc.usage.relocated+' line corrections across attempts, '+doc.usage.accepted_relocated+' in accepted packets' : ''),
    h('div',{class:'stats'},stat(c.tracked,'Tracked entries'),stat(c.eligible,'Eligible files'),
      preview ? stat(c.units,'Review units') : stat(c.reviewed,'Files reviewed'),stat(c.excluded,'Excluded'),stat(c.withheld,'Withheld'),
      stat(c.warnings,'Instruction-like lines')),
    c.test_pairs ? h('p',{class:'small muted'},c.paired_in_unit+'/'+c.test_pairs+' unique test name matches fit in the same unit as their likely implementation.') : null,
    (c.withheld || c.warnings) ? h('p',{class:'notice'},'Withheld files remain coverage gaps. Inspect flagged files in the inventory before relying on the review.') : null,
    !preview && doc.findings.some(f=>!f.assessment) ? h('p',{class:'notice'},'Independent assessment pending for '+doc.findings.filter(f=>!f.assessment).length+' of '+doc.findings.length+' findings.') : null,
    preview ? null : [h('p',{class:'small muted'},[doc.executor,doc.model,doc.effort].filter(Boolean).join(' · ')),
      h('p',{},c.reviewed_ranges+'/'+c.ranges+' ranges reviewed · '+doc.usage.calls+' calls · '+fmtNum(doc.usage.input_tokens)+' input tokens · '+fmtNum(doc.usage.output_tokens)+' output tokens'),
      doc.usage_source==='unverified' ? h('p',{class:'notice'},'Usage completeness is unknown. The historical receipts could not be verified.') :
        doc.usage.missing ? h('p',{class:'notice'},doc.usage.missing+' calls with incomplete usage. Token totals are a lower bound.') : null,
      doc.usage.by_status ? h('p',{class:'small muted'},doc.usage.completed_turns+' completed turns · '+doc.usage.reported_turns+' with usage · '+doc.usage.by_status.no_turn+' calls without a completed turn · '+doc.usage.not_dispatched+' jobs not dispatched') : null,
      doc.usage.calls>0 && doc.receipts_sha256 ? repositoryCallDetails(doc,signal) : null,
      h('p',{class:'small muted'},'Static review only. Completion measures coverage and evidence validation. No build, runtime tests, security assessment or human approval.'),
      doc.pending_claims ? h('p',{class:'notice'},fmtNum(doc.pending_claims)+' claims await validation in unfinished units.') : null,
      repositoryFindings(doc)],
    preview ? comparePreviews(doc,signal) : null,
    repositoryStart(doc,preview),repositoryInventory(doc)));
}

// This is selectable text, never a form value. Keep the open question
// outside the list that the acceptance criteria parser reads.
function specWritingExample(pr) {
  const title = 'See a SPEC example';
  return h('details', {class:'fold spec-example'},
    h('summary', {'aria-label':pr ? title + ' for PR #' + pr : title}, title),
    h('p', {}, 'Use one bullet per case. Keep Given, When and Then on one line. Say what the user should see after each response.'),
    h('pre', {tabindex:0}, [
      '# Download a report',
      '',
      '## Acceptance criteria',
      '- Given valid dates When POST /exports returns 202 and queued Then show “Request received” and hide Download.',
      '',
      '- Given report 73 is pending When GET /exports/73 returns 200 and running Then keep waiting and hide Download.',
      '',
      '- Given report 73 is pending When GET /exports/73 returns 200 and ready Then show Download for report 73.',
      '',
      '- Given report 73 is pending When GET /exports/73 returns 200 and failed Then show an error and hide Download.',
      '',
      '## Open question',
      'How can the user find the request if the client gets no response?',
    ].join('\n')),
    h('p', {class:'small muted'}, 'Here, 200 means the client read the status. Only ready means the user can download the file.'));
}

function savedPrCostPanel(previous, head) {
  if (!previous) return null;
  const {id, input, cached, calls, unattributed} = previous;
  const rate = cacheRate(input, cached);
  return h('div', {class:'panel'},
    h('strong', {}, 'Saved standard review · ', previous.head === head ? 'Same head' : 'Different head'),
    h('div', {class:'small'}, 'Base and settings not compared. ',
      previous.complete ? 'Saved review complete.' : 'Saved review incomplete or has gaps.'),
    h('p', {}, fmtNum(input)+' input tokens · ',
      rate ? [rate+' cached · ', h('strong', {}, fmtNum(input-cached)+' uncached')]
        : cached == null ? 'Input cache unknown' : 'No input tokens',
      ' · '+costCount(calls,'call')),
    h('div', {class:'small'}, 'Past planning and review only. ',
      unattributed ? costCount(unattributed,'call')+' without a model name. ' : null,
      h('a', {href:'#/pr/'+id, target:'_blank', rel:'noopener'}, 'Open saved review'),
      ' in a new tab → Diagnostics → Cost'));
}

function prSizeTargets(raw, {local, demo, reviewer}) {
  if (local || demo || !/^[1-9]\d*(?:[ ,]+[1-9]\d*)*$/.test(raw.trim())) return [];
  const {numbers, batch} = reviewScope(raw, false);
  return numbers.length <= 20 && !(reviewer && batch) && numbers.every(Number.isSafeInteger) ? numbers : [];
}

async function loadPrSizes(repo, numbers, rows, signal, fetchRow, progress) {
  // One metadata request at a time. On retry keep successful snapshots.
  for (const n of numbers) {
    if (signal.aborted) return;
    if (rows.has(n) && !rows.get(n).error) continue;
    let row;
    try {
      const s = await fetchRow(n);
      const count = v => Number.isSafeInteger(v) && v >= 0;
      if (s?.repo !== repo || s.number !== n || !['OPEN','MERGED','CLOSED'].includes(s.state) ||
          typeof s.headRefOid !== 'string' || !/^[a-f0-9]{40}$/.test(s.headRefOid) ||
          ![s.changedFiles,s.additions,s.deletions,s.additions+s.deletions,s.limits?.files,s.limits?.lines].every(count) ||
          s.large !== (s.changedFiles > s.limits.files || s.additions+s.deletions > s.limits.lines))
        throw Error('Incomplete or mismatched PR size data.');
      const previous = s.previous?.id === repo.replace('/','__')+'__'+n ? s.previous : undefined;
      row = {...s,previous};
    } catch (err) {
      row = {error:err?.message || 'Could not check PR size.'};
    }
    if (signal.aborted) return;
    rows.set(n,row);
    progress(n);
  }
}

function prSizeSummary(numbers, rows) {
  const known = numbers.map(n=>rows.get(n)).filter(s=>s && !s.error);
  const label = known.length+' of '+numbers.length+' checked';
  if (!known.length) return label+' · Sizes unknown';
  const files = known.reduce((sum,s)=>sum+s.changedFiles,0);
  const lines = known.reduce((sum,s)=>sum+s.additions+s.deletions,0);
  const total = Number.isSafeInteger(files) && Number.isSafeInteger(lines)
    ? costCount(files,'file')+' · '+costCount(lines,'changed line') : 'Totals unavailable';
  return label+' · '+known.filter(s=>s.large).length+' large · '+total+' across checked PRs. Overlaps count again.';
}

function prSizePreview(signal) {
  const status = h('div', {role:'status'}), list = h('div', {class:'stack'});
  const check = h('button', {type:'button',class:'btn',onclick:()=>run(false)});
  const retry = h('button', {type:'button',class:'btn',hidden:true,onclick:()=>run(true)},'Retry missing sizes');
  const stop = h('button', {type:'button',class:'btn',hidden:true,onclick:()=>active?.abort()},'Stop checking');
  const panel = h('div', {class:'stack',hidden:true},
    h('div',{class:'row'}, check, retry, stop, h('small',{},'GitHub metadata and local history · No model calls')), status, list);
  const rows = new Map(), slots = new Map();
  let repo, numbers = [], active;
  signal?.addEventListener('abort',()=>active?.abort(),{once:true});

  function select(name, targets) {
    if (name === repo && targets.join() === numbers.join()) return;
    active?.abort();
    active = null;
    repo = name;
    numbers = targets;
    rows.clear();
    slots.clear();
    put(list);
    put(status);
    put(check, numbers.length > 1 ? 'Check sizes for '+numbers.length+' PRs' : 'Check PR size');
    stop.hidden = retry.hidden = true;
    check.disabled = false;
    panel.hidden = !repo || !numbers.length;
  }

  function card(s, multiple) {
    return [h('div', {class:s.large ? 'notice' : 'small'},
      h('strong', {}, s.repo+'#'+s.number+' · '+s.state+' · '+s.headRefOid.slice(0,12)),
      h('div', {}, costCount(s.changedFiles,'file')+' · '+costCount(s.additions+s.deletions,'changed line')+
        ' (+'+fmtNum(s.additions)+' / −'+fmtNum(s.deletions)+')'),
      s.large ? h('p', {}, 'Large diff. GitHub totals exceed '+fmtNum(s.limits.files)+' files or '+
        fmtNum(s.limits.lines)+' changed lines. '+(s.state === 'OPEN' && !multiple
          ? 'Check call, time and input limits in Reviewer mode before starting.' : 'Check the scope before starting.')) : null,
      multiple ? null : h('small', {}, 'Snapshot only. The revision and reviewable paths may change. Token cost is unknown.')),
      savedPrCostPanel(s.previous, s.headRefOid)];
  }

  async function run(missingOnly) {
    if (panel.hidden || active || signal?.aborted) return;
    const read = active = new AbortController();
    const multiple = numbers.length > 1;
    check.disabled = retry.hidden = true;
    stop.hidden = !multiple;
    if (!missingOnly) {
      rows.clear();
      slots.clear();
      put(list);
      if (multiple) for (const n of numbers) {
        const slot = h('section', {class:'panel'}, '#'+n+' · Waiting');
        slots.set(n,slot);
        add(list,slot);
      }
    }
    const summary = () => put(status, read.signal.aborted ? 'Stopped. ' : '',
      prSizeSummary(numbers,rows), h('div',{class:'small'},'Snapshots only. Token cost is unknown.'));
    if (multiple) summary();
    else put(status, 'Checking PR size…');
    try {
      await loadPrSizes(repo,numbers,rows,read.signal,
        n=>api('GET','/api/github/pr-size?repo='+encodeURIComponent(repo)+'&pr='+n,undefined,read.signal),
        n=>{
          const s = rows.get(n);
          put(multiple ? slots.get(n) : status, s.error
            ? h('p',{role:'alert'},'#'+n+' · '+s.error+' Try checking again.') : card(s,multiple));
          if (multiple) summary();
        });
    } finally {
      if (active === read && !signal?.aborted) {
        if (multiple) {
          for (const n of numbers) if (!rows.has(n)) put(slots.get(n),'#'+n+' · Not checked');
          summary();
        }
        retry.hidden = !multiple || numbers.every(n=>rows.has(n) && !rows.get(n).error);
        check.disabled = false;
        stop.hidden = true;
        active = null;
      }
    }
  }
  return {panel,select};
}

function renderNewReview(signal) {
  const repo = repoSelect(false);
  // One PR, or several to queue ("12, 15, 20"): one review job each, run one after another.
  const pr = h('input', { type: 'text', inputmode: 'numeric', pattern: '[0-9][0-9, ]*', placeholder: 'PR number, or several to queue: 12, 15, 20', required: true });
  const prNumbers = () => reviewScope(pr.value, false).numbers;
  const togglePr = (n, on) => {
    const list = prNumbers().filter((x) => x !== n);
    if (on) list.push(n);
    pr.value = list.join(', ');
    updateScope();
  };
  const ticket = h('input', { type: 'text', placeholder: 'optional, e.g. ACME-7 (taken from title/branch otherwise)' });
  const workers = h('input', { type: 'number', min: '1', max: '8', value: String(state.config.workers) });
  const prList = h('div', {});
  const flags = { singleRole: 'Single role (business units: business pass only)', skipSeams: 'Skip seams', skipRebuttals: 'Skip red-team', skipSynthesis: 'Skip synthesis', refresh: 'Refresh (re-plan, re-freeze)' };
  const boxes = Object.fromEntries(Object.keys(flags).map((k) => [k, h('input', { type: 'checkbox', checked: false })]));
  let depth = state.config.review_mode === 'free-review' ? 'quick' : 'deep';
  const deepRadio = h('input', { type: 'radio', name: 'arw-depth', value: 'deep', checked: depth === 'deep' });
  const quickRadio = h('input', { type: 'radio', name: 'arw-depth', value: 'quick', checked: depth === 'quick' });
  const deepCard = h('label', { class: `mode-card${depth === 'deep' ? ' active' : ''}` },
    h('span', {}, deepRadio, h('strong', {}, 'Deep Audit (recommended)')),
    h('span', { class: 'small muted' }, 'Before merging. Check related code, callers and requirements. Challenge findings where enabled.'));
  const quickCard = h('label', { class: `mode-card${depth === 'quick' ? ' active' : ''}` },
    h('span', {}, quickRadio, h('strong', {}, 'Quick Triage')),
    h('span', { class: 'small muted' }, 'For early feedback. Read the whole change in one pass. Requirements are not graded.'));
  const syncDepth = (next) => {
    depth = next;
    deepRadio.checked = next === 'deep';
    quickRadio.checked = next === 'quick';
    deepCard.classList.toggle('active', next === 'deep');
    quickCard.classList.toggle('active', next === 'quick');
  };
  deepRadio.addEventListener('change', () => syncDepth('deep'));
  quickRadio.addEventListener('change', () => syncDepth('quick'));
  let listRequest = 0;
  const loadPrs = async () => {
    const request = ++listRequest;
    if (!repo.value) return;
    put(prList, h('p', { class: 'muted small' }, 'Loading open PRs…'));
    try {
      const list = await api('GET', `/api/github/prs?repo=${encodeURIComponent(repo.value)}`);
      if (request !== listRequest) return;
      put(prList, list.length ? h('table', {}, h('tbody', {}, list.map((p) => h('tr', {},
        h('td', {}, h('input', { type: 'checkbox', value:p.number, 'aria-label': `queue #${p.number}`, checked: prNumbers().includes(p.number), onchange: (e) => togglePr(p.number, e.target.checked) })),
        h('td', {}, h('button', { type: 'button', class: 'linkbtn', onclick: () => { pr.value = String(p.number); updateScope(); } }, `#${p.number}`)),
        h('td', {}, p.title, p.isDraft ? h('span', { class: 'badge' }, 'draft') : null),
        h('td', { class: 'small muted' }, `${p.author && p.author.login} · ${p.headRefName} · ${fmtTime(p.updatedAt)}`))))) : h('p', { class: 'muted small' }, 'No open PRs.'));
    } catch (err) {
      if (request !== listRequest) return;
      put(prList, h('div', { class: 'notice bad' }, err.message,
        h('p',{},'Check repository access or choose Local changes above.'),
        h('button',{type:'button',class:'btn',onclick:loadPrs},'Retry')));
    }
  };
  repo.addEventListener('change', () => { pr.value = ''; ticket.value = ''; specRows.clear(); updateScope(); loadPrs(); });
  // Local self-review: no PR yet, the diff comes from a directory on disk.
  const source = h('select', { 'aria-label': 'what to review' },
    h('option', { value: 'pr' }, 'A pull request on GitHub'),
    h('option', { value: 'local' }, 'Local changes (before opening a PR)'));
  const dir = h('input', { type: 'text', list: 'arw-checkouts', placeholder: 'absolute path of the repository, e.g. D:\\code\\shop' });
  const dirList = h('datalist', { id: 'arw-checkouts' }, (state.config.checkouts || []).map((c) => h('option', { value: c })));
  const base = h('input', { type: 'text', value: 'main', pattern: '[A-Za-z0-9._][A-Za-z0-9._\\/\\-]*' });
  const mode = h('select', { 'aria-label': 'local mode' },
    h('option', { value: 'branch' }, 'Branch: commits on the current branch since it left the base'),
    h('option', { value: 'staged' }, 'Staged: what is in the index now (git add)'),
    h('option', { value: 'worktree' }, 'Working tree: all tracked edits, committed or not'));
  const reviewer = h('input', { type: 'checkbox' });
  const study = h('select', {},h('option',{value:''},'Standard review'),
    h('option',{value:'B7.1'},'B7.1 · Compact records'),h('option',{value:'B7.2'},'B7.2 · Finding repair'),h('option',{value:'B7.3'},'B7.3 · Incremental repair'),h('option',{value:'B7.4'},'B7.4 · Targeted repair & grouped grep'),h('option',{value:'B7.5'},'B7.5 · Scoped reads & checked notes'),h('option',{value:'B7.5.1'},'B7.5.1 · Evidence paths & transport retries'),h('option',{value:'B7'},'B7 · Baseline'));
  const unbounded = h('input',{type:'checkbox'});
  const unlimitedOption = h('label',{class:'row',hidden:true},unbounded,' No session limits on calls, time or input tokens');
  const studyInfo = h('div',{class:'notice',hidden:true});
  const maxCalls = h('input', { type: 'number', min: '1', max: '10000', value: '32' });
  const minutes = h('input', { type: 'number', min: '1', max: '1440', value: '30' });
  const inputBudget = h('input', { type: 'number', min: '1', max: '100000000', placeholder: 'Optional input tokens' });
  const specRows = new Map();
  const specList = h('div', { class: 'stack' });
  const batchHelp = h('div', { class: 'stack' },
    h('strong', {}, 'SPEC per pull request'),
    h('div', { class: 'small muted' }, 'Auto looks for a ticket or uses PR intent if enabled. Treat inferred intent as unconfirmed until approved. Paste your own SPEC, link a ticket or choose Code only to skip both.'),
    specList);
  function specRow(number) {
    if (specRows.has(number)) return specRows.get(number);
    const key = h('input', { type: 'text', size: 16, 'aria-label': 'Ticket for PR #' + number, placeholder: 'Ticket key, e.g. PAY-12',
      pattern: '[A-Z][A-Z0-9]+-[0-9]+', title: 'Use a ticket key like PAY-12', required: true, disabled: true, hidden: true });
    const text = h('textarea', { class: 'wide', rows: 5, required: true, disabled: true,
      'aria-label': 'SPEC text for PR #' + number, placeholder: 'Paste requirements or Markdown for PR #' + number });
    const editor = h('div', { class: 'stack', hidden: true }, text,
      h('span', { class: 'small muted' }, 'Saved locally for this PR and sent to the configured model. Requires Deep Audit for this batch. Pasting does not grant approval.'),
      specWritingExample(number));
    text.addEventListener('input', () => text.setCustomValidity(text.value.trim() ? '' : 'Enter requirements for PR #' + number));
    const select = h('select', { 'aria-label': 'SPEC for PR #' + number },
      h('option', { value: 'auto' }, 'Auto SPEC'),
      h('option', { value: 'paste' }, 'Paste SPEC'),
      h('option', { value: 'ticket' }, 'Link ticket'),
      h('option', { value: 'code' }, 'Code only'));
    select.addEventListener('change', () => {
      key.hidden = key.disabled = select.value !== 'ticket';
      editor.hidden = text.disabled = select.value !== 'paste';
      syncPasteDepth();
    });
    const row = {
      element: h('div', { class: 'stack' }, h('div', { class: 'row' }, h('strong', {}, '#' + number), select, key), editor),
      choice: () => select.value === 'paste' ? { mode: 'paste', text: text.value } : select.value === 'ticket' ? { mode: 'ticket', ticket: key.value } : { mode: select.value },
    };
    specRows.set(number, row);
    return row;
  }
  const limits = h('div', { class: 'panel stack', hidden: true },
    h('strong', {}, 'One open PR · Local decision only'),
    h('label',{class:'field'},'Reviewer profile',study),unlimitedOption,studyInfo,
    h('div', { class: 'small muted' }, 'No automatic re-review, comments or publishing. Leave Ticket blank for diff-only, or choose a human-approved SPEC linked to this PR.'),
    h('div', { class: 'row' }, h('label', { class: 'field' }, 'Model call limit', maxCalls),
      h('label', { class: 'field' }, 'Minutes including finalization', minutes),
      h('label', { class: 'field' }, 'Input token budget', inputBudget)),
    h('small', {}, 'Optional soft limit. New calls count reported input including cache and estimates for pending calls. Running calls can exceed the budget.'));
  const sizes = prSizePreview(signal);
  const prPart = h('div', { class: 'stack' },
    h('label', { class: 'row' }, reviewer, ' Reviewer mode (pilot)'),
    limits,
    h('label', { class: 'field' }, 'Repository', repo),
    prList,
    h('label', { class: 'field' }, 'Pull request(s)', pr),
    sizes.panel,
    batchHelp,
    h('label', { class: 'field' }, 'Ticket', ticket));
  const branchResult = h('div', { role:'status' });
  const groupMaven = h('input', { type:'checkbox' });
  const findReferences = h('input', { type:'checkbox' });
  const referenceOption = h('label', {class:'row',hidden:true}, findReferences,
    'Find Maven references to changed modules');
  const findJava = h('input', {type:'checkbox'});
  const javaOption = h('label', {class:'row',hidden:true}, findJava,
    'Locate Java imports in unchanged directories (JDK 11+)');
  const mixedJava = h('input', {type:'checkbox'});
  const mixedOption = h('label', {class:'row',hidden:true}, mixedJava,
    'Also check unchanged Java files in changed directories');
  function javaSummary(data, mixed=false) {
    if (!data) return null;
    if (data.gap) return h('p',{class:'notice'},data.gap);
    const scope=h('small',{},mixed ? 'The importing file is identical at the fork and tip. Other files in its directory changed. ' : '',
      'Explicit imports in src/main/java at the branch tip. ',
      'Check the diff and the resolved dependency before deciding what to test. ',
      'A matching name does not prove runtime impact.');
    const gap=data.skipped ? h('p',{class:'notice'},'Could not parse or support '+data.skipped+' Java files.') : null;
    const split=data.split ? h('small',{},'Skipped '+data.split+' names without an adjacent dot on the same line.') : null;
    if (!data.rows.length) return h('div',{class:'stack'},gap,split,mixed ?
      'No matching Java sites in unchanged files within changed directories.' : 'No matching Java sites in the supported scope.',scope);
    const search=h('input',{type:'search',placeholder:'Type or path',
      'aria-label':mixed?'Filter sites in changed directories':'Filter Java sites'});
    const list=h('ol',{}), count=h('small',{'aria-live':'polite'});
    const more=h('button',{type:'button',class:'btn'},'Show more Java sites');
    let limit=10;
    function render() {
      const q=search.value.toLowerCase().trim();
      const matches=data.rows.filter(r=>[r.file,r.source,r.type].some(s=>s.toLowerCase().includes(q)));
      put(count,matches.length ? 'Showing '+Math.min(limit,matches.length)+' of '+matches.length :
        'No matches. Clear the search to see all Java sites.');
      put(list,matches.slice(0,limit).map(r=>h('li',{},
        h('strong',{},r.type),
        h('div',{},'Changed file · declaration ',h('code',{},r.source+':'+r.sourceLine)),
        h('div',{},'Unchanged file · import ',h('code',{},r.file+':'+r.line)),
        h('div',{},r.kind==='type'?'Type name at line ':'Name before a dot at line ',String(r.site),
          r.kind==='qualifier'?' · Could refer to a field.':''))));
      more.hidden=matches.length<=limit;
    }
    search.addEventListener('keydown',e=>{if(e.key==='Enter')e.preventDefault();});
    search.addEventListener('input',()=>{limit=10;render();});
    more.addEventListener('click',()=>{limit+=10;render();});
    render();
    const title=mixed?'Unchanged files in changed directories · ':'Java sites to inspect · ';
    return h('details',{},h('summary',{},title+data.rows.length+(mixed?' sites':'')),
      h('div',{class:'stack'},scope,gap,split,search,count,list,more));
  }
  function referenceSummary(data) {
    if (!data) return null;
    if (data.gap) return h('p', {class:'notice'}, data.gap);
    const scope = h('small', {}, 'Direct compile and runtime declarations at the branch tip. ',
      'Matches use group and artifact names. Resolved versions and runtime impact are unverified.');
    if (!data.rows.length) return h('div', {class:'stack'}, 'No matching declarations in the supported scope.', scope);
    const unchanged = data.rows.filter(r=>r.unchanged);
    const only = h('input', {type:'checkbox'});
    const query = h('input', {type:'search',placeholder:'Module or artifact', 'aria-label':'Filter Maven references'});
    const list = h('ol', {});
    const count = h('span', {class:'small'});
    const more = h('button', {type:'button',class:'btn'}, 'Show more references');
    const versions = {omitted:'Version omitted',expression:'Version uses a property','same literal':'Same written version'};
    let limit = 20;
    function renderRows() {
      const needle = query.value.trim().toLowerCase();
      const matches = (only.checked ? unchanged : data.rows).filter(r=>
        [r.consumer,r.producer,r.ga].some(x=>x.toLowerCase().includes(needle)));
      const slice = matches.slice(0,limit);
      put(count, matches.length ? 'Showing '+slice.length+' of '+matches.length : 'No matches. Clear the filters to see all references.');
      put(list, slice.map(r=>h('li', {}, h('strong', {}, r.consumer+':'+r.line),
        ' declares ', h('code', {}, r.ga), ' · '+versions[r.version],
        h('div', {class:'small'}, 'Changed module: '+r.producer,
          r.unchanged ? ' · Referencing directory unchanged' : ''))));
      more.hidden = matches.length<=limit;
    }
    const reset = ()=>{limit=20;renderRows();};
    only.addEventListener('change',reset);
    query.addEventListener('input',reset);
    // This filter lives in the review form. Searching must never start a job.
    query.addEventListener('keydown',e=>{ if (e.key==='Enter') e.preventDefault(); });
    more.addEventListener('click',()=>{limit+=20;renderRows();});
    renderRows();
    return h('details', {}, h('summary', {}, 'Maven references · '+data.rows.length+' matches · '+
      unchanged.length+' from unchanged directories'),
      h('div', {class:'stack'}, scope, query, h('label', {class:'row'}, only, 'Only unchanged directories'), count, list, more));
  }
  function mavenSummary(m) {
    if (!m) return null;
    if (m.gap) return h('p', {class:'notice'}, m.gap);
    const rows = m.groups.map(g=>h('li', {},
      h('strong', {}, g.pom.slice(0,-8)), ' · '+fmtNum(g.files)+' files',
      g.kind==='conditional' ? ' · Depends on profile' : ' · Direct declaration',
      g.side==='deleted' ? ' · Deleted since fork' : ' · Branch tip'));
    return h('div', {class:'stack'},
      h('strong', {}, 'Maven declarations · '+fmtNum(m.groups.length)+' groups'),
      h('span', {}, fmtNum(m.direct)+' files in declared modules · '+fmtNum(m.conditional)+' depend on profiles'),
      h('span', {}, fmtNum(m.root)+' near the root POM · '+fmtNum(m.unknown)+' unassigned'),
      h('small', {}, 'Profiles and builds were not run. Deleted files use the POM at the fork. Other files use the branch tip.'),
      javaSummary(m.java),
      javaSummary(m.mixedJava,true),
      referenceSummary(m.references),
      rows.length ? h('details', {}, h('summary', {}, 'Changed modules by file count'), h('ol', {}, rows)) : null);
  }
  const branchButton = h('button', { class:'btn', type:'button' }, 'Check branch size');
  const branchPanel = h('div', { class:'stack', hidden:true },
    h('label', {class:'row'}, groupMaven, 'Group by Maven module (optional)'),
    referenceOption, javaOption, mixedOption,
    h('div', { class:'row' }, branchButton, h('small', {}, 'Committed changes only · Local Git · No model calls')), branchResult);
  let branchRequest = 0;
  function clearBranch() {
    branchRequest++;
    referenceOption.hidden = !groupMaven.checked;
    if (referenceOption.hidden) findReferences.checked = false;
    javaOption.hidden = !findReferences.checked;
    if (javaOption.hidden) findJava.checked = false;
    mixedOption.hidden = !findJava.checked;
    if (mixedOption.hidden) mixedJava.checked = false;
    branchPanel.hidden = source.value !== 'local' || mode.value !== 'branch' || isDemoMode();
    branchButton.disabled = !dir.value.trim();
    put(branchResult);
  }
  for (const input of [dir,base,mode,groupMaven,findReferences,findJava,mixedJava]) {
    input.addEventListener('input', clearBranch);
    input.addEventListener('change', clearBranch);
  }
  branchButton.addEventListener('click', async () => {
    const request = ++branchRequest;
    branchButton.disabled = true;
    put(branchResult, 'Reading committed changes…');
    try {
      const s = await api('POST','/api/reviews/local/scope',{dir:dir.value,base:base.value,mode:mode.value,
        maven:groupMaven.checked,references:groupMaven.checked && findReferences.checked,
        java:findJava.checked,mixedJava:mixedJava.checked});
      if (request !== branchRequest) return;
      const n = x => x.toLocaleString('en-US');
      const folders = s.groups.slice(0,10).map(g => h('li', {},
        (g.name === null ? 'Root files' : g.name+'/')+' · '+n(g.files)+' files · '+n(g.lines)+' lines'));
      put(branchResult, h('div', { class:'stack explorer' },
        h('strong', {}, s.files ? n(s.files)+' changed files · +'+n(s.added)+' / −'+n(s.deleted)+' lines' : 'No committed changes since the fork.'),
        s.warning ? h('div', {class:'notice'}, s.renameLimited
          ? 'Git limited rename detection. Some moves may count as separate additions and deletions.'
          : 'Git reported a warning. Check the comparison locally before relying on these counts.') : null,
        h('span', {}, s.branch+' @ '+s.head.slice(0,12)+' compared with '+s.baseRef+' @ '+s.baseTip.slice(0,12)),
        h('span', {}, n(s.remaining)+' files left after excluding '+n(s.skipped)+' by path and '+n(s.removed)+' other deletions.'),
        h('small', {}, 'Totals include excluded files and '+n(s.renamed)+' renames. '+n(s.binary)+' binary files contribute no line counts. Review scope and cost can vary.'),
        mavenSummary(s.maven),
        folders.length ? h('details', {}, h('summary', {}, 'Largest changes by folder'),
          h('ol', {}, folders), s.groups.length > 10 ? n(s.groups.length-10)+' more groups omitted.' : null) : null,
        h('small', {}, 'Changes since '+s.merge.slice(0,12)+'. Check again if either branch moves. Starting a review reads Git again.')));
    } catch (err) {
      if (request === branchRequest) put(branchResult, h('p', {role:'alert'}, err.message));
    } finally {
      if (request === branchRequest) branchButton.disabled = false;
    }
  });
  const localPart = h('div', { class: 'stack', hidden: true },
    h('label', { class: 'field' }, 'Directory', dir, dirList),
    h('label', { class: 'field' }, 'Base branch', base),
    h('label', { class: 'field' }, 'What to review', mode),
    branchPanel,
    h('p', { class: 'small muted' }, 'Staged and working-tree reviews use a snapshot commit; your branch, index and files are not changed. The result cannot be published until a PR exists.'));
  function syncPasteDepth() {
    const pasted = Boolean(specList.querySelector('textarea:enabled'));
    quickRadio.disabled = source.value !== 'local' && reviewer.checked;
    quickRadio.setCustomValidity(pasted && depth === 'quick'
      ? 'Pasted SPEC requires Deep Audit. Choose Deep Audit for this batch or remove the pasted SPEC.' : '');
  }
  const submitButton = h('button', {class:'btn primary',type:'submit'}, 'Start review');
  const scopeInfo = h('div', { class: 'review-scope', role: 'status' });
  function updateScope() {
    const local = source.value === 'local';
    const {numbers, batch} = reviewScope(pr.value,local);
    sizes.select(repo.value,prSizeTargets(pr.value,{local,demo:isDemoMode(),reviewer:reviewer.checked}));
    const guarded = !local && reviewer.checked;
    limits.hidden = !guarded;
    batchHelp.hidden = guarded || local;
    ticket.parentElement.hidden = !guarded;
    const valid = numbers.length && numbers.length <= 20 && numbers.every(n => Number.isSafeInteger(n) && n > 0);
    put(specList, batchHelp.hidden ? [] : valid ? numbers.map(n => specRow(n).element)
      : numbers.length ? 'Enter up to 20 positive PR numbers.' : 'Enter PR numbers to choose how each one is reviewed.');
    const experiment=guarded && Boolean(study.value);
    if(!experiment) unbounded.checked=false;
    unlimitedOption.hidden=studyInfo.hidden=!experiment;
    if(experiment) put(studyInfo,study.value+' · Fresh diff-only review. '+(unbounded.checked?
      'This can take hours and incur substantial model usage. Each worker still has its watchdog.':
      'Large PRs may require more calls than the current limit.'));
    inputBudget.disabled = maxCalls.disabled = minutes.disabled = !guarded || unbounded.checked;
    maxCalls.required = minutes.required = guarded && !unbounded.checked;
    if (guarded && depth === 'quick') syncDepth('deep');
    syncPasteDepth();
    for (const box of Object.values(boxes)) {
      box.disabled = guarded;
      if (guarded) box.checked = false;
    }
    ticket.placeholder = guarded ? 'Optional linked SPEC, e.g. ACME-7' : 'Optional ticket, e.g. ACME-7';
    ticket.disabled = !guarded || batch || experiment;
    prList.querySelectorAll('input[type=checkbox]').forEach(el => { el.checked = numbers.includes(Number(el.value)); });
    const target = local ? 'Local ' + mode.value + ' · base ' + (base.value.trim() || 'main')
      : numbers.length ? repo.value + ' #' + numbers.join(', #') : 'Select a pull request';
    const destination = h('div', { class: 'small muted' }, 'Results stay local. Publishing is a separate action.');
    if (guarded) {
      put(submitButton, 'Start reviewer session');
      const budget = unbounded.checked ? 'No session limits' : (maxCalls.value || '–') + ' calls · ' +
        (minutes.value || '–') + ' min' + (inputBudget.value ? ' · ' + inputBudget.value + ' input tokens (soft limit)' : '');
      put(scopeInfo, batch ? h('strong', { class: 'err' }, 'Choose exactly one PR.') : [
        h('strong', {}, target), ' · ', !experiment && ticket.value.trim() ? 'Requires approved SPEC ' + ticket.value.trim() : 'Diff only',
        h('div', { class: 'small' }, budget, ' · Manual decision'), destination]);
      return;
    }
    put(submitButton, batch ? 'Start '+numbers.length+' reviews' : 'Start review');
    put(scopeInfo, h('strong', {}, target), batch ? ' · One PR at a time' : '',
      ' · ', depth === 'quick' ? 'Quick triage · No requirement grading' : 'Deep audit',
      ' · ', workers.value, ' workers',
      isDemoMode() ? null : reviewLimitSummary(state.config.review_limits, batch),
      local ? h('div', { class: 'small muted' }, 'Local report only. No pull request will be created.') : destination);
  }
  reviewer.addEventListener('change', updateScope);
  study.addEventListener('change',()=>{unbounded.checked=false;updateScope();});
  unbounded.addEventListener('change',updateScope);
  for (const field of [pr, ticket, workers, base, mode, maxCalls, minutes, inputBudget]) field.addEventListener('input', updateScope);
  for (const radio of [deepRadio,quickRadio]) radio.addEventListener('change',updateScope);
  const options = h('summary', {});
  const updateOptions = () => {
    const enabled = Object.keys(flags).filter(k => boxes[k].checked && (k !== 'refresh' || source.value !== 'local'));
    put(options, 'Run options · ' + workers.value + ' workers', enabled.length ? ' · ' + enabled.map(k => flags[k]).join(', ') : '');
  };
  for (const input of [workers, ...Object.values(boxes)]) input.addEventListener('input', updateOptions);
  updateOptions();
  const syncSource = () => {
    updateOptions();
    const local = source.value === 'local';
    prPart.hidden = local;
    localPart.hidden = !local;
    pr.required = !local;
    pr.disabled = local;
    base.disabled = dir.disabled = !local;
    dir.required = local;
    clearBranch();
    updateScope();
    boxes.refresh.closest('label').hidden = local;
  };
  source.addEventListener('change', syncSource);
  if (!state.config.repos.length) source.value = 'local';
  const submit = async (e) => {
    e.preventDefault();
    if (submitButton.disabled) return;
    const send = async fn => {
      submitButton.disabled = true;
      try { await fn(); } finally { submitButton.disabled = false; }
    };
    if (source.value === 'local') {
      const body = { dir: dir.value.trim(), base: base.value.trim() || 'main', mode: mode.value, workers: Number(workers.value) || undefined, freeReview: depth === 'quick' };
      for (const k of Object.keys(flags)) if (k !== 'refresh') body[k] = boxes[k].checked;
      return send(() => startJob(api('POST', '/api/reviews/local', body), 'Local review'));
    }
    const {numbers} = reviewScope(pr.value,false);
    if (!numbers.length || numbers.some(n => !Number.isSafeInteger(n) || n < 1)) return toast('Enter positive PR numbers.');
    if (reviewer.checked) {
      if (!/^[1-9]\d*$/.test(pr.value.trim())) return toast('Choose one PR number.');
      return send(() => startJob(api('POST', '/api/reviews', {
        reviewer: true, requestId: crypto.randomUUID().replaceAll('-', ''), repo: repo.value, pr: numbers[0],
        workers: Number(workers.value), ...(study.value?{study:study.value}:{ticket:ticket.value.trim()||undefined}),
        ...(study.value&&unbounded.checked?{unbounded:true}:{
          maxCalls:Number(maxCalls.value),minutes:Number(minutes.value),
          ...(inputBudget.value?{inputBudget:Number(inputBudget.value)}:{}),
        }),
      }), 'Reviewer session'));
    }
    if (numbers.length > 20) return toast('Choose up to 20 PRs.');
    const specByPr = Object.fromEntries(numbers.map(n => [n, specRow(n).choice()]));
    const body = { repo: repo.value, workers: Number(workers.value) || undefined, freeReview: depth === 'quick' };
    for (const k of Object.keys(flags)) body[k] = boxes[k].checked;
    if (numbers.length > 1) return send(() => queueReviews({ ...body, prs: numbers, specByPr }));
    const choice = specByPr[numbers[0]];
    return send(() => startJob(api('POST', '/api/reviews', { ...body, pr: numbers[0], ticket: choice.ticket, specText: choice.text, codeOnly: choice.mode === 'code' }), 'Review'));
  };
  put($main,
    h('div', {class:'row'}, h('h1', {}, 'New review'), h('span',{class:'spacer'}),
      isDemoMode() ? null : h('a',{class:'btn',href:'#/repository'},'Review entire repository')),
    !state.config.repos.length ? h('div', { class: 'notice' }, 'For GitHub reviews, ', h('a', { href: '#/settings/workspace' }, 'add a repository'), '. Local changes can be reviewed directly.') : null,
    h('form', { class: 'stack', onsubmit: submit },
      h('label', { class: 'field' }, 'Review', source),
      prPart,
      localPart,
      h('div', { class: 'field' }, 'Depth', h('div', { class: 'mode-grid' }, deepCard, quickCard)),
      h('details', { class: 'panel fold' }, options,
        h('label', { class: 'field' }, 'Parallel workers', workers),
        h('div', { class: 'checks' }, Object.entries(flags).map(([k, label]) => h('label', {}, boxes[k], ' ' + label)))),
      h('p', { class: 'small muted' }, `Defaults from Settings${state.config.preset ? ` (preset ${state.config.preset})` : ''}: ${state.config.review_mode === 'single-agent' ? 'one reviewer over the whole diff' : 'multi-agent review'}. Opt-outs are recorded in validation.json and shown in the report.`),
      scopeInfo, h('div', {}, submitButton)),
  );
  syncSource();
  loadPrs();
}

function renderNewTicket() {
  const key = h('input', { type: 'text', placeholder: 'Optional with pasted text', pattern: '[A-Z][A-Z0-9]+-[0-9]+' });
  const repo = repoSelect(true);
  const text = h('textarea', { placeholder: 'Paste SPEC, acceptance criteria or Markdown here.' });
  const intake = h('p', { class: 'small muted', role: 'status' });
  const describe = () => {
    text.required = !key.value.trim();
    text.setCustomValidity(text.required && !text.value.trim() ? 'Paste a SPEC or enter a ticket key.' : '');
    put(intake, text.value.trim() ? 'Using pasted text · ' + text.value.length + ' characters' :
      'Without pasted text, ticket intake needs a configured source. ', text.value.trim() ? null : h('a', { href: '#/settings/workspace' }, 'Check ticket source'));
  };
  key.addEventListener('input', describe);
  text.addEventListener('input', describe);
  describe();
  const extract = h('button', { class: 'btn primary', type: 'submit' }, 'Extract requirements');
  const submit = async (e) => {
    e.preventDefault();
    if (extract.disabled) return;
    extract.disabled = true;
    extract.textContent = 'Queuing ticket…';
    try {
      await startJob(api('POST', '/api/tickets', { key: key.value.trim(), repo: repo.value || undefined, text: text.value }), 'Ticket');
    } finally {
      extract.disabled = false;
      extract.textContent = 'Extract requirements';
    }
  };
  put($main, 
    h('h1', {}, 'New SPEC or ticket'),
    h('p', { class: 'muted' }, 'Paste a SPEC without a ticket key. ARW saves the text locally and assigns it a reference. Extraction may use the configured model.'),
    h('form', { class: 'stack', onsubmit: submit },
      h('label', { class: 'field' }, 'Ticket key', key),
      h('label', { class: 'field' }, 'Repository for the analysis (read-only)', repo),
      h('label', { class: 'field' }, 'SPEC or ticket text', text),
      specWritingExample(),
      intake,
      h('div', {}, extract)),
  );
}

// ---------- jobs ----------
function renderTaskBenchmark() {
  const repo=repoSelect(false),pr=h('input',{type:'number',min:1,required:true,placeholder:'PR number'});
  const workers=h('input',{type:'number',min:1,max:8,value:4,required:true});
  const content=h('div',{class:'stack'});
  const load=h('button',{class:'btn',type:'submit'},'Load tasks');
  let generation=0;
  const reset=()=>{generation++;put(content);};
  repo.onchange=pr.oninput=reset;
  async function lookup(event) {
    event.preventDefault();
    reset();
    const seq=generation,repoName=repo.value,number=Number(pr.value);
    load.disabled=true;
    try {
      const info=await api('GET','/api/task-benchmarks?'+new URLSearchParams({repo:repoName,pr:number}));
      if(generation!==seq) return;
      const study=h('select',{},h('option',{value:'B7.1'},'B7.1 · Compact records'),
        h('option',{value:'B7.2'},'B7.2 · Finding repair'),h('option',{value:'B7.3'},'B7.3 · Incremental repair'),h('option',{value:'B7.4'},'B7.4 · Targeted repair & grouped grep'),h('option',{value:'B7.5'},'B7.5 · Scoped reads & checked notes'),h('option',{value:'B7.5.1'},'B7.5.1 · Evidence paths & transport retries'));
      if(info.packets) {
        for(const option of [...study.options]) if(!['B7.5','B7.5.1'].includes(option.value)) option.remove();
        study.value='B7.5';
      }
      const ids=h('input',{type:'text',placeholder:info.packets?'T1, T2':'T1.4, T2.27',autocomplete:'off'});
      const confirmed=h('input',{type:'checkbox'});
      const summary=h('div',{class:'small'}),list=h('div',{class:'benchmark-list'});
      const launch=h('button',{type:'button',class:'btn primary',disabled:true},'Start benchmark');
      const boxes=new Map();
      const selected=()=>ids.value.split(/[\s,]+/).filter(Boolean);
      function update(){
        const values=selected(),unknown=values.filter(id=>!boxes.has(id));
        const duplicate=new Set(values).size!==values.length;
        for(const [id,box] of boxes) box.checked=values.includes(id);
        launch.disabled=!confirmed.checked||!values.length||unknown.length>0||duplicate||!workers.checkValidity()||isDemoMode();
        put(summary,unknown.length?'Unknown tasks · '+unknown.join(', '):duplicate?'Remove duplicate IDs':
          values.length+' selected · '+info.tasks.filter(t=>values.includes(t.id)).reduce((s,t)=>s+t.count,0)+' obligations');
      }
      for(const t of info.tasks){
        const box=h('input',{type:'checkbox',onchange:()=>{
          const set=new Set(selected());
          if(box.checked) set.add(t.id);else set.delete(t.id);
          ids.value=[...set].join(', ');update();
        }});
        boxes.set(t.id,box);
        add(list,h('label',{class:'row'},box,h('strong',{},t.id),t.type+' · '+t.count,t.pending?h('span',{class:'small'},'Open'):null));
      }
      confirmed.onchange=workers.oninput=ids.oninput=update;
      const requestId=crypto.randomUUID().replaceAll('-','');
      launch.onclick=async()=>{
        if(launch.disabled||generation!==seq)return;
        launch.disabled=true;
        try{
          const job=await api('POST','/api/task-benchmarks',{repo:repoName,pr:number,workers:Number(workers.value),
            tasks:selected(),study:study.value,source:info.source,requestId,unbounded:confirmed.checked});
          await refreshJobs();
          location.hash='#/job/'+job.id;
        }catch(err){toast(err.message);update();}
      };
      put(content,h('div',{class:'panel stack'},
        h('strong',{},repoName+' #'+number+' · '+info.head.slice(0,12)+' · '+info.tasks.length+' tasks'),
        h('label',{class:'field'},'Benchmark profile',study),
        h('label',{class:'field'},'Task IDs',ids),summary,
        h('label',{class:'row'},confirmed,' Run Luna without token or time limits'),
        h('div',{class:'row'},launch,h('span',{class:'small muted'},'No change to PR coverage or decisions.')),
        h('details',{},h('summary',{},'Choose from the saved plan'),list)));
      update();
    }catch(err){put(content,h('div',{class:'notice bad'},err.message));}
    finally{load.disabled=false;}
  }
  put($main,h('h1',{},'Task benchmark'),h('p',{},'gpt-6-luna · Historical snapshot'),
    h('p',{class:'muted'},'Start from a sealed review. Integration tasks use the saved dependency gaps without prior findings.'),
    h('form',{class:'row panel',onsubmit:lookup},h('label',{class:'field'},'Repository',repo),
      h('label',{class:'field'},'PR',pr),h('label',{class:'field'},'Workers',workers),load),content);
}

function benchmarkStatus(p,jobStatus){
  if(!p.tasks.length)return h('p',{},'Waiting for benchmark data · '+jobStatus);
  const m=p.metrics,done=p.tasks.filter(t=>t.status==='EXECUTED_PASS').length;
  const interrupted=['failed','cancelled','interrupted'].includes(jobStatus)&&!p.ended;
  const tokens=t=>t.total_tokens==null?'≥ '+fmtNum(t.known_tokens):fmtNum(t.total_tokens);
  return h('section',{class:'panel stack'},
    h('div',{class:'row'},h('strong',{},p.study+' · '+(p.simulated?'Simulation':p.executorOverride?'Custom CODEX_BIN · model unverified':'gpt-6-luna')),statusBadge(interrupted?jobStatus:p.status),
      [p.head?.slice(0,12),p.workers+' workers',fmtMs(p.elapsed),'Unbounded'].filter(Boolean).join(' · ')),
    h('div',{class:'row'},h('strong',{},done+'/'+p.tasks.length+' tasks accepted'),
      [m.attempts+' calls',tokens(m)+' tokens',(m.cached==null?'–':fmtNum(m.cached))+' cached',(m.output==null?'–':fmtNum(m.output))+' output',
        ...(['B7.2','B7.3','B7.4','B7.5','B7.5.1'].includes(p.study)&&!p.tasks.some(t=>t.type==='packet')?[p.tasks.reduce((n,t)=>n+t.recoveries,0)+' quote repairs across submissions']:[])].join(' · ')),
    repairSummary(p.repairs),
    h('div',{class:'vp-wrap benchmark-table'},table(['Task','Status','Obligations','Findings','Rejected findings','Calls','Repair calls','Tokens','Worker time'],
      p.tasks.map(t=>[t.id,statusBadge(interrupted&&t.status==='running'?jobStatus:t.status),
        t.saved+'/'+t.count,t.findings.length,t.rejected??'–',t.metrics.attempts,t.repairs?.calls??'–',tokens(t.metrics),
        t.active?'In progress':t.metrics.worker_ms==null?'–':fmtMs(t.metrics.worker_ms)]))),
    h('div',{class:'small muted'},'Task acceptance only · no official coverage. ≥ marks incomplete token counts.'),
    p.error?h('div',{class:'notice bad'},p.error):null,
    p.tasks.filter(t=>t.findings.length||t.errors.length||t.diagnostics.length).map(t=>
      h('div',{class:'small'},h('strong',{},t.id),
        (t.possibleDuplicates||[]).map(pair=>h('div',{class:'notice'},'Possible duplicate · '+pair.ids.join(' / ')+
          (pair.draft?' · unresolved draft':' · both retained'))),
        t.findings.map(f=>h('div',{},f.severity+' · '+f.id+' · '+f.title)),
        [...new Set([...t.diagnostics,...t.errors])].map(message=>h('div',{class:'notice bad'},message)))));
}

function renderJobs() {
  // The queue runs oldest first; position 1 runs next.
  const waiting = state.jobs.filter((j) => j.status === 'queued').sort((a, b) => String(a.queued_at).localeCompare(String(b.queued_at)));
  const position = new Map(waiting.map((j, i) => [j.id, i + 1]));
  const cancel = (j) => async () => {
    await api('POST', `/api/jobs/${j.id}/cancel`, {});
    toast(`${j.title}: cancel requested`);
    await refreshJobs();
    renderJobs();
  };
  put($main,
    h('h1', {}, 'Jobs'),
    h('div', { class: 'row' }, [...new Set(state.jobs.map(j => j.status))].map(status =>
      h('span', { class: 'chip' }, state.jobs.filter(j => j.status === status).length + ' ' + status))),
    h('p', { class: 'muted small' }, `Jobs run one at a time, oldest first${waiting.length ? ` · ${waiting.length} waiting` : ''}. You can also run the displayed command in a terminal.`),
    state.jobs.length ? h('table', {},
      h('thead', {}, h('tr', {}, ['Job', 'Status', 'Queued', 'Finished', 'Command', ''].map((c) => h('th', {}, c)))),
      h('tbody', {}, [...new Set(['running','queued','awaiting','failed','succeeded','cancelled',...state.jobs.map(j => j.status)])].flatMap(status => {
        const jobs = status === 'queued' ? waiting : state.jobs.filter(j => j.status === status);
        if (!jobs.length) return [];
        return [h('tr',{},h('th',{colspan:6,scope:'rowgroup'},statusText(status)+' · '+jobs.length)),
        jobs.map((j) => h('tr', {},
        h('td', {}, h('a', { href: `#/job/${j.id}` }, `${j.kind} ${j.title}`)),
        h('td', {}, statusBadge(j.status), position.has(j.id) ? h('span', { class: 'small muted' }, ` #${position.get(j.id)} in queue`) : null),
        h('td', { class: 'small muted' }, fmtTime(j.queued_at)),
        h('td', { class: 'small muted' }, fmtTime(j.finished_at)),
        h('td', {}, h('details', { class: 'fold' }, h('summary', {}, 'Show command'), h('code', {}, j.command))),
        h('td', {}, ['queued', 'running'].includes(j.status) ? h('button', { class: 'btn danger', onclick: cancel(j) }, 'Cancel') : null)))];
      }))) : h('p', { class: 'muted' }, 'No jobs yet.'),
  );
  state.viewTimer?.();
  const signature = () => JSON.stringify(state.jobs.map(j => [j.id, j.status]));
  const shown = signature();
  state.viewTimer = pollVisible(() => { if (location.hash === '#/jobs' && signature() !== shown) renderJobs(); }, 3000);
}

// The log streams over Server-Sent Events as the job writes it.
function requestFieldForm(repos,nest=false) {
  const repo=h('select',{required:true},h('option',{value:''},'Choose repository'),
    repos.map(value=>h('option',{value},value)));
  const base=h('input',{type:'text',required:true,maxlength:180,placeholder:'main'});
  const head=h('input',{type:'text',required:true,maxlength:180,value:'HEAD'});
  const file=h('input',{type:'text',required:true,maxlength:240,placeholder:nest?'server/src':'api/openapi.json'});
  const status=h('p',{role:'status'}),start=h('button',{type:'submit',class:'btn primary'},nest?'Compare NestJS fields':'Compare request fields');
  const form=h('form',{onsubmit:async e=>{
    e.preventDefault();
    if (start.disabled) return;
    const body={mode:nest?'dto-fields':'request-fields',repo:repo.value,base:base.value.trim(),head:head.value.trim(),file:file.value.trim()};
    if (body.base===body.head) { status.textContent='Choose different revisions.'; return; }
    start.disabled=true;
    status.textContent='Resolving both local revisions…';
    try {
      const job=await api('POST','/api/discovery',body);
      await refreshJobs();
      if (form.isConnected) location.hash='#/job/'+job.id;
    } catch (err) { status.textContent=err.message; }
    finally { start.disabled=false; }
  }},h('label',{},'API repository',repo),
    h('label',{},nest?'Source folder containing controllers/ and dtos/':'OpenAPI JSON path from repository root',file),
    h('div',{class:'pair-cells'},h('label',{},'Baseline revision',base),h('label',{},'Current revision',head)),
    start,status);
  if (nest) return h('details',{class:'panel'},h('summary',{},h('strong',{},'Compare NestJS inputs without OpenAPI')),
    h('p',{},'See which field names appeared or disappeared in request DTOs. Select the same source folder in both revisions.'),
    h('p',{class:'muted'},'Reads *.controller.ts and *.dto.ts using optional route parsers. Assumes src/ imports point to this folder. Jobs store names and locations locally.'),form);
  return h('details',{class:'panel'},h('summary',{},h('strong',{},'Compare required JSON fields across revisions')),
    h('p',{},'Find changes to request bodies in one OpenAPI 3.0 or 3.1 JSON file. No client checkout needed.'),
    h('p',{class:'muted'},'Use the same path in both revisions. Requires optional route parsers. Jobs keep local field names and line numbers.'),form);
}

function peerFields(a,b) {
  return Array.isArray(a) && Array.isArray(b) && a.length===5 && b.length===5 &&
    ((a[0]==='request-fields' && b[0]==='dto-fields') || (a[0]==='dto-fields' && b[0]==='request-fields')) &&
    typeof a[1]==='string' && a[1].length>0 && a[2]!==a[3] && [2,3].every(i=>/^[a-f0-9]{40}$/.test(a[i])) &&
    [1,2,3].every(i=>a[i]===b[i]);
}

// Index only what the reports actually show. Matching labels are navigation hints,
// never proof that the published schema describes the running handler.
function requestRouteShape(key) {
  return key.replace(/\/\{[^/{}]+\}(?=\/|$)/g,'/{}');
}

function fieldGroups(reports) {
  if (reports.length===2 && !peerFields(reports[0].args,reports[1].args)) throw Error();
  const index=reports.map(({args,requests,dtos})=>{
    const api=args[0]==='request-fields';
    if (api ? !requests || dtos : args[0]!=='dto-fields' || !dtos || requests) throw Error();
    const {changes,gaps}=requests||dtos;
    const counts=new Map();
    const route=key=>api?key:key.replace(/\/:([a-zA-Z_]\w*)(?=\/|$)/g,'/{$1}');
    const shape=key=>requestRouteShape(route(key));
    for (const {key} of [...changes,...gaps]) {
      const k=shape(key);
      counts.set(k,(counts.get(k)||0)+1);
    }
    const rows=changes.map(row=>({
      api,row,handler:api?row.id:row.method,key:route(row.key),
      names:(api?row.fields:row.added.concat(row.removed)).map(f=>f.name),
      unique:counts.get(shape(row.key))===1
    }));
    return rows;
  });
  const [first,second=[]]=index;
  const candidates=new Map(second.filter(x=>x.unique).map(x=>[x.key,x]));
  const used=new Set();
  const groups=first.map(x=>{
    const other=x.unique && candidates.get(x.key);
    if (!other || !x.handler || other.handler!==x.handler) return [x];
    used.add(other);
    return [x,other];
  });
  return groups.concat(second.filter(x=>!used.has(x)).map(x=>[x]));
}

function fieldEvidence(report,job,signal) {
  const [,repo,base,head]=report.args;
  const peers=state.jobs.filter(j=>j.id!==job.id && j.kind==='discovery' && j.status==='succeeded' &&
    peerFields(report.args,j.args));
  const counterpart=report.requests?'NestJS':'OpenAPI';
  const pick=h('select',{},h('option',{value:''},'This report only'),peers.map(j=>
    h('option',{value:j.id},j.args[4]+' · '+fmtTime(j.finished_at)+' · '+j.id)));
  const status=h('p',{role:'status'}),output=h('div',{});
  let version=0;
  pick.addEventListener('change',async()=>{
    const request=++version;
    put(output,fieldView([report]));
    status.textContent='';
    if (!pick.value) return;
    const other=peers.find(j=>j.id===pick.value);
    status.textContent='Checking both saved reports…';
    try {
      const [current,peer]=await Promise.all([job,other].map(j=>
        api('GET','/api/jobs/'+encodeURIComponent(j.id)+'/flows',undefined,signal)));
      if (signal?.aborted || version!==request) return;
      if (JSON.stringify(current)!==JSON.stringify(report) || JSON.stringify(peer.args)!==JSON.stringify(other.args)) throw Error();
      put(output,fieldView([current,peer]));
      status.textContent='Showing both reports. Matching names and routes are clues only. Verify the runtime mapping.';
    } catch {
      if (!signal?.aborted && version===request) {
        pick.value='';
        status.textContent='Could not verify both reports. Showing the original snapshot only. Reopen the jobs to check their status.';
      }
    }
  });
  put(output,fieldView([report]));
  return h('section',{class:'flow-discovery'},h('h2',{},report.requests?'Request field changes':'NestJS input changes'),
    h('p',{},repo),h('details',{},h('summary',{},'Pinned revisions'),h('p',{},'Baseline · '+base),h('p',{},'Current · '+head)),
    peers.length?h('label',{},'Also show saved '+counterpart+' evidence',pick):
      h('p',{class:'muted'},'To see both sources together, run '+counterpart+' discovery for this repository and the same two commits.'),
    status,output,h('a',{href:'#/discovery'},'Back to business discovery'));
}

function fieldView(reports) {
  const groups=fieldGroups(reports);
  const search=h('input',{type:'search',placeholder:'Route, handler or field'});
  const list=h('div',{}),count=h('p',{role:'status'});
  function draw() {
    const query=search.value.trim().toLowerCase();
    const rows=groups.filter(group=>group.some(x=>[x.row.key,x.handler,...x.names].some(s=>s.toLowerCase().includes(query))));
    count.textContent=rows.length+' of '+groups.length+' change groups shown';
    put(list,rows.map(group=>h('details',{class:'panel'},
      h('summary',{},h('strong',{},group[0].handler),h('code',{},group[0].row.key),
        h('span',{class:'chip'},group.length===2?'Both sources':group[0].api?'OpenAPI':'NestJS'),
        group.map(x=>fieldBadge(x))),
      group.map(x=>h('div',{},h('h3',{},(x.api?'OpenAPI required lists':'NestJS declarations')+' · '+x.row.key),
        x.api?requestEvidence(x.row):dtoEvidence(x.row))),
      h('p',{},'Check callers and replay an older request in a test environment before changing clients.'))));
  }
  search.addEventListener('input',draw);
  draw();
  return h('div',{},reports.map(({args,requests,dtos})=>{
    const {compared,changes,gaps}=requests||dtos;
    return h('div',{},h('strong',{},(requests?'OpenAPI · ':'NestJS · ')+args[4]),
      h('p',{},compared?changes.length+' changed · '+compared+(requests?' operations compared · '+gaps.length+' not compared':' handlers compared'):
        requests?'No comparable request schemas. Check the selected file and coverage gaps.':'No comparable handlers. Check the folder and route declarations.'),
      h('p',{},requests?'Checks explicit top-level required lists and body flags only.':
        'Checks direct field names only. '+gaps.length+' unpaired or unsupported declarations across both revisions. Custom decorators may go undetected.'),
      coverageGaps(gaps));
  }),h('p',{},'Validation, runtime routing and client compatibility remain unverified.'),
    groups.length?[h('label',{},'Find a field change',search),count,list]:null);
}

function fieldBadge({api,row:r}) {
  const chip=s=>h('span',{class:'chip'},s);
  if (!api) return chip('Declarations · '+r.added.length+' added · '+r.removed.length+' removed');
  const added=r.fields.filter(f=>f.after==='required').length;
  return [added?chip(added+' added to required list'):null,
    r.fields.length>added?chip((r.fields.length-added)+' off required list'):null,
    r.before.body!==r.after.body?chip('Body rule changed'):null];
}

function dtoEvidence(r) {
  const cite=(label,r)=>h('div',{},h('strong',{},label),h('p',{},r.file+' · line '+r.line),
    h('p',{},r.type+' · '+r.dto+' · line '+r.dtoLine));
  const fields=(label,values)=>values.length?h('div',{},h('strong',{},label),
    values.map(f=>h('p',{},h('bdi',{},f.name),' · line '+f.line))):null;
  return [fields('New declarations in current DTO',r.added),fields('Only in baseline DTO',r.removed),
    h('div',{class:'pair-cells'},cite('Baseline',r.before),cite('Current',r.after))];
}

function requestEvidence(r) {
  const labels={required:'Listed as required',unlisted:'Declared, not listed as required',undeclared:'Not directly declared'};
  const field=(f,k)=>labels[f[k]]+(f[k+'Line']?' · line '+f[k+'Line']:'');
  const cite=(name,r)=>h('div',{},h('strong',{},name),h('p',{},'Operation · line '+r.operation),
    h('p',{},r.schema+' · line '+r.line),h('p',{},r.required?'Required list · line '+r.required:'No required list'),
    h('p',{},r.body?'Body required':'Body optional'));
  return [
    r.before.body!==r.after.body?h('p',{},r.after.body?'Request body now required':'Request body now optional'):null,
    r.fields.map(f=>h('div',{class:'length-pair'},h('bdi',{},h('strong',{},f.name)),
      h('div',{class:'pair-cells'},h('div',{},'Baseline · '+field(f,'before')),h('div',{},'Current · '+field(f,'after'))))),
    h('div',{class:'pair-cells'},cite('Baseline',r.before),cite('Current',r.after))];
}

function coverageGaps(gaps) {
  if (!gaps.length) return null;
  const missing=h('div',{});
  let offset=0;
  function more() {
    const chunk=gaps.slice(offset,offset+50);
    offset+=chunk.length;
    missing.append(...chunk.map(g=>h('p',{},h('strong',{},g.key),' · '+g.reason,
      g.side?' · '+g.side+' · '+g.file+' · line '+g.line:null)));
    next.hidden=offset>=gaps.length;
  }
  const next=h('button',{type:'button',class:'btn',onclick:more},'Show more gaps');
  more();
  return h('details',{class:'panel'},h('summary',{},'Not compared ('+gaps.length+')'),missing,next);
}

function clientOperationForm(side) {
  const form=h('form',{}), status=h('p',{role:'status'});
  const inputs={};
  function field(key,label,example,optional=false) {
    const input=h('input',{type:'text',required:!optional,maxlength:240,placeholder:example});
    inputs[key]=input;
    return h('label',{},label,input);
  }
  const web=side('TypeScript web'), mobile=side('Dart mobile'), server=side('NestJS server');
  web.box.append(field('web','Client file','src/queries/orders.ts'),
    field('sdk','SDK import','@shop/client'),field('helper','asMutation import (optional)','#lib/client.ts',true));
  mobile.box.append(field('mobile','Client file','lib/orders.dart'),
    field('dart','API import','package:shop/api.dart'));
  server.box.append(field('server','Controller file','src/orders.controller.ts'),
    field('api','OpenAPI 3 JSON file','openapi.json'),field('prefix','Path group','/orders'),
    h('p',{class:'muted'},'If the controller uses a RouteKey enum, provide both fields below.'),
    field('enums','RouteKey file (optional)','src/enum.ts',true),
    field('enumModule','RouteKey import (optional)','src/enum.js',true));
  const start=h('button',{type:'submit',class:'btn primary'},'Find client references');
  const sides={web,mobile,server};
  const scope=h('select',{},h('option',{value:'both'},'Web and mobile'),
    h('option',{value:'web'},'Web only'),h('option',{value:'mobile'},'Mobile only'));
  scope.addEventListener('change',()=>{
    for (const [key,s] of Object.entries({web,mobile})) {
      s.box.hidden=scope.value!=='both' && scope.value!==key;
      for (const el of s.box.querySelectorAll('input,select')) el.disabled=s.box.hidden;
    }
    status.textContent='';
  });
  for (const s of Object.values(sides)) {
    s.repo.required=true;
    s.ref.required=true;
  }
  form.addEventListener('submit',async e=>{
    e.preventDefault();
    if (start.disabled) return;
    const body={mode:'client-operations',files:{}};
    if (scope.value!=='both') body.client=scope.value;
    for (const [key,input] of Object.entries(inputs)) if (!input.disabled) body.files[key]=input.value.trim();
    for (const [key,s] of Object.entries(sides)) if (!s.box.hidden) body[key]={repo:s.repo.value,ref:s.ref.value.trim()};
    if (Boolean(body.files.enums)!==Boolean(body.files.enumModule)) {
      status.textContent='Fill both RouteKey fields or leave both empty.';
      return;
    }
    start.disabled=true;
    status.textContent='Resolving local revisions…';
    try {
      const job=await api('POST','/api/discovery',body);
      await refreshJobs();
      if (form.isConnected) location.hash='#/job/'+job.id;
    } catch (err) { status.textContent=err.message; }
    finally { start.disabled=false; }
  });
  return h('details',{class:'panel'},h('summary',{},h('strong',{},'Find web and mobile clients for an API')),
    h('p',{},'Select one or both clients and a server. Repositories may be shared. Use paths from each repository root and copy import names without quotes.'),
    h('p',{},'Checks POST, PUT, PATCH and DELETE under one path group. Requires optional route parsers. No build or model call. Jobs save paths, imports and line numbers locally.'),
    put(form,h('label',{},'Clients to check',scope),h('div',{class:'pair-cells'},web.box,mobile.box),server.box,start,status));
}

// Job arguments are pinned by discovery.js. Keep all file and module choices fixed.
function sameClientScope(a,b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length!==b.length ||
      !(a.length===17 || (a.length===18 && ['web','mobile'].includes(a[17])))) return false;
  const omitted=a[17]==='web'?[3,4,8,13]:a[17]==='mobile'?[1,2,7,12,14]:[];
  return a[0]==='client-operations' && a.every((value,i)=>omitted.includes(i)
    ? value==='' && b[i]==='' : [2,4,6].includes(i)
      ? [value,b[i]].every(x=>typeof x==='string' && /^[a-f0-9]{40}$/.test(x))
      : typeof value==='string' && value===b[i]);
}

function clientChanges(base,current) {
  if (!sameClientScope(base.args,current.args)) throw Error();
  function index(rows) {
    const map=new Map();
    for (const r of rows) {
      for (const role of ['web','mobile']) {
        if (base.args[17] && role!==base.args[17] ? r[role]!==null : !Array.isArray(r[role])) throw Error();
      }
      const key=r.verb.toUpperCase()+' '+r.route;
      if (map.has(key)) throw Error();
      map.set(key,r);
    }
    return map;
  }
  const left=index(base.operations), right=index(current.operations);
  const changes=[];
  for (const key of new Set([...left.keys(),...right.keys()])) {
    const before=left.get(key), after=right.get(key);
    const labels=[];
    if (!before) labels.push('Only in current');
    else if (!after) labels.push('Only in baseline');
    else {
      if (before.id!==after.id) labels.push('Operation ID changed');
      if (before.unique!==after.unique) labels.push('ID availability changed');
      for (const [name,n,m] of [['Web',before.web?.length,after.web?.length],
        ['Mobile',before.mobile?.length,after.mobile?.length],['Server',Number(!!before.server),Number(!!after.server)]]) {
        if (n!==m) labels.push(name+' '+n+' → '+m);
      }
    }
    if (labels.length) changes.push({key,labels,before,after});
  }
  return changes;
}

function clientComparison(report,job,signal,baseline) {
  const {args}=report;
  const roles=[['Web',2],['Mobile',4],['Server',6]].filter(([,i])=>args[i]);
  const refs=roles.map(([,i])=>h('input',{type:'text',required:true,maxlength:180,value:args[i]}));
  const status=h('p',{role:'status'});
  const start=h('button',{type:'submit',class:'btn primary'},'Run and compare');
  const form=h('form',{onsubmit:async e=>{
    e.preventDefault();
    if (start.disabled) return;
    const fields=['web','mobile','server','api','prefix','sdk','dart','helper','enums','enumModule'];
    const body={mode:'client-operations',files:Object.fromEntries(fields.map((k,i)=>[k,args[i+7]]))};
    if (args[17]) body.client=args[17];
    if (args[17]) for (const key of args[17]==='web'?['mobile','dart']:['web','sdk','helper']) delete body.files[key];
    roles.forEach(([role,i],j)=>{body[role.toLowerCase()]={repo:args[i-1],ref:refs[j].value.trim()};});
    if (roles.every(([role,i])=>body[role.toLowerCase()].ref===args[i])) {
      status.textContent='Change at least one revision or choose a saved baseline.';
      return;
    }
    start.disabled=true;
    status.textContent='Resolving revisions…';
    try {
      const next=await api('POST','/api/discovery',body);
      await refreshJobs();
      if (!signal?.aborted && form.isConnected) location.hash='#/job/'+next.id+'?baseline='+encodeURIComponent(job.id);
    } catch (err) { status.textContent=err.message; }
    finally { start.disabled=false; }
  }},h('p',{},'Change only the revisions you want to check. Other sources stay pinned. This starts a local discovery job using the same files and imports.'),
    roles.map(([role,i],j)=>h('label',{},role+' revision · '+args[i-1],refs[j])),start,status);
  const matches=state.jobs.filter(j=>j.id!==job.id && j.kind==='discovery' && j.status==='succeeded' &&
    sameClientScope(args,j.args));
  const pick=h('select',{},h('option',{value:''},'Choose a saved report'),matches.map(j=>
    h('option',{value:j.id},fmtTime(j.finished_at)+' · '+roles.map(([role,i])=>role+' '+j.args[i].slice(0,8)).join(' · '))));
  const output=h('div',{'aria-live':'polite'});
  let version=0;
  const unavailable=()=>put(output,h('p',{class:'notice'},'Comparison unavailable. Check both reports and their file selections. The current report is below.'));
  async function compare() {
    const request=++version;
    if (!pick.value) return put(output);
    const other=matches.find(j=>j.id===pick.value);
    if (!other) return unavailable();
    put(output,h('p',{},'Checking both reports…'));
    try {
      const [base,current]=await Promise.all([other,job].map(j=>
        api('GET','/api/jobs/'+encodeURIComponent(j.id)+'/flows',undefined,signal)));
      if (signal?.aborted || version!==request) return;
      if (JSON.stringify(base.args)!==JSON.stringify(other.args) || JSON.stringify(current)!==JSON.stringify(report)) throw Error();
      const changes=clientChanges(base,current);
      const show=(label,r)=>h('div',{},h('b',{},label),!r?h('p',{},'Outside this report'):
        [h('p',{},r.id||'Unknown operation ID',r.unique?'':' · ID unavailable or ambiguous'),
          h('ul',{},[[args[10],[r.api]],[args[7],r.web],[args[8],r.mobile],[args[9],r.server?[r.server]:[]]].filter(([file])=>file).map(
            ([file,lines])=>h('li',{},file+' · '+(lines.length?'lines '+lines.join(', '):'no supported reference'))))]);
      put(output,h('h3',{},changes.length?changes.length+' operations with different references or IDs':
        'No reference count, operation ID or route differences found.'),
        h('p',{},'Baseline → current. Only the selected files are compared. Line moves are ignored. Missing references do not prove a feature was removed. Check behavior separately.'),
        h('details',{},h('summary',{},'Compare pinned revisions'),roles.map(([role,i])=>h('p',{},
          role+' · '+args[i-1]+' · '+base.args[i]+(base.args[i]===args[i]?' (same)': ' → '+args[i]))),
          h('a',{href:'#/job/'+other.id},'Open baseline report')),
        changes.map(x=>h('details',{class:'panel'},h('summary',{},h('b',{},x.key),' · '+x.labels.join(', ')),
          h('div',{class:'pair-cells'},show('Baseline',x.before),show('Current',x.after)))));
    } catch { if (!signal?.aborted && version===request) unavailable(); }
  }
  pick.addEventListener('change',compare);
  if (baseline) {
    if (matches.some(j=>j.id===baseline)) { pick.value=baseline; compare(); }
    else unavailable();
  }
  return h('section',{class:'panel'},h('h3',{},'Compare client references'),
    h('details',{},h('summary',{},'Check other revisions with these files'),form),
    matches.length?h('label',{},'Saved baseline',pick):null,output);
}

function requestPeer(client,args) {
  return Array.isArray(args) && args.length===5 && args[0]==='request-fields' &&
    args[1]===client[5] && args[3]===client[6] && args[4]===client[10] &&
    args.slice(2,4).every(ref=>typeof ref==='string' && /^[a-f0-9]{40}$/.test(ref));
}

function requestLinks(client,fields) {
  if (!requestPeer(client.args,fields.args) || fields.operations || client.requests || client.dtos) throw Error();
  const links=new Map(),index=new Map();
  for (const r of client.operations) {
    const key=r.verb.toUpperCase()+' '+r.route;
    const shape=requestRouteShape(key);
    index.set(shape,index.has(shape)?null:{key,r});
  }
  for (const [{unique,row}] of fieldGroups([fields])) {
    const match=index.get(requestRouteShape(row.key));
    if (unique && match?.key===row.key && match.r.unique && match.r.server && row.id && row.id===match.r.id)
      links.set(match.r,row);
  }
  return links;
}

function clientRequestPicker(report,job,signal,show) {
  const peers=state.jobs.filter(j=>j.kind==='discovery' && j.status==='succeeded' && requestPeer(report.args,j.args));
  if (!peers.length) return h('p',{class:'muted'},'To see request changes here, compare the same OpenAPI file with this server commit as current.');
  const pick=h('select',{},h('option',{value:''},'Client references only'),peers.map(j=>
    h('option',{value:j.id},'From '+j.args[2].slice(0,10)+' · '+fmtTime(j.finished_at)+' · '+j.id)));
  const status=h('p',{role:'status'}),info=h('div',{});
  let version=0;
  pick.addEventListener('change',async()=>{
    const request=++version;
    show(new Map());
    put(info,[]);
    status.textContent='';
    if (!pick.value) return;
    const other=peers.find(j=>j.id===pick.value);
    status.textContent='Checking saved reports…';
    try {
      const [current,fields]=await Promise.all([job,other].map(j=>
        api('GET','/api/jobs/'+encodeURIComponent(j.id)+'/flows',undefined,signal)));
      if (signal?.aborted || version!==request) return;
      if (JSON.stringify(current)!==JSON.stringify(report) || JSON.stringify(fields.args)!==JSON.stringify(other.args)) throw Error();
      const links=requestLinks(report,fields);
      const {changes,gaps}=fields.requests;
      put(info,h('p',{},'OpenAPI · '+fields.args[4]+' · '+fields.args[2]+' → '+fields.args[3]),
        h('p',{},'Check the payload at each listed call. Missing links do not rule out impact.'),
        coverageGaps(gaps));
      show(links);
      status.textContent=links.size+' of '+changes.length+' changed API operations matched in this report. '+gaps.length+' API gaps.';
    } catch {
      if (!signal?.aborted && version===request) {
        pick.value='';
        put(info,[]);
        show(new Map());
        status.textContent='Could not verify both reports. Showing client references only. Reopen the jobs and try again.';
      }
    }
  });
  return h('div',{},h('label',{},'Show saved request changes',pick),status,info);
}

function callSearchForm(job,args,id) {
  const clients=['web','mobile'].filter((_,i)=>args[1+2*i]);
  const client=h('select',{},clients.map(value=>h('option',{value},value==='web'?'Web':'Mobile')));
  const folder=h('input',{type:'text',required:true,maxlength:240,placeholder:'src/lib'});
  const start=h('button',{class:'btn',type:'submit'},'Search folder');
  const status=h('p',{role:'status'});
  const form=h('form',{onsubmit:async e=>{
    e.preventDefault();
    if (start.disabled) return;
    start.disabled=true;
    try {
      const next=await api('POST','/api/discovery',{mode:'client-search',from:job.id,id,role:client.value,root:folder.value.trim()});
      await refreshJobs();
      if (form.isConnected) location.hash='#/job/'+next.id;
    } catch (err) { status.textContent=err.message; }
    finally { start.disabled=false; }
  }},h('label',{},'Client to search',client),h('label',{},'Folder from repository root',folder),
    h('p',{class:'muted'},'Search the pinned client for '+id+' in .ts or .dart files. Up to 512 files, 8 MiB total, 512 KiB each and 100 sites.'),
    start,status);
  return h('details',{},h('summary',{},'Find other call sites'),form);
}

function callSearchResult({args,search}) {
  const [,role,folder,id]=args, a=args.slice(4), web=role==='web',i=web?1:3;
  const sdk=web?a[12]:a[13];
  const groups=new Map();
  for (const site of search.sites) {
    if (!groups.has(site.file)) groups.set(site.file,{helper:site.helper,lines:[]});
    groups.get(site.file).lines.push(site.line);
  }
  const status=h('p',{role:'status'});
  let busy=false;
  async function check(file,helper) {
    if (busy) return;
    busy=true;
    status.textContent='Starting a new report…';
    const files={server:a[9],api:a[10],prefix:a[11],enums:a[15],enumModule:a[16],
      ...(web?{web:file,sdk,helper}:{mobile:file,dart:sdk})};
    try {
      const next=await api('POST','/api/discovery',{mode:'client-operations',client:role,
        [role]:{repo:a[i],ref:a[i+1]},server:{repo:a[5],ref:a[6]},files});
      await refreshJobs();
      if (status.isConnected) location.hash='#/job/'+next.id;
    } catch (err) { status.textContent=err.message; }
    finally { busy=false; }
  }
  return h('section',{class:'flow-discovery'},h('h2',{},'Possible calls to '+id),
    h('p',{},search.sites.length+(search.sites.length===1?' possible call':' possible calls')+
      ' in '+groups.size+(groups.size===1?' file':' files')+'.'),
    h('p',{},search.mentions+' of '+search.files+' files contained the name under '+folder+'.'),
    h('p',{},(web?'Web':'Mobile')+' · '+a[i]+' · '+a[i+1]+' · '+sdk),
    h('p',{},'Server · '+a[5]+' · '+a[6]+' · '+a[10]+' · '+a[11]),
    h('p',{},'Only literal names and supported import and call patterns are checked. Aliases, other wrappers or unsupported syntax can hide calls.'),
    groups.size?h('p',{},'Check each import before starting a separate report for this client and server. A match does not prove execution.'):
      h('p',{class:'notice'},'No supported call found here. Check other folders and wrappers before ruling out impact.'),
    status,[...groups].map(([file,{helper,lines}])=>h('section',{class:'panel'},
      h('h3',{},file),h('p',{},(lines.length===1?'Line · ':'Lines · ')+lines.join(', ')),
      helper?h('p',{},'Detected asMutation import · '+helper+' · verify its behavior'):null,
      h('button',{type:'button',class:'btn',onclick:()=>check(file,helper)},'Check this file with the server'))),
    h('a',{href:'#/discovery'},'Back to business discovery'));
}

function clientOperationResult(report,job,signal,baseline) {
  const {args,operations}=report;
  const [,w,ws,m,ms,s,ss,web,mobile,server,apiFile,prefix,sdk,dart,helper,enums,enumModule]=args;
  const both=!args[17], client=args[17]==='web'?'Web':'Mobile';
  function gaps(r) {
    return [web && !r.web.length && 'web',mobile && !r.mobile.length && 'mobile',!r.server && 'server'].filter(Boolean);
  }
  const linked=operations.filter(r=>!gaps(r).length).length;
  let links=new Map();
  const search=h('input',{type:'search',placeholder:'Operation, route or changed field'});
  const results=h('div',{}),count=h('p',{role:'status'});
  function draw() {
    const q=search.value.trim().toLowerCase();
    const rows=operations.filter(r=>[r.id,r.route,r.verb,...(links.get(r)?.fields.map(f=>f.name)||[])].some(v=>v?.toLowerCase().includes(q)));
    count.textContent=rows.length+' of '+operations.length+' operations shown';
    put(results,rows.map(r=>{
      const missing=gaps(r);
      const change=links.get(r);
      const site=(name,file,lines)=>h('li',{},h('b',{},name+' · '),file,
        lines.length?' · lines '+lines.join(', '):' · no unique supported link');
      return h('details',{class:'panel'},h('summary',{},h('strong',{},r.id||'Unknown operation ID'),
        h('span',{class:'chip'},missing.length?'Missing '+missing.join(', '):both?'Both clients and server':client+' and server'),
        h('code',{},r.verb.toUpperCase()+' '+r.route),change?fieldBadge({api:true,row:change}):null),
        change?h('div',{},h('h3',{},'Request changes'),requestEvidence(change)):null,
        !r.unique?h('p',{class:'notice'},'Missing, unsupported or duplicate operation ID. Links withheld.'):null,
        h('ul',{},site('OpenAPI',apiFile,[r.api]),web?site('Web',web,r.web):null,mobile?site('Mobile',mobile,r.mobile):null,
          site('Server decorator and method',server,r.server?[r.decorator,r.server]:[]),
          r.enumLine?site('RouteKey',enums,[r.enumLine]):null),
        h('p',{},missing.length?'Check missing links manually before excluding a client from testing.':
          'Retest '+(both?'both clients':'the selected client')+' against the selected server. Verify requests and responses at these sites.'),
        r.unique && r.id?callSearchForm(job,args,r.id):null);
    }));
  }
  search.addEventListener('input',draw);
  draw();
  return h('section',{class:'flow-discovery'},h('h2',{},'Client references for '+prefix),
    both?null:h('p',{},h('strong',{},client+' and server'),web?' · Mobile not checked':' · Web not checked'),
    h('p',{},operations.length?linked+' of '+operations.length+' operations have references in '+
      (both?'both clients':'the selected client')+' and the server.':
      'No POST, PUT, PATCH or DELETE operations found. Check the path group in your OpenAPI file.'),
    h('p',{},'Static matches in the selected files only. A name match cannot prove a request ran or changed data. Other clients and indirect calls may be missing.'),
    h('details',{},h('summary',{},'Pinned revisions and imports'),
      web?h('p',{},'Web · '+w+' · '+ws+' · '+sdk+(helper?' · '+helper:'')):null,
      mobile?h('p',{},'Mobile · '+m+' · '+ms+' · '+dart):null,
      h('p',{},'Server · '+s+' · '+ss+(enumModule?' · '+enumModule:''))),
    clientComparison(report,job,signal,baseline),
    clientRequestPicker(report,job,signal,value=>{links=value;draw();}),
    operations.length?h('label',{},'Find an operation',search):null,count,results,
    h('a',{href:'#/discovery'},'Back to business discovery'));
}

function renderDiscovery() {
  const repos = state.config.repos;
  const status = h('p',{role:'status'});
  const side = name=>{
    const repo = h('select',{'aria-label':name+' repository'},h('option',{value:''},'Choose repository'),
      repos.map(value=>h('option',{value},value)));
    const ref = h('input',{type:'text','aria-label':name+' revision',value:'HEAD',maxlength:'180'});
    return {repo,ref,box:h('section',{class:'panel'},h('h2',{},name),
      h('label',{},'Repository',repo),h('label',{},'Branch or commit',ref))};
  };
  const client = side('Angular client'), server = side('Java server');
  const maven = h('input',{type:'checkbox'});
  const inspect = h('button',{class:'btn',type:'button',onclick:async ()=>{
    if (!server.repo.value) { status.textContent = 'Choose a Java server repository.'; return; }
    inspect.disabled = start.disabled = true;
    status.textContent = 'Resolving server revision…';
    try {
      const job = await api('POST','/api/discovery',{mode:'java-scope',maven:maven.checked,server:server.repo.value,
        serverRef:server.ref.value.trim()});
      await refreshJobs();
      if (inspect.isConnected) location.hash = '#/job/'+job.id;
    } catch (err) { status.textContent = err.message; }
    finally { inspect.disabled = start.disabled = false; }
  }},'Inspect Java scope');
  server.box.append(h('p',{},'Find source folders and OpenAPI files from Git paths. No client or JDK needed.'),
    h('label',{class:'pom-option'},maven,'Check Maven declarations'),
    h('p',{class:'muted'},'Optional. Reads the nearest pom.xml for each OpenAPI path. Requires route parsers. No build.'),inspect);
  const start = h('button',{class:'btn primary',type:'button',onclick:async ()=>{
    if (!client.repo.value || !server.repo.value || client.repo.value === server.repo.value) {
      status.textContent = 'Choose two different repositories.';
      return;
    }
    inspect.disabled = start.disabled = true;
    status.textContent = 'Resolving local commits…';
    try {
      const job = await api('POST','/api/discovery',{client:client.repo.value,clientRef:client.ref.value.trim(),
        server:server.repo.value,serverRef:server.ref.value.trim()});
      await refreshJobs();
      if (start.isConnected) location.hash = '#/job/'+job.id;
    } catch (err) { status.textContent = err.message; }
    finally { inspect.disabled = start.disabled = false; }
  }},'Discover flows');
  put($main,h('div',{class:'flow-discovery'},
    h('a',{href:'#/'},'← Review inbox'),h('h1',{},'Business discovery'),
    h('p',{},'Inspect local source without a PR, SPEC or model.'),
    h('p',{},'Use HEAD, a local branch such as master, a remote-tracking ref such as refs/remotes/origin/main, or a full commit ID. No fetch. Uncommitted edits are excluded.'),
    requestFieldForm(repos),
    requestFieldForm(repos,true),
    clientOperationForm(side),
    h('h2',{},'Trace Angular writes through OpenAPI to Java services and repositories'),
    repos.length < 2 ? h('p',{class:'notice'},'For flow tracing, add two local checkouts in ',h('a',{href:'#/settings/workspace'},'Workspace settings'),'.') : null,
    h('div',{class:'pair-cells'},client.box,server.box),
    h('p',{},'Requires the optional route parsers. Java tracing needs JDK 11+. Jobs keep local source excerpts.'),
    start,status,h('a',{href:'#/jobs'},'Open previous jobs')));
}

// Older reports have no readback. A declaration on its own cannot prove
// what was requested, whether the caller has access, or what was persisted.
function readbackCheck(row) {
  const {operation,refs} = row.readback || {};
  const api = row.steps[2];
  if (!api?.file || !row.steps[1] || !['put','patch'].includes(row.verb) ||
      !/\/\{[\w-]+\}$/.test(row.route) || typeof operation !== 'string' || !/^[\w.-]{1,150}$/.test(operation) ||
      !Array.isArray(refs) || refs.length !== 3) return null;
  const quotes = [row.route+':','get:','operationId: '+operation];
  if (!quotes.every((quote,i)=>{
    const ref = refs[i];
    return ref?.file === api.file && Number.isSafeInteger(ref.line) && ref.line > 0 &&
      (!i || ref.line > refs[i-1].line) && ref.quote === quote;
  })) return null;
  return {refs,route:'GET '+row.route+' · '+operation,
    instruction:'After processing finishes, use the same path IDs with an authorized test account. '+
      'Check that the response identifies the same record. Compare the saved field with the request and the reloaded screen.'};
}

function readbackHint({args},row) {
  const check = readbackCheck(row);
  if (!check) return null;
  return h('section',{class:'readback-hint'},
    h('h3',{},'How can I check the saved value?'),
    h('code',{},check.route),h('p',{},check.instruction),
    h('p',{class:'muted'},'Manual check · Not run. OpenAPI declares this GET. Access and persistence are unverified.'),
    h('details',{},h('summary',{},'Inspect API sources'),
      h('p',{class:'small muted'},args[2]+' · '+args[3]),
      check.refs.map(ref=>h('div',{},h('div',{class:'small muted'},ref.file+':'+ref.line),
        h('pre',{class:'code'},ref.quote)))));
}

// Keep the on-screen draft and its plain-text copy on the same evidence.
// A flow is a static candidate. No part of this view records a SPEC decision.
function flowBrief({args,gaps},row) {
  const [entry,request,operation,action,store] = row.steps;
  const {form,branches} = row;
  const clean = value=>String(value).replace(/[\s\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g,' ').trim();
  const title = clean(row.summary || row.method);
  const route = row.verb.toUpperCase()+' '+(row.route || '(path unknown)');
  const refs = new Set();
  function source(side,ref) {
    const at = side+' · '+ref.file+':'+ref.line;
    refs.add(at);
    return at;
  }
  row.steps.forEach((ref,i)=>{ if (ref) source(i<2 ? 'Client' : 'API',ref); });
  const observed = [
    entry ? 'Client component · '+entry.label : 'Entry point unknown. Confirm how the request starts.',
    route+' · '+(request?.label || 'client call unknown')+' → '+(operation?.label || 'API operation unknown'),
    'Server path · '+(action?.label || 'service call unknown')+' → '+(store?.label || 'storage call unknown'),
  ];
  const inputs = [], tests = [
    row.verb === 'delete' ? 'Use a disposable record in a test environment. Record its initial state.' :
      'Prepare test data in an isolated environment and record the initial state.',
    (entry ? 'Try the action from '+entry.label : 'Confirm the entry point before testing')+
      '. Compare the actual request with '+route+'. Record the response and check persisted state after reloading.',
  ];
  const check = readbackCheck(row);
  if (check) {
    for (const ref of check.refs) source('API',ref);
    tests.push('OpenAPI declares '+check.route+'. '+check.instruction);
  }
  if (branches) {
    for (const ref of [...branches.next,...branches.error]) source('Client',ref);
    // Only summarize simple, complete lines. Never execute or copy expressions.
    const nav = branches.next.map(r=>/^this\.router\.navigate\(\[['"](\/[\w/-]+)['"](?:,\s*[\w.()]+)?\]\);$/.exec(r.quote)).find(Boolean);
    const error = branches.error.map(r=>/^(?:error:\s*(?:\(error\)|error)\s*=>\s*)?this\.(\w+)\.set\(String\(error\)\);?$/.exec(r.quote)).find(Boolean);
    const after = branches.kind === 'await' ? 'After the request resolves' : 'On a stream value';
    observed.push(after+(nav ? ' · client requests navigation under '+nav[1]+'.' : ' · inspect the linked client callback.'));
    observed.push((branches.kind === 'await' ? 'On an exception in the try block' : 'On a stream error')+
      (error ? ' · client sets local state '+error[1]+'. Check whether a message appears.' : ' · inspect the linked error handler.'));
    if (nav) tests.push('Check the destination under '+nav[1]+' and confirm the correct record or list is shown.');
  } else observed.push('Response handling unknown. Confirm both normal and error paths.');
  for (const gap of gaps) observed.push('Unresolved · '+clean(gap));
  if (form) {
    const fields = new Map();
    for (const link of form.links) source('Client',link);
    for (const rule of form.rules) {
      if (!fields.has(rule.field)) fields.set(rule.field,[]);
      fields.get(rule.field).push(rule.label);
      for (const ref of rule.refs) source('Client',ref);
    }
    for (const [field,labels] of fields) {
      inputs.push(field+' · '+labels.join(', '));
      if (labels.includes('Required')) tests.push('Leave '+field+' empty'+
        (labels.includes('No whitespace-only value') ? ', then try spaces alone' : '')+'. Check the message and whether a request is sent.');
    }
    for (const ref of form.unknown) inputs.push('Needs manual review · '+source('Client',ref));
  }
  if (!inputs.length) inputs.push('Input checks unknown. Confirm any required fields.');
  const limits = [];
  for (const pair of row.lengthPairs || []) {
    for (const ref of pair.refs) source('API',ref);
    const differing = pair.cases.filter(c=>c.client !== c.api).map(c=>c.n);
    limits.push(pair.field+' · Form '+pair.client.join('–')+' · API '+pair.api.join('–')+
      '. Try '+pair.cases.map(c=>c.n).join(', ')+'.'+(differing.length ? ' Different limits at '+differing.join(', ')+'.' : ''));
  }
  if (row.dateCheck) {
    const {field,refs:locations} = row.dateCheck;
    for (const ref of locations) source('Client',ref);
    observed.push(field+' · The form action formats this date as YYYY-MM-DD before passing the object to the HTTP service.');
    tests.push(dateTest(field));
  }
  if (limits.length) tests.push('Try the listed ASCII lengths separately in the form and API. Check the serialized value. Same-name fields may be transformed.');
  tests.push('Simulate a failed request. Check the message, retained input and whether retrying changes data twice.');
  const sections = [
    ['Source observations',observed],
    ['Client input checks',inputs],
    ...(limits.length ? [['Test lengths · declarations only',limits]] : []),
    ['Manual test plan · Not run',tests],
    ['Confirm with the product owner',['Who can perform this action? What should change and what must remain unchanged?',
      'What should happen if the response is lost and the user tries again?']],
    ['Source locations',['Client · '+args[0]+' @ '+args[1],'API · '+args[2]+' @ '+args[3],...refs]],
  ];
  const status = 'Draft from source · Not approved · Runtime behavior unverified';
  const text = [status,'Action · '+title,...sections.map(([name,items])=>name+'\n'+items.map(t=>'• '+clean(t)).join('\n'))].join('\n\n');
  return h('details',{class:'flow-brief'},h('summary',{},'Read or copy the flow brief'),
    h('p',{class:'muted'},status),h('h3',{},title),
    h('button',{type:'button',class:'btn',onclick:()=>copyText(text,'Flow brief copied')},'Copy flow brief'),
    h('p',{class:'small muted'},'Includes local source paths and revision IDs. Review before sharing.'),
    sections.map(([name,items],i)=>h(i === sections.length-1 ? 'details' : 'section',{},
      h(i === sections.length-1 ? 'summary' : 'h4',{},name),
      h(items === tests ? 'ol' : 'ul',{},items.map(t=>h('li',{},clean(t)))))));
}

// A duplicate is unresolved even if its first occurrence looks like a match.
function flowIndex(rows,key) {
  const map=new Map();
  for (const row of rows) {
    const id=key(row);
    if (id) map.set(id,map.has(id) ? null : row);
  }
  return map;
}
function flowKey(r) { return r.route && r.steps[2]?.label && JSON.stringify([r.verb,r.route,r.method,r.steps[2].label]); }
function flowLabel(r) { return r.method+' · '+r.verb.toUpperCase()+' '+(r.route || 'unknown route'); }

function flowDelta(base,current) {
  if ([0,2].some(i=>base.args[i] !== current.args[i])) throw Error('Choose the same repositories in the same roles.');
  const left=flowIndex(base.flows,flowKey), right=flowIndex(current.flows,flowKey);
  const changes=[], gaps=[];
  let fields=0, writes=0;
  function bounds(row,pair) {
    if (!pair?.refs?.length) return null;
    const rules=row.form?.rules.filter(r=>r.field === pair.field && r.bound);
    if (!rules || rules.length !== 2 || rules.some(r=>!r.refs?.length)) return null;
    const range=([min,max],refs)=>({min,max,refs});
    return {client:range(pair.client,rules.flatMap(r=>r.refs)),api:range(pair.api,pair.refs)};
  }
  for (const row of base.flows) {
    if (!left.get(flowKey(row)) || !right.get(flowKey(row))) gaps.push('Baseline · '+flowLabel(row)+' · no unique match');
  }
  for (const row of current.flows) {
    const old=left.get(flowKey(row)), name=flowLabel(row);
    if (!old || !right.get(flowKey(row))) {
      gaps.push('Current · '+name+' · no unique match');
      continue;
    }
    const [a,b]=[old,row].map(r=>flowIndex(r.lengthPairs || [],p=>p.field));
    const names=new Set([...a.keys(),...b.keys()]);
    if (!names.size) gaps.push(name+' · no paired length limits');
    const start=fields;
    for (const field of names) {
      const from=bounds(old,a.get(field)), to=bounds(row,b.get(field));
      if (!from || !to) {
        gaps.push(name+' · '+field+' · missing or ambiguous limits');
        continue;
      }
      fields++;
      for (const side of ['client','api']) {
        const before=from[side], after=to[side];
        if (before.min !== after.min || before.max !== after.max) {
          changes.push({name,field,side,before,after,samples:requestSamples(before,after)});
        }
      }
    }
    if (fields > start) writes++;
  }
  return {changes,gaps,fields,writes};
}

// A cross-version pairing is evidence only when that exact report exists.
// Never splice form and API values from different runs.
async function releaseReports(base,current,jobs,signal) {
  const [client,c,server,s]=current.args;
  async function read(label,args) {
    const matches=jobs.filter(j=>j.kind==='discovery' && j.status==='succeeded' &&
      JSON.stringify(j.args)===JSON.stringify(args));
    if (!matches.length) return {label,args,gap:'No saved report. Run discovery for these commits.'};
    if (matches.length>1 && (!matches[0].flowDigest || matches.some(j=>j.flowDigest!==matches[0].flowDigest))) {
      return {label,args,gap:'Multiple reports. Inspect the jobs before comparing.'};
    }
    try {
      const report=await api('GET','/api/jobs/'+encodeURIComponent(matches[0].id)+'/flows',undefined,signal);
      if (JSON.stringify(report.args)===JSON.stringify(args)) return {label,args,report};
    } catch { /* Keep the other combinations visible. */ }
    return {label,args,gap:'Report unavailable or changed. Run discovery again.'};
  }
  return [
    {label:'Current pair',args:current.args,report:current},
    ...await Promise.all([
      read('Baseline client + current API',[client,base.args[1],server,s]),
      read('Current client + baseline API',[client,c,server,base.args[3]])
    ]),
    {label:'Baseline pair',args:base.args,report:base}
  ];
}

function releaseFields(pairs) {
  const rows=new Map();
  const evidence=refs=>refs?.length && refs.every(r=>r?.file && r.quote && Number.isSafeInteger(r.line) && r.line>0);
  const valid=r=>Array.isArray(r) && r.length===2 && r.every(v=>Number.isSafeInteger(v) && v>=0) && r[0]<=r[1];
  pairs.forEach(({report},i)=>{
    if (!report) return;
    const writes=flowIndex(report.flows,flowKey);
    for (const row of report.flows) {
      const key=flowKey(row);
      if (!key) continue;
      const fields=flowIndex(row.lengthPairs || [],p=>p.field);
      for (const [field,p] of fields) {
        const id=JSON.stringify([key,field]);
        if (!rows.has(id)) rows.set(id,{field,name:flowLabel(row),cells:Array(pairs.length).fill(null)});
        if (!writes.get(key) || !p || !valid(p.client) || !valid(p.api) || p.refs?.length!==3 || !evidence(p.refs)) continue;
        const rules=row.form?.rules?.filter(r=>r.field===field && r.bound);
        if (rules?.length!==2 || !['minLength','maxLength'].every((bound,k)=>
          rules.some(r=>r.bound===bound && r.limit===p.client[k] && evidence(r.refs)))) continue;
        rows.get(id).cells[i]={client:p.client,api:p.api,formRefs:rules.flatMap(r=>r.refs),apiRefs:p.refs,
          different:p.client.some((v,k)=>v!==p.api[k])};
      }
    }
  });
  const rank=r=>r.cells.some(c=>c?.different) ? 0 : r.cells.includes(null) ? 1 : 2;
  return [...rows.values()].sort((a,b)=>rank(a)-rank(b));
}

function releasePanel(base,current,signal) {
  if ([1,3].some(i=>base.args[i]===current.args[i])) return null;
  const result=h('div',{}), status=h('p',{role:'status'});
  const range=([a,b])=>a===b ? 'exactly '+a : a+'–'+b;
  function show(pairs) {
    const fields=releaseFields(pairs);
    const pick=h('select',{'aria-label':'Write and field'},fields.map((r,i)=>
      h('option',{value:String(i)},r.field+' · '+r.name)));
    const grid=h('div',{class:'release-grid'}), selected=h('p',{});
    function display(i) {
      const row=fields[i];
      put(selected,row ? row.field+' · '+row.name : '');
      put(grid,pairs.map(({label,args,report,gap},j)=>{
        const cell=row?.cells[j];
        const refs=(title,offset,items)=>h('div',{},h('strong',{},title+' · '+args[offset]),
          items.map(r=>h('div',{},r.file+':'+r.line,h('pre',{class:'code'},r.quote))));
        return h('section',{class:'panel'},h('h4',{},label),
          h('div',{class:'small muted'},'Client '+args[1].slice(0,10)+' · API '+args[3].slice(0,10)),
          cell ? [
            h('p',{},h('strong',{class:cell.different ? 'notice' : ''},cell.different ? 'Different length limits' : 'Same length limits')),
            h('p',{},'Form '+range(cell.client)+' · API '+range(cell.api))
          ] : h('p',{class:'notice'},gap || 'Unknown · no unique write and field with both sources.'),
          (report?.gaps || []).map(g=>h('p',{class:'notice'},g)),
          h('details',{},h('summary',{},cell ? 'Inspect sources' : 'Check revisions'),
            h('div',{},args[0]+' · '+args[1]),h('div',{},args[2]+' · '+args[3]),
            cell ? [refs('Form',0,cell.formRefs),refs('API',2,cell.apiRefs)] : null));
      }));
    }
    pick.addEventListener('change',()=>display(Number(pick.value)));
    display(0);
    put(status,pairs.filter(p=>p.report).length+' of 4 reports available. '+
      (fields.length ? fields.filter(r=>r.cells.some(c=>c?.different)).length+' of '+fields.length+' fields differ in at least one pair.' : 'No paired fields to compare.'));
    put(result,fields.length ? h('label',{},'Write and field',pick) : null,selected,grid,
      h('p',{class:'muted'},'Compare declared lengths only. Test the form and API separately before relying on runtime behavior.'));
  }
  const button=h('button',{class:'btn',type:'button',onclick:async()=>{
    button.disabled=true;
    put(status,'Reading saved reports…');
    put(result);
    try {
      const pairs=await releaseReports(base,current,state.jobs,signal);
      if (!signal?.aborted && button.isConnected) show(pairs);
    } catch { put(status,'Cannot compare these reports. Check the saved jobs.'); }
    finally { button.disabled=false; }
  }},'Compare all four pairs');
  return h('section',{class:'flow-brief'},h('h3',{},'Mixed client and API versions'),
    h('p',{},'Compare declared lengths if one side ships first. Uses saved reports only.'),button,status,result);
}


function flowComparison(job,current,signal) {
  const options=state.jobs.filter(j=>j.kind === 'discovery' && j.status === 'succeeded' && j.id !== job.id &&
    j.args[0] === current.args[0] && j.args[2] === current.args[2]);
  if (!options.length) return h('p',{class:'muted'},'Run discovery again for the same repositories to compare length limits.');
  const pick=h('select',{'aria-label':'Baseline discovery job'},h('option',{value:''},'Choose a saved report'),
    options.map(j=>h('option',{value:j.id},'Client '+j.args[1].slice(0,10)+' · API '+j.args[3].slice(0,10)+' · '+j.id)));
  const output=h('div',{}), status=h('p',{role:'status'});
  const range=r=>r.min === r.max ? 'exactly '+r.min : r.min+'–'+r.max;
  function show(base) {
    const {changes,gaps,fields,writes}=flowDelta(base,current);
    const versions=[base,current].map(({args},i)=>h('div',{},h('b',{},i ? 'Current' : 'Baseline'),
      [0,2].map(k=>h('div',{},args[k]+' · '+args[k+1]))));
    const cards=changes.map(({name,field,side,before,after,samples})=>{
      const offset=side === 'api' ? 2 : 0;
      return h('details',{class:'length-pair'},
        h('summary',{},h('strong',{},field+' · '+(offset ? 'API' : 'Form')+' '+range(before)+' → '+range(after)),
          h('code',{},name)),
        h('ul',{},samples.removed.length ? h('li',{},'Only within baseline limits: '+samples.removed.join(', ')) : null,
          samples.added.length ? h('li',{},'Only within current limits: '+samples.added.join(', ')) : null,
          h('li',{},samples.common == null ? 'No shared length.' : 'Within both limits: '+samples.common)),
        h('details',{},h('summary',{},'Inspect both sources'),[before,after].map(({refs},i)=>{
          const args=[base,current][i].args;
          return h('div',{},h('b',{},(i ? 'Current' : 'Baseline')+' · '+args[offset]+' · '+args[offset+1]),
            refs.map(r=>h('div',{},r.file+':'+r.line,h('pre',{class:'code'},r.quote))));
        })));
    });
    put(output,releasePanel(base,current,signal),h('details',{},h('summary',{},'Compared revisions'),versions),
      base.gaps.map(g=>h('p',{class:'notice'},'Baseline · '+g)),
      current.gaps.map(g=>h('p',{class:'notice'},'Current · '+g)),
      cards.length ? h('p',{},'Try the sample lengths in ASCII through the form and directly through the API. Check what was sent, the response and the saved value after reloading.') : null,
      cards,gaps.length ? h('details',{},h('summary',{},'Not compared ('+gaps.length+')'),h('ul',{},gaps.map(g=>h('li',{},g)))) : null,
      h('p',{class:'muted'},'Only paired length limits are compared. Other fields, rules and runtime behavior are unchecked.'));
    put(status,(fields ? changes.length+' changed limits' : 'No comparable limits')+' · '+fields+' field pairs across '+writes+' of '+current.flows.length+' current writes.');
  }
  let revision=0;
  pick.addEventListener('change',async()=>{
    const version=++revision;
    put(output);
    put(status,pick.value ? 'Loading baseline…' : '');
    if (!pick.value) return;
    try {
      const base=await api('GET','/api/jobs/'+encodeURIComponent(pick.value)+'/flows',undefined,signal);
      if (version === revision && !signal?.aborted) show(base);
    } catch (err) {
      if (version === revision && !signal?.aborted) put(status,err.message);
    }
  });
  return h('details',{class:'flow-comparison'},h('summary',{},'Compare with a saved report'),
    h('label',{},'Baseline for length limits',pick),status,output);
}


function dateTest(field) {
  return 'For '+field+', choose a date such as 4 March. Try the picker and typed input separately. Compare the displayed date, request body and value after reload. Check how ambiguous input is handled.';
}

// These are user observations, never evidence for the review or its gates.
function compareField({expected,sent,read,code,same,done}) {
  const hasValue = s=>typeof s === 'string' && s.length > 0 && !/[\r\n]/.test(s);
  const pair = (a,b)=>!hasValue(a) || !hasValue(b) ? 'Unknown' : a === b ? 'Same' : 'Different';
  const response = !/^[2-5]\d\d$/.test(code) ? 'Unknown' :
    code === '202' ? 'Accepted' : code.startsWith('2') ? '2xx' : 'Non-2xx';
  const fresh = same === true && done === true ? read : null;
  const pairs = [pair(expected,sent),pair(sent,fresh),pair(expected,fresh)];
  const next = [];
  if (pairs[0] === 'Different') next.push('Check how the client prepared the request.');
  if (pairs[1] === 'Different') next.push('Check the response and fetch the record again.');
  if (!next.length && pairs[2] === 'Different') next.push('Capture the outgoing value to locate the difference.');
  return {response,pairs,next};
}

function fieldCheck(row) {
  const text = ()=>h('textarea',{rows:1,autocomplete:'off',spellcheck:'false',autocorrect:'off',autocapitalize:'none'});
  const expected = text(), sent = text(), read = text();
  const code = h('input',{type:'text',inputmode:'numeric',autocomplete:'off'});
  const same = h('input',{type:'checkbox',autocomplete:'off'});
  const done = h('input',{type:'checkbox',autocomplete:'off'});
  const output = h('div',{role:'status','aria-atomic':'true'});
  const labels = ['Expected vs request','Request vs readback','Expected vs readback'];
  const fields = [expected,sent,read,code];
  function clear() {
    for (const el of fields) el.value = '';
    same.checked = done.checked = false;
    put(output);
  }
  function update(event) {
    if (fields.includes(event.target)) same.checked = done.checked = false;
    const {response,pairs,next} = compareField({expected:expected.value,sent:sent.value,read:read.value,
      code:code.value,same:same.checked,done:done.checked});
    const message = response === 'Accepted' ? 'HTTP 202 · Check again after processing finishes.' :
      response === '2xx' ? 'HTTP 2xx · Check the stored value separately.' :
      response === 'Non-2xx' ? 'Outside 2xx · Inspect the response and check for side effects.' :
      code.value ? 'Enter an HTTP status from 200 to 599.' : 'HTTP status unknown.';
    put(output,h('p',{},message),
      [expected,sent,read].some(el=>/[\r\n]/.test(el.value)) ? h('p',{class:'notice'},'Use one line per value. Multiline values are unknown.') : null,
      pairs.map((result,i)=>h('div',{class:'field-pair'},labels[i],h('strong',{},result))),
      next.length ? h('p',{class:'notice'},next.join(' ')) : null,
      read.value && !(same.checked && done.checked) ? h('p',{},'Confirm both checks above to compare the readback.') : null);
  }
  const panel = h('details',{class:'field-check',oninput:update},
    h('summary',{},'Compare a field after a manual test'),
    h('p',{},'Use test data only. Compare one field in the same format. Spaces count. Leave missing values blank.'),
    h('div',{class:'field-values'},
      h('label',{},'Expected value',expected),h('label',{},'Sent in request',sent),
      h('label',{},'Read after reload',read),h('label',{},'HTTP status (optional)',code)),
    h('label',{},same,'I checked the same record and field.'),
    h('label',{},done,'Processing finished before I read it again.'),
    output,h('button',{class:'btn',type:'button',onclick:()=>{ clear(); expected.focus(); }},'Clear values'),
    h('p',{class:'small muted'},'Local comparison only. Closing this check or the write clears it. Values stay out of the brief and report.'));
  // A quick close and reopen can coalesce into one toggle event. Observe
  // removals of the open attribute even if the final state is open again.
  const observer = new MutationObserver(records=>{
    for (const {target,oldValue} of records) {
      if (oldValue === null) continue;
      clear();
      if (target === row) panel.open = false;
    }
  });
  for (const el of [panel,row]) observer.observe(el,{attributeFilter:['open'],attributeOldValue:true});
  return panel;
}

window.addEventListener('pagehide',()=>{
  for (const el of document.querySelectorAll('.field-check textarea, .field-check input, .bulk-check textarea, .bulk-check input')) {
    if (el.type === 'checkbox') el.checked = false;
    else el.value = '';
  }
  for (const el of document.querySelectorAll('.field-check [role="status"], .bulk-check .bulk-output')) put(el);
});


function dateEvidence(check) {
  if (!check) return null;
  const labels = ['Read form data','Format date','Pass object','Receive argument','Send body'];
  return h('details',{class:'date-check'},h('summary',{},'Check '+check.field+' · formatted as YYYY-MM-DD'),
    h('p',{},dateTest(check.field)),
    h('p',{class:'muted'},'Source only. The input format, actual request and saved date are unverified.'),
    check.refs.map((r,i)=>h('div',{},h('b',{},labels[i]),h('div',{class:'small muted'},r.file+':'+r.line),
      h('pre',{class:'code'},r.quote))));
}

// A field name is a lookup key within this report, never a join between writes.
function citedFormFields(row) {
  const fields = new Map();
  for (const rule of row.form?.rules || []) {
    if (!rule.field || !rule.refs?.length) continue;
    if (!fields.has(rule.field)) fields.set(rule.field,[]);
    fields.get(rule.field).push(rule.label);
  }
  return fields;
}

function fieldSummary(row,name,labels) {
  const pairs = row.lengthPairs?.filter(pair=>pair.field === name);
  const pair = pairs?.length === 1 && pairs[0];
  const range = pair?.refs?.length && pair.api;
  const valid = Array.isArray(range) && range.length === 2 && range.every(Number.isSafeInteger) &&
    range[0] >= 0 && range[0] <= range[1];
  const length = valid ? (range[0] === range[1] ? 'exactly '+range[0] : range.join('–')) : 'unknown';
  return h('span',{},h('b',{},name),' · Form · '+labels.join(', ')+' · API length '+length);
}

const flowStepNames = ['Component','Client request','OpenAPI','Controller to service','Service to repository'];

// Locations in a saved report describe the head only. A hit means the
// cited line is in an added range, even when the same code moved.
function flowLineMatches(report,diff) {
  const {args,flows}=report;
  const sha=s=>typeof s==='string' && /^[a-f0-9]{40}$/.test(s);
  const digest=s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
  const repo=s=>typeof s==='string' && /^[\w.-]+\/[\w.-]+$/.test(s);
  if (!Array.isArray(args) || args.length!==4 || !repo(args[0]) || !repo(args[2]) || args[0]===args[2] ||
      !sha(args[1]) || !sha(args[3]) || !Array.isArray(flows) || !flows.length ||
      typeof diff.id!=='string' || !diff.id || !sha(diff.base) || diff.base===diff.head ||
      !digest(diff.context) || !digest(diff.validation) || !Array.isArray(diff.files)) throw Error();
  const side=[0,2].find(i=>args[i]===diff.repo && args[i+1]===diff.head);
  if (side===undefined) throw Error();
  const files=new Map(), matches=[], methods=[];
  let unavailable=0, missingRanges=0;
  for (const {path,added} of diff.files) {
    if (typeof path!=='string' || !path || files.has(path)) throw Error();
    files.set(path,added);
    if (added===null) { unavailable++; continue; }
    if (!Array.isArray(added)) throw Error();
    let end=0;
    for (const range of added) {
      if (!Array.isArray(range) || range.length!==2 || !range.every(Number.isSafeInteger) ||
          range[0]<=end || range[1]<range[0]) throw Error();
      end=range[1];
    }
  }
  function firstRange(ranges,line) {
    let lo=0,hi=ranges.length;
    while (lo<hi) {
      const mid=Math.floor((lo+hi)/2);
      if (ranges[mid][1]<line) lo=mid+1;
      else hi=mid;
    }
    return lo;
  }
  flows.forEach((row,index)=>{
    if (!Array.isArray(row.steps) || row.steps.length!==5) throw Error();
    const candidates=side===0 ? [
      ...row.steps.slice(0,2), ...row.form?.links || [], ...row.form?.unknown || [],
      ...(row.form?.rules || []).flatMap(r=>r.refs), ...row.branches?.next || [],
      ...row.branches?.error || [], ...row.dateCheck?.refs || []
    ] : [...row.steps.slice(2), ...(row.lengthPairs || []).flatMap(p=>p.refs), ...row.readback?.refs || []];
    const unique=new Map();
    for (const ref of candidates) {
      if (ref===null) continue;
      const {file,line,quote}=ref;
      if (typeof file!=='string' || !file || !Number.isSafeInteger(line) || line<1 ||
          typeof quote!=='string' || !quote.trim()) throw Error();
      const ranges=files.get(file);
      if (!ranges?.length) continue;
      const lo=firstRange(ranges,line);
      if (lo===ranges.length || ranges[lo][0]>line) continue;
      const key=file+':'+line;
      if (unique.has(key) && unique.get(key).quote!==quote) throw Error();
      unique.set(key,{file,line,quote});
    }
    if (unique.size) matches.push({index,refs:[...unique.values()].sort((a,b)=>a.file.localeCompare(b.file) || a.line-b.line)});
    if (side!==2 || unique.size) return;
    // Only additional writes. Keep line intervals compact even for large hunks.
    const refs=[];
    for (const step of [3,4]) {
      const ref=row.steps[step], span=ref?.javaRange;
      if (!span || !ref.file.endsWith('.java') || !Number.isSafeInteger(span.start) ||
          !Number.isSafeInteger(span.end) || span.start<1 || span.start>ref.line || span.end<ref.line) {
        missingRanges++;
        continue;
      }
      const {file,line,quote}=ref, ranges=files.get(file);
      if (!ranges?.length) continue;
      for (let i=firstRange(ranges,span.start); i<ranges.length && ranges[i][0]<=span.end; i++) {
        refs.push({step,file,line,quote,start:Math.max(span.start,ranges[i][0]),end:Math.min(span.end,ranges[i][1])});
      }
    }
    if (refs.length) methods.push({index,refs});
  });
  return {matches,methods,missingRanges,unavailable,total:files.size,side};
}

// Same row of the same report, never a join on a route or a method name.
function flowPairMatches(report,client,server,pins) {
  if (client.id===server.id || client.repo.toLowerCase()===server.repo.toLowerCase() ||
      !Array.isArray(pins) || pins.length!==2) throw Error();
  const rows=report.flows.map((_,index)=>({index,client:[],api:[],method:[]}));
  const sides=[client,server].map((diff,i)=>{
    if (['id','repo','base','head','context','validation'].some(k=>pins[i][k]!==diff[k])) throw Error();
    const side=flowLineMatches(report,diff);
    if (side.side!==i*2) throw Error();
    for (const {index,refs} of side.matches) rows[index][i?'api':'client']=refs;
    for (const {index,refs} of side.methods) rows[index].method=refs;
    return side;
  });
  return {client:sides[0],server:sides[1],rows};
}

function showFlowPair(report,diffs,pins,status,output,excerpt) {
  const {client,server,rows}=flowPairMatches(report,...diffs,pins);
  const shared=[],nearby=[],single=[];
  for (const row of rows) {
    if (row.client.length && row.api.length) shared.push(row);
    else if (row.client.length && row.method.length) nearby.push(row);
    else if (row.client.length || row.api.length || row.method.length) single.push(row);
  }
  const source=(side,i)=>h('div',{},
    h('strong',{},(i?'API':'Client')+' · '+diffs[i].repo),
    h('p',{class:side.unavailable?'notice':'small'},side.unavailable+' of '+side.total+' files without a line index'),
    h('code',{},diffs[i].base+' → '+diffs[i].head));
  const quotes=(refs,side)=>!refs.length ? null : h('div',{},
    h('b',{},(side==='api'?'API':'Client')+' · cited lines'),
    refs.map(ref=>h('div',{'data-side':side,'data-file':ref.file,'data-line':ref.line},
      ref.file+':'+ref.line,h('pre',{class:'code'},ref.quote))));
  function card({index,client,api,method}) {
    const row=report.flows[index];
    const label=[client.length && 'Client line',api.length && 'API line',method.length && 'Java method'].filter(Boolean).join(' + ');
    return h('details',{class:'flow-pair panel','data-index':index,'data-method':row.method},
      h('summary',{},h('strong',{},row.summary || row.method),h('span',{class:'chip'},label),
        h('code',{},row.verb.toUpperCase()+' '+(row.route || 'Unknown path'))),
      quotes(client,'client'),quotes(api,'api'),
      method.map(ref=>h('div',{'data-file':ref.file,'data-start':ref.start,'data-end':ref.end},
        h('b',{},'API · '+flowStepNames[ref.step]),
        h('p',{},ref.file+' · cited call at line '+ref.line),
        h('pre',{class:'code'},ref.quote),
        'Added lines '+ref.start+(ref.start===ref.end?'':'–'+ref.end)+' ',excerpt(ref))),
      flowBrief(report,row));
  }
  function group(title,list) {
    return list.length ? h('section',{},h('h4',{},title+' ('+list.length+')'),list.map(card)) : null;
  }
  const none=rows.length-shared.length-nearby.length-single.length;
  put(status,(shared.length+nearby.length)+' of '+rows.length+' writes with matches on both sides. '+
    single.length+' on one side. '+none+' with no match.');
  put(output,h('p',{},'Check the request and response for these writes. A shared location in a flow does not prove '+
    'the changes belong together or work together. A Java method match may be a comment. Check deletions and unindexed files separately.'),
    h('details',{},h('summary',{},'Reviewed revisions'),source(client,0),source(server,1)),
    client.unavailable || server.unavailable ? h('p',{class:'notice'},'Files without a line index. Client '+
      client.unavailable+' of '+client.total+' · API '+server.unavailable+' of '+server.total+'.') : null,
    server.missingRanges ? h('p',{class:'small muted'},'Java method ranges unavailable for '+server.missingRanges+' steps.') : null,
    group('Cited lines in both diffs',shared),group('Client line and surrounding Java method',nearby),
    group('Match on one side',single));
}

function addedLinesToggle({file,start,end},load,stale) {
  const result=h('div',{'aria-live':'polite'});
  let request=0;
  function expand(open) {
    button.setAttribute('aria-expanded',String(open));
    button.textContent=open?'Hide added lines':'Show added lines';
  }
  const button=h('button',{type:'button',class:'linkbtn small','aria-expanded':'false',
    'aria-description':file+' · '+start+(start===end?'':'–'+end),onclick:async()=>{
      if (stale()) return;
      const token=++request;
      if (button.getAttribute('aria-expanded')==='true') {
        expand(false);
        put(result);
        return;
      }
      if (end-start>=40) {
        put(result,'Preview limited to 40 lines. Check this range in the full diff.');
        return;
      }
      expand(true);
      put(result,'Checking the saved diff…');
      const closed=()=>token!==request || stale();
      try {
        const lines=await load({file,start,end},closed);
        if (!closed()) put(result,h('pre',{class:'code','data-added-lines':''},lines.join('\n')));
      } catch {
        if (closed()) return;
        expand(false);
        put(result,'Added lines unavailable. Reload the comparison or check the full diff. Previews are limited to 16 KiB.');
      }
    }},'Show added lines');
  return [button,result];
}

function reviewedDiffPanel(job,report,signal) {
  const available=state.runs.prs.filter(r=>r.complete && r.status==='EXECUTED_PASS' && !r.id.includes('~') &&
    (r.repo===report.args[0] || r.repo===report.args[2]));
  if (!available.length) return null;
  const status=h('p',{role:'status'}), output=h('div',{});
  const option=r=>h('option',{value:r.id},r.repo+' #'+r.pr+' · '+(r.title || r.id));
  const pick=h('select',{'aria-label':'Reviewed diff'},
    h('option',{value:''},'Choose a completed review…'),available.map(option));
  const pair=h('div',{}), other=h('select',{'aria-label':'Other reviewed diff'});
  let version=0;
  function clear() {
    version++;
    put(status);
    put(output);
    compare.disabled=!!signal?.aborted || !pick.value;
  }
  const compare=h('button',{class:'btn',type:'button',disabled:true,onclick:async()=>{
    clear();
    if (signal?.aborted) return;
    const review=available.find(r=>r.id===pick.value);
    if (!review) return;
    const second=other.value, selection=[review];
    if (second) selection.push(available.find(r=>r.id===second && r.repo!==review.repo));
    const token=version;
    const stale=()=>signal?.aborted || token!==version || pick.value!==review.id || other.value!==second;
    compare.disabled=true;
    put(status,second?'Checking both reviews and the saved report…':'Checking the review and saved report…');
    try {
      if (!selection.every(Boolean)) throw Error();
      if (second && review.repo===report.args[2]) selection.reverse();
      const read=view=>Promise.all(selection.map(r=>api('GET','/api/prs/'+encodeURIComponent(r.id)+'?view='+view,undefined,signal)));
      const diffs=await read('flow-lines');
      if (stale()) return;
      if (diffs.some((d,i)=>d.id!==selection[i].id || d.repo!==selection[i].repo)) throw Error();
      // Both line snapshots passed the full guards. Recheck their identities
      // after the slower read, then confirm the discovery report is unchanged.
      const pins=second ? await read('pair-pin') : null;
      if (stale()) return;
      async function checkReport() {
        const current=await api('GET','/api/jobs/'+encodeURIComponent(job.id)+'/flows',undefined,signal);
        if (JSON.stringify(current)!==JSON.stringify(report) || JSON.stringify(job.args)!==JSON.stringify(report.args)) throw Error();
      }
      await checkReport();
      if (stale()) return;
      // Only method matches get a preview. In a pair the API is always last,
      // even if the reviewer picked it first. Never request the whole patch.
      async function loadAdded(range,closed) {
        const keys=['id','repo','base','head','context','validation'];
        const matches=(pin,d)=>keys.every(k=>pin[k]===d[k]);
        const {id,repo,base,head,context,validation}=diffs.at(-1);
        const query=new URLSearchParams({repo,base,head,context,validation,...range});
        const reply=await api('GET','/api/prs/'+encodeURIComponent(id)+'/flow-excerpt?'+query,undefined,signal);
        if (closed()) return;
        const {lines}=reply;
        if (!matches(reply,diffs.at(-1)) || Object.keys(range).some(k=>reply[k]!==range[k]) ||
            !Array.isArray(lines) || lines.length!==range.end-range.start+1 ||
            lines.some(s=>typeof s!=='string' || s.includes('\n')) || new Blob([JSON.stringify(lines)]).size>16384) throw Error();
        if (second) {
          const current=await read('pair-pin');
          if (closed()) return;
          if (!current.every((pin,i)=>matches(pin,diffs[i]))) throw Error();
        }
        await checkReport();
        return lines;
      }
      const excerpt=ref=>addedLinesToggle(ref,loadAdded,stale);
      if (second) return showFlowPair(report,diffs,pins,status,output,excerpt);
      const [diff]=diffs;
      const {matches,methods,missingRanges,unavailable,total,side}=flowLineMatches(report,diff);
      const count=report.flows.length;
      const cards=matches.map(({index,refs})=>{
        const row=report.flows[index];
        return h('details',{class:'flow-hit panel','data-method':row.method},
          h('summary',{},h('strong',{},row.summary || row.method),
            h('span',{class:'chip'},refs.length+(refs.length===1?' cited line':' cited lines')),
            h('code',{},row.verb.toUpperCase()+' '+(row.route || 'Unknown path'))),
          h('p',{},'Cited in the '+(side===0?'client':'API')+' diff'),
          refs.map(ref=>h('div',{'data-file':ref.file,'data-line':ref.line},
            ref.file+':'+ref.line,h('pre',{class:'code'},ref.quote))),
          h('ol',{},row.steps.map((step,i)=>h('li',{},h('b',{},flowStepNames[i]+' · '),step?.label || 'Unknown step'))),
          flowBrief(report,row));
      });
      const nearby=methods.map(({index,refs})=>{
        const row=report.flows[index];
        return h('details',{class:'flow-method panel','data-method':row.method},
          h('summary',{},h('strong',{},row.summary || row.method),
            h('code',{},row.verb.toUpperCase()+' '+(row.route || 'Unknown path'))),
          [3,4].map(step=>{
            const parts=refs.filter(r=>r.step===step);
            if (!parts.length) return null;
            const {file,line,quote}=parts[0], {start,end}=row.steps[step].javaRange;
            return h('div',{},h('b',{},flowStepNames[step]+' · '+row.steps[step].label),
              h('p',{},file+' · declaration '+start+'–'+end),
              h('p',{},'Cited call at line '+line),h('pre',{class:'code'},quote),
              parts.map(part=>h('div',{},h('span',{'data-file':file,'data-start':part.start,'data-end':part.end},
                'Added lines '+part.start+(part.start===part.end?'':'–'+part.end)),' ',excerpt(part))));
          }),flowBrief(report,row));
      });
      put(status,matches.length+' of '+count+' '+(count===1?'write cites':'writes cite')+' added lines. '+
        (methods.length ? methods.length+' more in the same Java method. ' : '')+
        (unavailable ? unavailable+' of '+total+' reviewable files lack a line index.' :
          total+' reviewable '+(total===1?'file':'files')+' indexed.'));
      put(output,h('p',{class:'small muted'},diff.repo+' · '+diff.base+' → '+diff.head),
        unavailable ? h('p',{class:'notice'},'Inspect files without an index separately.') : null,
        h('p',{},'A match can be moved code. Changes elsewhere, including deletions, can still affect these writes. Check the full diff.'),
        cards,
        nearby.length ? h('section',{},h('h4',{},'Other writes with additions in the same Java method'),
          h('p',{},'The cited call is outside the added lines. Check the method for behavior changes. '+
            'An addition may be an annotation, a signature or a comment.'),nearby) : null,
        missingRanges ? h('p',{class:'small muted'},'Missing Java method ranges for '+missingRanges+
          (missingRanges===1?' step.':' steps.')+' Older reports and ambiguous methods can still match cited lines.') : null);
    } catch {
      if (!stale()) put(status,'Comparison unavailable. Check the repository and exact head, then reload the report or choose another review.');
    } finally { if (!stale()) compare.disabled=false; }
  }},'Compare added lines');
  // Navigation can wait for the sidebar while this panel is still visible.
  signal?.addEventListener('abort',clear,{once:true});
  other.addEventListener('change',clear);
  pick.addEventListener('change',()=>{
    clear();
    const first=available.find(r=>r.id===pick.value);
    const options=first ? available.filter(r=>r.repo!==first.repo) : [];
    put(other,h('option',{value:''},'Compare one review only'),options.map(option));
    other.value='';
    put(pair,options.length ? h('label',{},'Include the other repository (optional)',other) : null);
  });
  const panel=h('details',{ontoggle:()=>{ if (!panel.open) clear(); }},
    h('summary',{},'Check a reviewed diff'),
    h('p',{},'Find writes that cite added lines in a saved PR or committed range. For the API, also check the surrounding Java methods when available. Choose the same repository and head as a pinned revision. This checks all writes regardless of filters.'),
    pick,pair,compare,status,output);
  return panel;
}

function discoveryResult(report,job,signal) {
  const {args,flows,gaps} = report;
  const incomplete = r=>r.steps.some(s=>!s);
  const missing = flows.filter(incomplete).length;
  const paired = flows.filter(r=>r.branches).length;
  const dates = flows.filter(r=>r.dateCheck).length;
  const withRules = flows.filter(r=>r.form?.rules.length).length;
  const changed = r=>r.lengthPairs?.some(pair=>pair.differs);
  const compared = flows.filter(r=>r.lengthPairs?.length).length;
  const differences = flows.filter(changed).length;
  function boundaries(row) {
    if (!row.lengthPairs) return null;
    if (!row.lengthPairs.length) return h('p',{class:'muted'},'No paired length limits in this write.');
    const display = ([low,high])=>low === high ? 'exactly '+low : low+'–'+high;
    const result = within=>within ? 'Within' : 'Outside';
    const pairs = [...row.lengthPairs].sort((a,b)=>Number(b.differs)-Number(a.differs));
    return h('section',{},h('h3',{},'Which lengths should I test?'),
      h('p',{},'Only same-name fields with both limits are compared. Use ASCII and check the actual request. Other rules and server behavior remain unverified.'),
      pairs.map(pair=>{
        const ruleRefs = row.form.rules.filter(r=>r.field === pair.field && r.bound).flatMap(r=>r.refs);
        return h('details',{class:'length-pair'},
          h('summary',{},h('b',{},pair.field),' · Form '+display(pair.client)+' · API '+display(pair.api),
            pair.differs ? h('span',{class:'chip'},'Different limits') : null),
          h('p',{},'Try each length in the form and directly against the API. Compare observed results with the declared ranges.'),
          h('table',{},h('caption',{},pair.field+' · length limits only'),
            h('thead',{},h('tr',{},['Length','Form','API'].map(k=>h('th',{scope:'col'},k)))),
            h('tbody',{},pair.cases.map(c=>h('tr',{class:c.client !== c.api ? 'different-limit' : ''},h('th',{scope:'row'},String(c.n)),
              h('td',{},result(c.client)),h('td',{},result(c.api)))))),
          h('details',{},h('summary',{},'Inspect limit sources'),
            [ruleRefs,pair.refs].map((list,i)=>list.map(ref=>h('div',{},
              h('div',{class:'small muted'},args[i*2]+' · '+ref.file+':'+ref.line),
              h('pre',{class:'code'},ref.quote))))));
      }));
  }
  function inputs(form) {
    if (!form) return h('p',{class:'muted'},'Input rules unknown. No supported form linked in this report.');
    const fields = new Map();
    for (const rule of form.rules) {
      if (!fields.has(rule.field)) fields.set(rule.field,[]);
      fields.get(rule.field).push(rule.label);
    }
    const refs = [...form.links,...form.rules.flatMap(r=>r.refs),...form.unknown];
    const evidence = new Map(refs.map(r=>[r.file+':'+r.line,r.quote]));
    return h('section',{},h('h3',{},'What does the form check?'),
      h('p',{},'Client declarations only. Server enforcement and runtime behavior are unverified.'),
      h('ul',{},[...fields].map(([name,labels])=>h('li',{},h('b',{},name+' · '),labels.join(' · ')))),
      form.unknown.length ? h('p',{class:'notice'},'Needs manual review at ',
        form.unknown.map(r=>r.file+':'+r.line).join(', ')) : null,
      h('details',{},h('summary',{},'Inspect form sources'),
        [...evidence].map(([key,quote])=>h('div',{},h('div',{class:'small muted'},args[0]+' · '+key),
          h('pre',{class:'code'},quote)))));
  }
  function followUp(pair) {
    if (!pair) return h('p',{class:'muted'},'Client response handling unknown. No supported pair in this report.');
    function group(title,items) {
      return h('section',{},h('h4',{},title),items.map(item=>h('div',{},
        h('div',{class:'small muted'},args[0]+' · '+item.file+':'+item.line),h('pre',{class:'code'},item.quote))));
    }
    return h('section',{},h('h3',{},'What happens in the client?'),
      h('p',{},'These are possible code paths. They do not confirm the HTTP result or what the user saw.'),
      group(pair.kind === 'await' ? 'After await resolves' : 'On next value',pair.next),
      group(pair.kind === 'await' ? 'If the try block throws' : 'On stream error',pair.error));
  }
  const filter = h('select',{'aria-label':'Flow filter'},
    h('option',{value:'all'},'All writes ('+flows.length+')'),
    dates ? h('option',{value:'dates'},'Date formatting ('+dates+')') : null,
    h('option',{value:'bounds'},'Paired length limits ('+compared+')'),
    h('option',{value:'different'},'Different length limits ('+differences+')'),
    h('option',{value:'rules'},'With input rules ('+withRules+')'),
    h('option',{value:'unknown'},'Unknown client response handling ('+(flows.length-paired)+')'),
    h('option',{value:'gap'},'Missing steps ('+missing+')'),
    ...['post','put','patch','delete'].map(v=>h('option',{value:v},v.toUpperCase())));
  filter.value = 'all';
  const counts = new Map();
  const writes = flows.map(row=>{
    const fields = citedFormFields(row);
    for (const name of fields.keys()) counts.set(name,(counts.get(name)||0)+1);
    return {row,fields};
  });
  const field = h('select',{'aria-label':'Form field'},h('option',{value:''},'All fields'),
    [...counts.keys()].sort().map(name=>h('option',{value:name},name+' ('+counts.get(name)+')')));
  const reset = h('button',{class:'btn',type:'button',onclick:()=>{
    filter.value = 'all';
    field.value = '';
    draw();
    filter.focus();
  }},'Show all writes');
  const results = h('div',{}), count = h('p',{role:'status'});
  function draw() {
    const key = field.value;
    const selected = writes.filter(({row:r,fields})=>(!key || fields.has(key)) && (
      filter.value === 'all' || filter.value === r.verb ||
      (filter.value === 'dates' && r.dateCheck) ||
      (filter.value === 'bounds' && r.lengthPairs?.length) ||
      (filter.value === 'different' && changed(r)) ||
      (filter.value === 'rules' && r.form?.rules.length) ||
      (filter.value === 'unknown' && !r.branches) || (filter.value === 'gap' && incomplete(r))));
    const total = key ? counts.get(key) : flows.length;
    count.textContent = selected.length ? selected.length+' of '+total+' matching '+(total === 1 ? 'write' : 'writes')+(key ? ' for '+key : '') :
      'No writes in this group. Try another filter.';
    reset.hidden = !key && filter.value === 'all';
    // Closing a write also clears any transient manual comparison before removal.
    for (const row of results.children) if (row.open) row.open = false;
    put(results,selected.map(({row:r,fields})=>{
      const checks = h('div',{}), steps = h('ol',{}), response = h('div',{});
      const row = h('details',{class:'panel',ontoggle:()=>{
        if (!row.open || steps.children.length) return;
        put(checks,flowBrief(report,r),dateEvidence(r.dateCheck),readbackHint(report,r),fieldCheck(row),boundaries(r),inputs(r.form));
        put(response,followUp(r.branches));
        put(steps,r.steps.map((step,i)=>h('li',{},h('b',{},flowStepNames[i]+' · '),
          step ? [step.label,h('div',{class:'small muted'},(i<2 ? args[0] : args[2])+' · '+step.file+':'+step.line),
            h('pre',{class:'code'},step.quote)] : h('span',{},'No unique supported link'))));
      }},h('summary',{},h('strong',{},r.summary || r.method),
        r.dateCheck ? h('span',{class:'chip'},'Check date') : null,
        changed(r) ? h('span',{class:'chip'},key ? 'Different limits in this write' : 'Check length limits') : null,
        h('span',{class:'chip'},incomplete(r) ? 'Missing steps' : '5 source references'),
        h('code',{},r.verb.toUpperCase()+' '+(r.route || 'Unknown path')),
        key ? fieldSummary(r,key,fields.get(key)) : null),checks,steps,response);
      return row;
    }));
  }
  filter.addEventListener('change',draw);
  field.addEventListener('change',draw);
  draw();
  return h('section',{class:'flow-discovery'},h('h2',{},'Business flows'),
    h('p',{},(flows.length-missing)+' of '+flows.length+' detected writes have all five source references.'),
    h('p',{},paired+' of '+flows.length+' writes show both client response paths.'),
    flows.some(r=>'dateCheck' in r) ? h('p',{},dates+' of '+flows.length+' writes show a date formatting step. Other date paths are unknown.') : null,
    flows.some(r=>r.lengthPairs) ? h('p',{},compared+' of '+flows.length+' writes have paired length limits. '+differences+' show differences.') : null,
    h('p',{},'Static candidates only. API summaries come from OpenAPI. Matching names do not prove routing, permissions, a database commit or a successful user journey. Suggested GET checks are manual. Read flows and background jobs are not traced.'),
    gaps.map(g=>h('p',{class:'notice'},g)),
    h('details',{},h('summary',{},'Pinned revisions'),h('p',{},args[0]+' · '+args[1]),h('p',{},args[2]+' · '+args[3])),
    reviewedDiffPanel(job,report,signal),
    flowComparison(job,report,signal),
    h('label',{},'Show',filter),
    counts.size ? [h('label',{},'Form field',field),
      h('p',{class:'small muted'},'Counts include all writes with a linked form rule for that exact name. Other uses may be missing. ',
        'Names can mean different things. Show applies to the whole write. Open a write to check sources. ',
        'Changing filters clears manual comparisons.')] : null,
    reset,count,results,h('a',{href:'#/discovery'},'Discover another pair'));
}

function javaScopeResult({args,scope}) {
  const {roots,specs,bytes,otherJava,skipped} = scope;
  const direct = roots.find(row=>row.path === 'src/main/java')?.files || 0;
  const total = roots.reduce((n,row)=>n+row.files,0);
  const gaps = [
    !direct && 'No Java files under the repository’s top-level src/main/java.',
    direct > 1000 && 'More than 1,000 top-level Java files.',
    total > direct && (total-direct)+' Java files in nested roots are outside flow tracing.',
    specs.length !== 1 && 'Flow tracing requires exactly one openapi.yaml or openapi.yml.',
    bytes > 5*1024*1024 && 'The repository listing exceeds the 5 MiB OpenAPI reader limit.'
  ].filter(Boolean);
  const rows = specs.map((path,i)=>({path,ref:scope.maven?.rows?.[i]})).concat(roots);
  function declaration({path,ref}) {
    if (!scope.maven) return 'OpenAPI filename';
    const testPath = /(^|\/)src\/(test|it)\//.test(path);
    return h('div',{},h('strong',{},testPath ? 'Test path · check intended use' : 'OpenAPI filename'),
      ref?.pom ? h('div',{},h('code',{},ref.pom+(ref.line ? ':'+ref.line : ''))) : null,
      h('div',{},ref?.tag ? 'Declared by '+ref.tag+' in a plugin execution.' :
        'Unverified · '+(ref?.gap || scope.maven.gap || 'Declaration unavailable.')));
  }
  const list = h('div',{}), count = h('p',{role:'status'});
  const query = h('input',{type:'search','aria-label':'Filter paths',placeholder:'Filter paths',oninput:()=>draw(0)});
  const more = h('button',{class:'btn',type:'button'},'Show more');
  const draw = offset=>{
    const term = query.value.trim().toLowerCase();
    const matches = rows.filter(row=>row.path.toLowerCase().includes(term));
    if (!offset) put(list);
    const end = Math.min(offset+40,matches.length);
    for (const row of matches.slice(offset,end)) {
      list.append(h('div',{class:'panel'},h('code',{},row.path),h('div',{},
        row.files == null ? declaration(row) : row.files+' Java files · '+row.controllers+
          ' controller names · '+(row.path === 'src/main/java' ? 'Top level' : 'Outside tracing'))));
    }
    count.textContent = end+' of '+matches.length+' matching paths';
    more.hidden = end === matches.length;
    more.onclick = ()=>draw(end);
  };
  draw(0);
  return h('section',{class:'java-scope panel'},h('h2',{},'Java source scope'),
    h('p',{},args[1],' · ',h('code',{},args[2])),
    h('strong',{},total+' Java files across '+roots.length+' source roots · '+specs.length+' OpenAPI files'),
    h('p',{},scope.maven ? 'Git paths and Maven declarations only. A declaration does not prove the API is deployed.' :
      'Git paths only. Controller filenames are clues. No endpoints, calls or behavior verified.'),
    scope.maven && !specs.length ? h('p',{},'No OpenAPI candidates to check against Maven.') : null,
    h('h3',{},'Can I trace this server?'),
    gaps.length ? h('ul',{class:'notice'},gaps.map(g=>h('li',{},g))) :
      h('p',{},'The layout looks eligible. File sizes, syntax and client compatibility still need checking.'),
    h('p',{},otherJava+' other Java files outside src/main/java trees. '+skipped+' links or submodules excluded.'),
    h('a',{href:'#/discovery'},'Back to business discovery'),
    h('h3',{},'Source roots and API candidates'),query,count,list,more);
}

async function loadDiscovery(job,progress,signal,baseline) {
  if (job.kind !== 'discovery' || job.status !== 'succeeded') return;
  try {
    const result = await api('GET','/api/jobs/'+encodeURIComponent(job.id)+'/flows',undefined,signal);
    if (!signal?.aborted) put(progress,result.dtos || result.requests ? fieldEvidence(result,job,signal) :
      result.search ? callSearchResult(result) :
      result.operations ? clientOperationResult(result,job,signal,baseline) :
      result.scope ? javaScopeResult(result) : discoveryResult(result,job,signal));
  } catch (err) {
    if (!signal?.aborted) put(progress,h('p',{class:'notice'},err.message));
  }
}

function renderJob(route) {
  const [id,query]=route.split('?');
  const baseline=new URLSearchParams(query).get('baseline');
  const signal = state.navigationRead?.signal;
  const job = state.jobs.find((j) => j.id === id);
  if (!job) return put($main, h('div', { class: 'notice bad' }, 'Unknown job.'));
  const log = h('pre', { class: 'log live-log tall-log' });
  const head = h('div', {});
  const progress = h('div', {});
  const drawHead = (j, ended) => put(head,
    h('h1', {}, `${j.kind} ${j.title}`),
    j.status === 'interrupted' ? h('p', { class: 'notice' },
      'The dashboard lost track of this process after restarting. Its exit status is unknown. Check the log and any saved result before retrying.',
      j.kind === 'review' ? ' If owner.lock remains, verify the entire process tree has stopped before recovery.' : '')
    : j.status === 'failed' ? h('p',{class:'notice bad'},'Check the errors in the log below. Resolve the cause before starting another job.')
      : j.status === 'queued' ? h('p',{class:'muted'},'Waiting for earlier jobs to finish.') : null,
    h('div', { class: 'row' }, statusBadge(j.status), ended ? null : h('span', { class: 'pulse' }), h('span', { class: 'mono small' }, j.command),
      j.started_at ? h('span', { class: 'small muted' }, `started ${fmtTime(j.started_at)}`) : null,
      j.finished_at ? h('span', { class: 'small muted' }, `finished ${fmtTime(j.finished_at)}`) : null,
      h('span', { class: 'spacer' }),
      h('label', { class: 'small' }, h('input', { type: 'checkbox', checked: true, onchange: (e) => { log.dataset.follow = e.target.checked ? '1' : '0'; } }), ' follow'),
      ['queued', 'running'].includes(j.status) ? h('button', { class: 'btn danger', onclick: async () => { await api('POST', `/api/jobs/${id}/cancel`, {}); toast('Cancel requested'); } }, 'Cancel') : null,
      j.target && j.target.type !== 'system' && !['queued', 'running'].includes(j.status) ? h('a', { class: 'btn primary', href: targetHash(j.target) }, j.status === 'interrupted' ? 'Check saved result' : 'Open result') : null));
  drawHead(job, !['queued', 'running'].includes(job.status));
  put($main, head, progress, logTools([log], `${job.kind}-${job.id}`), log);
  async function refreshBenchmark(){
    if(!job.target?.benchmark)return;
    try{
      const p=await api('GET','/api/task-benchmarks/'+job.target.benchmark,undefined,signal);
      put(progress,benchmarkStatus(p,state.jobs.find(j=>j.id===id)?.status||job.status));
    }catch(err){if(!signal?.aborted)put(progress,h('p',{class:'notice bad'},err.message));}
  }
  if(job.target?.benchmark){
    refreshBenchmark();
    if(['running','queued'].includes(job.status))state.timers.push(pollVisible(refreshBenchmark,2500));
  }
  if (job.target && job.target.type === 'pr' && ['queued', 'running'].includes(job.status)) {
    const refresh = async () => {
      try {
        const view = await prProgressView(job.target.id);
        if (!signal?.aborted && state.jobs.find(j => j.id === id)?.status !== 'interrupted') putProgress(progress, view);
      } catch {
        /* not started yet */
      }
    };
    state.timers.push(pollVisible(refresh, 2000, true));
  }
  if (job.kind === 'discovery' && job.status === 'succeeded') loadDiscovery(job,progress,signal,baseline);
  followJob(id, {
    pre: log,
    onStatus: (j) => drawHead(j, false),
    onEnd: async () => {
      await refreshJobs();
      if (signal?.aborted) return;
      const last = state.jobs.find((j) => j.id === id) || job;
      drawHead(last, true);
      if (job.status !== 'succeeded') await loadDiscovery(last,progress,signal,baseline);
      if (last.status === 'interrupted') put(progress);
      await refreshBenchmark();
      for (const stop of state.timers) stop();
    },
  });
}

// ---------- live streaming ----------
// One EventSource per visible log; closed whenever the route changes.
function closeStreams() {
  for (const s of state.streams || []) s.close();
  state.streams = [];
  for (const stop of state.timers || []) stop();
  state.timers = [];
}

const LOG_CLASSES = [
  // Stack traces (dashboard jobs run with ARW_DEBUG) belong with their error.
  [/^\s+at \S|could not |spawn error/, 'log-bad'],
  [/\b(accepted|READY|EXECUTED_PASS|succeeded)\b/, 'log-ok'],
  [/\b(rejected|blocked|process failure|invalid JSON|FAIL|failed|error:|Error:|degenerate|-> red|INVALIDATED)\b/, 'log-bad'],
  [/\bW\d\b|batch (start|done)|froze context|^\$ /, 'log-wave'],
  [/\bstart \S+ attempt=/, 'log-dim'],
];

function logLine(text) {
  const cls = (LOG_CLASSES.find(([re]) => re.test(text)) || [])[1] || '';
  // display:block already breaks the line; a space keeps empty lines visible.
  return h('span', { class: `log-line ${cls}` }, text || ' ');
}

// Appends streamed text to a <pre>, line by line, keeping a partial tail.
function logSink(pre, { maxLines = 4000 } = {}) {
  let partial = '';
  return (text) => {
    const atBottom = pre.dataset.follow === '1' || (pre.dataset.follow !== '0' && pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30);
    const lines = (partial + text).split('\n');
    partial = lines.pop();
    for (const l of lines) {
      const line = logLine(l);
      if (pre.dataset.query) line.hidden = !l.toLowerCase().includes(pre.dataset.query);
      pre.append(line);
    }
    while (pre.childNodes.length > maxLines) pre.removeChild(pre.firstChild);
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  };
}

function followJob(jobId, { pre, onStatus, onEnd }) {
  const sink = logSink(pre);
  const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/stream`);
  es.addEventListener('log', (e) => sink(JSON.parse(e.data).text));
  es.addEventListener('status', (e) => onStatus && onStatus(JSON.parse(e.data)));
  es.addEventListener('end', (e) => {
    es.close();
    if (onEnd) onEnd(JSON.parse(e.data));
  });
  es.onerror = () => {
    /* the browser reconnects; the server resends from the start */
  };
  state.streams.push(es);
  return es;
}

function activeJobFor(type, idOrKey) {
  return state.jobs.find((j) => ['queued', 'running'].includes(j.status) && j.target && j.target.type === type && (j.target.id === idOrKey || j.target.key === idOrKey));
}

// Live panel: streamed log of the running job, plus a progress view that is
// refreshed while it runs. Re-renders the page when the job ends.
function livePanel(job, progressView) {
  const pre = h('pre', { class: 'log live-log' });
  const status = h('span', {}, statusBadge(job.status));
  const progress = h('div', {});
  const panel = h('div', { class: 'panel live' },
    h('div', { class: 'row' }, h('span', { class: 'label' }, 'Live'), h('span', { class: 'pulse' }), status,
      h('span', { class: 'mono small' }, job.command), h('span', { class: 'spacer' }),
      h('a', { class: 'btn', href: `#/job/${job.id}` }, 'Full log'),
      h('button', { class: 'btn danger', onclick: async () => { await api('POST', `/api/jobs/${job.id}/cancel`, {}); toast('Cancel requested'); } }, 'Cancel')),
    progress, pre);
  followJob(job.id, {
    pre,
    onStatus: (j) => put(status, statusBadge(j.status)),
    onEnd: (e) => {
      toast(`${job.kind} ${job.title}: ${e.status}`);
      refreshJobs().then(render);
    },
  });
  if (progressView) {
    let first = !document.hidden;
    const refresh = async () => {
      try {
        const initial = first;
        first = false;
        putProgress(progress, await progressView(initial));
      } catch {
        /* run dir not ready yet */
      }
    };
    state.timers.push(pollVisible(refresh, 2000, true));
  }
  return panel;
}

// ---------- PR progress, calls, timeline ----------
const LIVE_CLS = { running: 'warn', accepted: 'ok', rejected: 'bad', failed: 'bad' };

// The pipeline as a row of steps: what is done, running, waiting or failed.
const STEP_ICON = { done: '✓', running: '●', failed: '✕', skipped: '–', waiting: '⏸', warn: '!', pending: '○' };
function stepsView(steps) {
  if (!steps || !steps.length) return null;
  return h('ol', { class: 'steps', 'aria-label': 'review steps' }, steps.map((s) => h('li', { class: `step ${s.state}`, title: `${s.label}: ${s.state}${s.detail ? ` — ${s.detail}` : ''}` },
    h('span', { class: 'step-head' }, s.state === 'running' ? h('span', { class: 'pulse' }) : h('span', { class: 'step-icon', 'aria-hidden': 'true' }, STEP_ICON[s.state] || '○'), s.label, h('span', { class: 'sr-only' }, ` ${s.state}`)),
    s.detail ? h('span', { class: 'step-detail' }, s.detail) : null)));
}

// A CLI run has no job stream. Follow its persisted progress and log read-only.
function cliReviewPanel(id, initial) {
  const running = p => p.phases?.batch?.status === 'RUNNING' && !p.steps.some(s => s.state === 'failed');
  if (!running(initial)) return null;
  const progress = h('div', {}, stepsView(initial.steps));
  const log = h('pre', { class: 'log live-log' });
  const status = h('span', { class: 'small muted' }, 'Refreshing…');
  const panel = h('div', { class: 'panel live' },
    h('div', { class: 'row' }, h('strong', {}, 'Review progress'), status), progress, log);
  const url = '/api/prs/' + encodeURIComponent(id);
  let busy = false;
  async function refresh(first) {
    if (busy || !panel.isConnected) return;
    busy = true;
    try {
      const p = first || await api('GET', url + '/progress');
      if (!panel.isConnected) return;
      if (!running(p)) {
        stop();
        return render();
      }
      // Without a queue job the server measures elapsed only up to the last log entry.
      const elapsed = Date.now() - Date.parse(p.phases.batch.at);
      const snapshot = elapsed >= 0 ? { ...p, elapsed_ms: elapsed } : p;
      const [view, tail] = await Promise.all([prProgressView(id, snapshot), api('GET', url + '/log')]);
      if (!panel.isConnected) return;
      putProgress(progress, view);
      if (log.textContent !== tail.text) {
        const atEnd = log.scrollHeight - log.clientHeight - log.scrollTop < 10;
        log.textContent = tail.text;
        if (atEnd) log.scrollTop = log.scrollHeight;
      }
      status.textContent = 'Updated ' + new Date().toLocaleTimeString();
    } catch {
      status.textContent = 'Refresh failed. Retrying…';
    } finally {
      busy = false;
    }
  }
  const stop = pollVisible(refresh, 2000);
  state.timers.push(stop);
  queueMicrotask(() => { if (!document.hidden) return refresh(initial); });
  return panel;
}

// The live header and the Progress tab can mount during the same render.
// Share JSON in flight only. Each caller builds its own DOM nodes.
const progressReads = new Map();
function progressRead(id, endpoint) {
  const url = '/api/prs/' + encodeURIComponent(id) + '/' + endpoint;
  const signal = state.navigationRead?.signal;
  const current = progressReads.get(url);
  if (current && current.signal === signal) return current.promise;
  const promise = api('GET', url, undefined, signal).finally(() => {
    if (progressReads.get(url)?.promise === promise) progressReads.delete(url);
  });
  progressReads.set(url, { signal, promise });
  return promise;
}

function progressTable(rows) {
  const labels = ['Unit', 'Kind', 'Role', 'Last attempt', 'Validated result', 'Last error'];
  return h('table', { class: 'progress-units' },
    h('thead', {}, h('tr', {}, labels.map(label => h('th', {scope:'col'}, label)))),
    h('tbody', {}, rows.map(row => h('tr', {}, row.map((cell,i) =>
      h('td', {}, h('span', {class:'progress-label', 'aria-hidden':'true'}, labels[i]), cell))))));
}

// Keep pagination local to one panel, including when two PRs are open.
function putProgress(host, view) {
  const old = host.querySelector('.unit-browser');
  const next = view.find(node => node?.unitView);
  const restore = old && next && old.unitView.key && old.unitView.key === next.unitView.key;
  const focus = restore && old.contains(document.activeElement) && document.activeElement.dataset.action;
  if (restore) next.unitView.show(old.unitView.filter, old.unitView.page, old.unitView.role);
  put(host, view);
  if (focus) {
    const button = Array.from(next.querySelectorAll('[data-action]')).find(b => b.dataset.action === focus);
    (button && !button.disabled ? button : next.querySelector('[aria-pressed="true"]')).focus({preventScroll:true});
  }
}

const unitDone = u => u.status === 'EXECUTED_PASS' || u.live === 'accepted';

function unitBrowser(id, p) {
  const size = 50;
  const groups = {
    All: p.units,
    Remaining: p.units.filter(u => !unitDone(u)),
    Running: p.units.filter(u => u.live === 'running'),
    Issues: p.units.filter(u => u.error || ['failed','rejected','unfinished'].includes(u.live) ||
      ['EXECUTED_FAIL','INCONCLUSIVE','ENVIRONMENT_BLOCKED'].includes(u.status)),
  };
  const box = h('section', {class:'unit-browser', 'aria-label':'Unit jobs'});
  const state = box.unitView = {key:p.context_id && id + '/' + p.context_id, show};
  const roleOf = u => u.role || 'Unknown role';
  const roles = [...new Set(p.units.map(roleOf))].sort();
  // Page through a snapshot without scanning the entire queue on every Next.
  const byRole = new Map();
  const roleButtons = roles.length > 1 ? [null, ...roles].map(role => h('button', {
    type:'button', class:'btn', dataset:{action:role === null ? 'roles' : 'role:'+role},
    onclick:()=>show(state.filter, 0, role),
  })) : [];
  const filters = Object.keys(groups).map(name => h('button', {
    type:'button', class:'btn', dataset:{action:name}, onclick:()=>show(name,0),
  }, name+' ('+fmtNum(groups[name].length)+')'));
  const prev = h('button', {type:'button', class:'btn', dataset:{action:'prev'},
    onclick:()=>show(state.filter,state.page-1)}, 'Previous');
  const next = h('button', {type:'button', class:'btn', dataset:{action:'next'},
    onclick:()=>show(state.filter,state.page+1)}, 'Next');
  const range = h('span', {class:'small', role:'status'});
  const body = h('div', {});
  const pager = h('div', {class:'row'}, prev, range, next);
  put(box, h('div', {class:'row'}, filters),
    roleButtons.length ? h('div', {class:'row', role:'group', 'aria-label':'Filter unit jobs by role'},
      h('span', {class:'small'}, 'Within this status'), roleButtons) : null,
    h('p', {class:'small muted'}, 'Remaining excludes passed or accepted unit jobs. Issues include failed or unfinished attempts, errors and inconclusive results. Filters can overlap. Unit progress does not establish coverage.'),
    pager, body);
  function show(filter, page, role = state.role) {
    const group = groups[filter];
    state.role = roleButtons.length && roles.includes(role) ? role : null;
    if (roleButtons.length && !byRole.has(filter)) {
      const buckets = new Map(roles.map(key => [key, []]));
      for (const u of group) buckets.get(roleOf(u)).push(u);
      byRole.set(filter, buckets);
    }
    const jobs = key => key === null ? group : byRole.get(filter).get(key);
    roleButtons.forEach((button, i) => {
      const key = i ? roles[i-1] : null;
      button.textContent = (key || 'All roles') + ' (' + fmtNum(jobs(key).length) + ')';
      button.setAttribute('aria-pressed', String(key === state.role));
      button.className = key === state.role ? 'btn primary' : 'btn';
    });
    const rows = jobs(state.role);
    const last = Math.max(0, Math.ceil(rows.length / size) - 1);
    state.filter = filter;
    state.page = Math.max(0, Math.min(page, last));
    const start = state.page * size;
    const visible = rows.slice(start, start + size);
    for (const b of filters) {
      const selected = b.dataset.action === filter;
      b.setAttribute('aria-pressed', String(selected));
      b.className = selected ? 'btn primary' : 'btn';
    }
    prev.disabled = state.page === 0;
    next.disabled = state.page === last;
    prev.hidden = next.hidden = !last;
    range.textContent = filter + (state.role ? ' · ' + state.role : '') + ' · ' + (rows.length
      ? fmtNum(start+1)+'–'+fmtNum(start+visible.length)+' of '+fmtNum(rows.length)
      : 'No matching unit jobs');
    put(body, visible.length ? progressTable(visible.map((u) => [
        h('span', { class: 'mono' }, u.unit), u.kind, u.role,
        u.live ? h('span', { class: `badge ${LIVE_CLS[u.live] || ''}` }, `${u.live}${u.attempt ? ` #${u.attempt} ${u.mode}` : ''}`) : '—',
        // NOT_RUN next to "running" read as a contradiction: no result yet.
        u.status === 'NOT_RUN' ? h('span', { class: 'muted small' }, u.live === 'running' ? 'no result yet' : 'not run') : statusBadge(u.status),
        h('span', { class: 'small err' }, (u.error || '').slice(0, 160))])) : null);
  }
  show('All', 0);
  return box;
}

async function prProgressView(id, snapshot) {
  const [p, live] = await Promise.all([
    snapshot || progressRead(id, 'progress'),
    progressRead(id, 'live-findings').catch(() => null),
  ]);
  const total = p.total_units != null ? p.total_units : p.units.length;
  const done = p.done_units != null ? p.done_units : p.units.filter(unitDone).length;
  const pct = total ? Math.min(done < total ? 99 : 100, Math.round((100 * done) / total)) : 0;
  const remaining = Math.max(0, total - done);
  const standard = p.missing_input != null;
  function reported(value, missing) {
    if (!standard) return fmtNum(value);
    if (value == null || missing === p.calls) return 'unknown';
    return fmtNum(value) + (missing ? ' (' + missing + ' missing)' : '');
  }
  const cache = standard && p.calls ? cacheRate(p.tokens_in, p.cached_input) : null;
  const etaParts = [
    `units ${done}/${total}${total ? ` (${pct}%)` : ''}`,
    p.elapsed_ms ? `elapsed ${fmtMs(p.elapsed_ms)}` : null,
    remaining > 0 && p.eta_ms ? `~${fmtMs(p.eta_ms)} remaining` : null,
    `model calls ${p.calls}${p.maxCalls ? "/" + p.maxCalls : ""}`,
    p.inflight!=null ? p.inflight+' in flight' : null,
    !standard && p.missing_usage ? `usage unknown for ${p.missing_usage}` : null,
    p.sampled_input ? 'observed input ≥ ' + fmtNum(p.tokens_in + p.sampled_input) + ' incl. unfinished calls' : null,
    p.stop || null,
    standard && !p.calls ? 'No review receipts yet' :
      `tokens in ${reported(p.tokens_in, p.missing_input)} / out ${reported(p.tokens_out, p.missing_output)}`,
  ].filter(Boolean);
  const topLive = live && Array.isArray(live.findings)
    ? live.findings.filter((f) => ['P1', 'P2', 'P3'].includes(f.severity)).slice(0, 8)
    : [];
  const earlyPanel = topLive.length
    ? h('div', { class: 'panel provisional-panel mt8' },
      h('div', { class: 'row' },
        h('strong', {}, `Early findings (${topLive.length}${live.findings.length > topLive.length ? ` of ${live.findings.length}` : ''})`),
        h('span', { class: 'badge warn' }, 'PROVISIONAL — W1, not yet clustered or red-teamed'),
        h('span', { class: 'small muted' }, `${live.packets} accepted packet(s)`)),
      h('ul', { class: 'mt8' }, topLive.map((f) => {
        const preview = f.path && f.start_line
          ? inlineSourceToggle(id, { path: f.path, start_line: f.start_line, end_line: f.end_line || f.start_line, label: `${f.path}:${f.start_line}` })
          : null;
        return h('li', { class: 'small' },
          h('span', { class: `badge ${f.severity}` }, f.severity), ' ',
          h('strong', {}, f.title), ' ',
          h('span', { class: 'mono muted' }, `${f.unit_id}/${f.role}`), ' ',
          preview ? preview.btn : null,
          preview ? preview.holder : null);
      })))
    : null;
  const w=p.recordWork;
  const records=p.study?h('div',{class:'panel stack mt8'},
    h('div',{class:'row'},h('strong',{},p.study+' · Technical review'),
      h('span',{class:'badge'},p.workers+' workers'),
      w?h('strong',{},w.saved+'/'+w.total+' tasks checkpointed'):null),
    w?h('progress',{class:'prog-bar',max:w.total,value:w.saved,'aria-label':'Technical tasks checkpointed'}):null,
    w?h('div',{class:'row'},...['file','caller','check'].map(k=>h('span',{class:'badge'},
      (w.counts[k]||0)+'/'+w[k+'s']+' '+k+' records')),
      h('span',{class:'small muted'},'Includes unresolved records. Coverage is validated separately.')):
      h('span',{class:'muted small'},p.recordWorkUnavailable?'Checkpoint counters unavailable.':'Waiting for task assignments.'),
    p.runningLabels?.length?h('div',{class:'row small'},'In flight',p.runningLabels.map(label=>h('span',{class:'mono'},label))):null):null;
  return [
    stepsView(p.steps),records,
    total ? h('progress', { class: 'prog-bar', value: pct, max: 100, 'aria-label': 'Unit job progress', 'aria-valuetext': done+' of '+total+' unit jobs' }) : null,
    h('div', { class: 'row small' }, h('span', { class: 'muted' }, etaParts.join(' · '))),
    standard && p.calls ? h('div', { class:'small progress-cache' },
      cache ? cache + ' cached · ' + fmtNum(p.tokens_in - p.cached_input) + ' uncached input'
        : p.tokens_in === 0 && p.cached_input === 0 ? 'No input tokens' : 'Cache and uncached input unknown',
      h('span', { class:'muted' }, ' · Recorded review calls only, including repairs. Excludes planning.')) : null,
    standard && p.missing_usage ? h('div', { class: 'notice' },
      'Incomplete usage for ' + p.missing_usage + ' of ' + p.calls +
      ' review calls. Reported totals exclude missing values and planning.') : null,
    earlyPanel,
    p.units.length
      ? unitBrowser(id, p)
      : h('p', { class: 'muted small' }, 'Planning — units appear after the context is frozen.'),
    p.other.length ? h('div', { class: 'row small mt8' }, p.other.map((o) => h('span', { class: `badge ${LIVE_CLS[o.state] || ''}` }, `${o.label}: ${o.state}`))) : null,
  ];
}

const PHASE_ORDER = ['prepare', 'ticket', 'plan', 'freeze', 'batch', 'refactor'];

function timelineChips(phases) {
  return h('span', { class: 'row' }, PHASE_ORDER.filter((n) => phases[n]).map((n) => h('span', { class: `badge ${/PASS|READY/.test(phases[n].status) ? 'ok' : /FAIL|BLOCK|INVALID/.test(phases[n].status) ? 'bad' : 'warn'}` }, `${n}: ${phases[n].status}`)));
}

function timelineView(d) {
  const rows = PHASE_ORDER.filter((n) => d.phases[n]).map((n) => {
    const p = d.phases[n];
    const { status, at, ...rest } = p;
    const extra = Object.entries(rest).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ');
    return [h('strong', {}, n), statusBadge(status), h('span', { class: 'small muted' }, fmtTime(at)), h('span', { class: 'small' }, extra)];
  });
  return [readingTable('Review timeline', ['Phase', 'Status', 'At', 'Details'], rows, 'phase-list')];
}

// A button that loads a run file into an inline <pre> on demand.
function fileToggle(url, label) {
  const holder = h('div', {});
  const btn = h('button', { type: 'button', class: 'linkbtn small', onclick: async () => {
    if (holder.childNodes.length) return put(holder);
    try {
      const f = await api('GET', url);
      put(holder, h('div', { class: 'small muted' }, `${f.path} · ${fmtNum(f.size)} bytes${f.truncated ? ' · truncated' : ''}`), h('pre', { class: 'log file-view' }, f.text));
    } catch (err) {
      put(holder, h('div', { class: 'notice bad' }, err.message));
    }
  } }, label);
  return [btn, holder];
}

function toolResults(s) {
  const r = s.returned;
  const seen = new Map((r?.tools || []).map(t => [t.name, t]));
  const reads = s.tools.filter(t => ['arw_read_lines','arw_read_batch'].includes(t.name));
  const metrics = (t, returned) => [
    ['Exact repeats', 'repeated'], ['Other overlaps', 'overlap'], ['Quote overlaps', 'quoted_reads']
  ].map(([label, field]) => {
    const known = field !== 'quoted_reads' || s.quotes_available;
    return [label, known ? fmtNum(t[field]) : '–', known && returned ? fmtNum(returned[field]) : '–'];
  });
  return h('section', {class:'tool-results'},
    h('h3', {}, 'Observed tool results'),
    h('p', {class:'small'}, `${s.incomplete_logs} incomplete logs`,
      r?.ranges ? ` · ${fmtNum(r.ranges)} returned ranges · ${fmtNum(r.lines)} lines including repeats` :
        ' · No returned line ranges could be verified from these logs.'),
    r && (r.unknownCalls || r.unknownItems || r.error || r.empty) ?
      h('p', {class:'notice'}, `Excluded from returned counts · ${r.unknownCalls} unreadable calls · ${r.unknownItems} unknown items · ${r.error} item errors · ${r.empty} empty items`) : null,
    reads.length ? [
      h('p', {class:'small'}, 'One call can request several ranges. Returned counts use numbered lines in responses. Requested repeats include identical calls with no usable range. Quote overlaps match locations across jobs and do not prove use. A dash means unavailable.'),
      h('p', {}, 'Identical ranges across technical and free review · ',
        h('strong', {}, `${fmtNum(s.cross_reads)} requested · ${r?.ranges ? fmtNum(r.cross_reads) : '–'} returned`)),
      h('div', {class:'range-comparison'}, reads.map(t =>
        h('div', {}, h('strong', {class:'mono'}, t.name),
          table(['Range metric','Requested','Returned'], metrics(t, seen.get(t.name))))))
    ] : null,
    h('h4', {}, 'Tool calls and result sizes'),
    h('p', {class:'muted small'}, 'Bytes measure serialized results. Token splits for tools, system instructions and history are unknown. Repeats here count identical requests for tools without line ranges.'),
    h('div', {class:'tool-sizes'}, s.tools.map(t => h('div', {},
      h('strong', {class:'mono'}, t.name),
      h('span', {}, fmtNum(t.calls)+(t.calls === 1 ? ' call' : ' calls')),
      h('span', {}, fmtNum(t.bytes)+' known bytes'),
      t.unknown_bytes ? h('span', {}, fmtNum(t.unknown_bytes)+' unknown sizes') : null,
      reads.includes(t) ? null : h('span', {}, fmtNum(t.repeated)+(t.repeated === 1 ? ' repeat' : ' repeats'))))));
}

function callBreakdown(s, receiptHeading, cacheGroupsView) {
  const time = n => n == null ? '–' : fmtMs(n);
  const groups = (title, data) => readingTable('Tokens by ' + title.toLowerCase(), [title, 'Calls', 'Input', 'Input share', 'Cached', 'Uncached', 'Output', 'Reasoning', 'Model time'],
    Object.entries(data).map(([key, b]) => [key, b.calls, fmtNum(b.input),
      s.total.input && b.input != null ? Math.round(1000*b.input/s.total.input)/10 + '%' : '–',
      h('div', {}, fmtNum(b.cached), h('div', {class:'small muted'}, cacheRate(b.input, b.cached))),
      fmtNum(b.uncached), fmtNum(b.output), fmtNum(b.reasoning), time(b.elapsed_ms)]), 'call-groups');
  return h('section', {class:'vp-wrap', id:'call-breakdown'},
    h('h3', {}, 'Token attribution'),
    h('p', {class:'call-cache'}, h('strong', {}, cacheLabel(s.total.input, s.total.cached)),
      ' · Recorded calls only. Open Cost to check for missing receipts.'),
    cacheGroupsView,
    h('p', {}, `${s.total.calls} calls · ${fmtNum(s.total.input)} input · ${fmtNum(s.total.output)} output · ${fmtNum(s.retry_input)} retry input · ${s.rejected} rejected · ${s.recovered} recovered · ${s.warnings.length} evidence warnings`),
    h('p', {class:'muted small'}, `Summed model time ${time(s.total.elapsed_ms)} · Latest job wall time ${time(s.wall_ms)}. Each table groups the same calls. A dash means unknown.`),
    receiptHeading ? h('button', {type:'button', class:'btn receipt-jump',
      onclick:() => receiptHeading.focus()}, 'See individual calls') : null,
    groups('Stage', s.stages), groups('Attempt', s.attempts),
    readingTable('Call details', ['Job','Attempt','Prompt B','Output B','Tools','JSON recovery','Evidence warnings'], s.calls.map(c => [
      c.label || c.stage, (c.number ? '#'+c.number+' ' : '')+c.attempt, fmtNum(c.prompt_bytes), fmtNum(c.output_bytes),
      c.toolsFromReceipt ? fmtNum(c.tools)+' (receipt)' : fmtNum(c.tools),
      c.recovery ? c.recovery.mode + (c.recovery.validation_passed ? ' validated' : ' rejected') : '–',
      c.evidence.filter(e => e.warning).map(e => e.id+' '+(e.diagnostics
        ? e.diagnostics.filter(d => d.level !== 'info').map(d => d.code).join(' + ') : e.warning)).join(', ')]), 'call-details'),
    toolResults(s));
}

function contextSummary(c) {
  const n = value => value == null ? 'unknown' : fmtNum(value);
  return h('details',{class:'small'},h('summary',{},'Context '+c.decision+' ~'+n(c.estimated_input_tokens)),
    'Window '+n(c.window_tokens)+' / input limit '+n(c.effective_limit)+' / peak '+n(c.peak_context_tokens)+(c.max_turn_input==null?'':' / max turn input '+n(c.max_turn_input))+' / recoveries '+n(c.recovery_attempt));
}

// A receipt label may cover several jobs. Use the same key as the label filter.
function unknownCache(c) {
  return !Number.isSafeInteger(c.input) || !Number.isSafeInteger(c.cached) ||
    c.cached < 0 || c.cached > c.input || c.uncached !== c.input - c.cached;
}

function cacheGroups(calls, inspect) {
  const section = h('section', {class:'cache-groups'}, h('h4', {tabindex:-1}, 'Where uncached input went'));
  const missing = calls.filter(unknownCache).length;
  if (missing) return add(section,
    h('p', {}, 'Input or cache counts are incomplete. Open the affected calls to replace the filters below.'),
    h('button', {type:'button', class:'btn', onclick:()=>inspect()},
      'View ', costCount(missing, 'call'), ' with unknown cache'));

  const groups = new Map();
  let input = 0, total = 0;
  for (const c of calls) {
    const label = c.label || null;
    if (!groups.has(label)) groups.set(label, {label, calls:0, input:0, uncached:0, repairs:0});
    const g = groups.get(label);
    g.calls++;
    input += c.input;
    total += c.uncached;
    g.input += c.input;
    g.uncached += c.uncached;
    if (c.mode === 'repair') g.repairs += c.uncached;
  }
  if (!Number.isSafeInteger(input)) return add(section, h('p', {}, 'Input total too large to rank reliably.'));
  if (!total) return add(section, h('p', {}, 'No uncached input in the recorded calls.'));

  const top = [...groups.values()].filter(g=>g.uncached).sort((a,b)=>b.uncached-a.uncached).slice(0,3);
  const rest = total - top.reduce((sum, g)=>sum+g.uncached, 0);
  return add(section,
    h('p', {class:'small muted'}, fmtNum(total), ' uncached tokens across all recorded calls. ',
      'Select a label to replace the filters below.'),
    h('ol', {}, top.map(g=>{
      const name = g.label || (calls.every(c=>c.label || c.stage==='Planning') ? 'Planning (No label)' : '(No label)');
      const action = 'View ' + costCount(g.calls, 'call');
      return h('li', {},
        h('strong', {}, name),
        h('div', {},
          h('strong', {}, fmtNum(g.uncached), ' uncached'), ' · ', tokenShare(total, g.uncached), ' of uncached input',
          h('div', {class:'small muted'}, cacheRate(g.input, g.input - g.uncached), ' cached',
            g.repairs ? [' · ', fmtNum(g.repairs), ' uncached in repairs'] : null)),
        h('button', {type:'button', class:'btn', 'aria-label':action+' for '+name, onclick:()=>inspect(g)}, action));
    })),
    rest ? h('p', {class:'small muted'}, costCount(groups.size - top.length, 'other label'), ' · ',
      fmtNum(rest), ' uncached · ', tokenShare(total, rest), ' of uncached input') : null);
}

function receiptActivity(row) {
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
  const mcp = count(row.mcp_calls), shell = count(row.commands);
  const group = mcp == null || shell == null ? 'Unknown counts'
    : mcp ? (shell ? 'MCP and shell' : 'MCP only') : (shell ? 'Shell only' : 'Neither');
  return {group, text: fmtNum(mcp) + ' MCP · ' + fmtNum(shell) + ' shell'};
}

function repeatedRepairs(calls) {
  const groups = new Map();
  for (const c of calls) {
    if (!c.repair_chain) continue;
    if (!groups.has(c.repair_chain)) groups.set(c.repair_chain, {
      id:c.repair_chain, label:c.label, reasons:[], total:0
    });
    if (c.mode !== 'repair') continue;
    const group = groups.get(c.repair_chain);
    group.reasons.push(c.repair_after);
    if (group.total != null) {
      const sum = group.total + c.uncached;
      group.total = c.uncached != null && Number.isSafeInteger(sum) ? sum : null;
    }
  }
  return [...groups.values()].sort((a,b) => (b.total ?? -1) - (a.total ?? -1));
}

function receiptFilters(calls, receipts, heading, assignments = []) {
  // Keep each file toggle (including any expanded evidence) with its original receipt.
  const rows = receipts.children[1].children;
  const retry = c => c.attempt !== 'Initial';
  const filters = [
    ['All calls', () => true],
    ['Retries', retry],
    ['Rejected', c => c.rejected],
    ['Both', c => retry(c) && c.rejected],
    ['Either', c => retry(c) || c.rejected],
    ['Missing usage', c => c.input == null || c.output == null],
  ];
  const unknownIndex = filters.length;
  if (calls.some(unknownCache)) filters.push(['Cache unknown', unknownCache]);
  const standardCount = filters.length;
  for (const reason of new Set(calls.map(c => c.repair_after).filter(Boolean))) {
    filters.push([reason, c => c.repair_after === reason]);
  }
  const status = h('p', { role:'status', class:'receipt-result', tabindex:-1 });
  function subtotal(selected, key) {
    let sum = 0, missing = 0;
    for (const c of selected) {
      if (c[key] == null) missing++;
      else sum += c[key];
    }
    if (missing === selected.length || !Number.isSafeInteger(sum)) return 'unknown';
    return fmtNum(sum) + (missing ? ' (' + missing + ' missing)' : '');
  }
  // A label can span multiple jobs. Rank only what the receipts report.
  const metrics = [
    ['input', 'input', 'Input tokens'],
    ['uncached', 'uncached', 'Uncached input'],
    ['elapsed_ms', 'ms', 'Summed model time'],
  ];
  let active = 0, ranked = [];
  const menu = h('select', { 'aria-label': 'Job label', onchange: () => select(active) });
  const rank = h('select', { 'aria-label': 'Rank labels by', onchange: () => {
    order(rank.selectedIndex);
    select(active);
  } }, metrics.map(([, , name]) => h('option', {}, name)));
  const paths = new Set();
  for (const dirs of assignments) for (const dir of dirs) {
    if (dir === '.') continue;
    let prefix = '';
    for (const part of dir.split('/')) {
      prefix += part + '/';
      paths.add(prefix);
    }
  }
  const folders = [...paths].sort();
  const activities = ['All activity', 'MCP only', 'Shell only', 'MCP and shell', 'Neither', 'Unknown counts'];
  const activity = h('select', {'aria-label':'Tool activity', onchange:narrow},
    activities.map(name=>h('option', {}, name)));
  const chains = repeatedRepairs(calls);
  const history = h('p', {class:'small muted', role:'note'});
  const chain = h('select', {'aria-label':'Repeated repairs', onchange:()=>{
    folder.selectedIndex = activity.selectedIndex = 0;
    active = 0;
    narrow();
  }}, h('option', {}, 'All calls'),
    chains.map(g=>h('option', {}, (g.label || '(No label)') + ' · #' + g.id + ' · ' +
      (g.total == null ? 'unknown' : fmtNum(g.total)) + ' uncached')));
  function matching() {
    const group = chains[chain.selectedIndex - 1];
    history.textContent = group
      ? group.reasons.length + ' repairs · Preceding errors in order · ' + group.reasons.join(' → ')
      : '';
    return calls.filter(c=>(!group || c.repair_chain === group.id) &&
      (!(activity.selectedIndex > 0) || c.activity === activities[activity.selectedIndex]));
  }
  let scoped = calls;
  const folder = h('select', { 'aria-label': 'Assigned folder', onchange: narrow },
    h('option', {}, 'All folders'), folders.map(f => h('option', {}, f)));
  const bucket = h('select', { 'aria-label': 'Assignment scope', disabled: true, onchange: narrow });
  const buckets = ['Only inside', 'Inside and outside', 'Only outside', 'Unassigned'];
  function allFolders() {
    bucket.disabled = true;
    put(bucket, h('option', {}, 'All assignments'));
    scoped = matching();
  }
  function narrow() {
    const prefix = folders[folder.selectedIndex - 1];
    bucket.disabled = !prefix;
    if (prefix) {
      const classes = assignments.map(dirs => {
        const inside = dirs.filter(dir => (dir + '/').startsWith(prefix)).length;
        return inside === 0 ? 2 : inside === dirs.length ? 0 : 1;
      });
      const parts = buckets.map(() => []);
      for (const c of matching()) parts[classes[c.assignment] ?? 3].push(c);
      const index = Math.max(0, bucket.selectedIndex || 0);
      put(bucket, buckets.map((name, i) => h('option', {}, name + ' (' + parts[i].length + ')')));
      bucket.selectedIndex = index;
      scoped = parts[index];
    } else allFolders();
    menu.selectedIndex = 0;
    order(Math.max(0, rank.selectedIndex || 0));
    select(active);
  }
  function order(index) {
    const selected = ranked[menu.selectedIndex - 1];
    const [key, unit] = metrics[index];
    const groups = new Map();
    for (const c of scoped) {
      const label = c.label || null;
      if (!groups.has(label)) groups.set(label, { label, sum: 0, missing: 0, count: 0 });
      const group = groups.get(label);
      group.count++;
      if (c[key] == null) group.missing++;
      else group.sum += c[key];
    }
    const known = g => g.missing < g.count && Number.isSafeInteger(g.sum);
    ranked = [...groups.values()].sort((a, b) =>
      (known(b) ? b.sum : -1) - (known(a) ? a.sum : -1));
    put(menu, h('option', {}, 'All labels'),
      ranked.map(g => h('option', {}, (g.label || '(No label)') + ' · ' +
        (known(g) ? fmtNum(g.sum) + ' ' + unit + (g.missing ? ' (' + g.missing + ' missing)' : '') : 'unknown ' + unit))));
    menu.selectedIndex = selected ? ranked.findIndex(g => g.label === selected.label) + 1 : 0;
  }
  order(0);
  function select(index) {
    active = index;
    const group = ranked[menu.selectedIndex - 1];
    const scope = group ? scoped.filter(c => (c.label || null) === group.label) : scoped;
    const inScope = new Set(scope);
    const matches = filters[index][1];
    const selected = calls.filter((c, i) => {
      rows[i].hidden = !inScope.has(c) || !matches(c);
      return !rows[i].hidden;
    });
    buttons.forEach((button, i) => {
      const [name, test] = filters[i];
      const subset = scope.filter(test);
      button.textContent = name + ' (' + subset.length + ')' +
        (i >= standardCount && subset.length ? ' · ' + subtotal(subset, 'input') + ' input' : '');
      button.setAttribute('aria-pressed', String(i === index));
      button.className = i === index ? 'btn primary' : 'btn';
    });
    const count = scope.length === 1 ? '1 call' : selected.length + ' of ' + fmtNum(scope.length) + ' calls';
    status.textContent = selected.length ? count + ' · Input ' + subtotal(selected, 'input') + ' · Cached ' + subtotal(selected, 'cached') +
      ' · Output ' + subtotal(selected, 'output') + ' · Uncached ' + subtotal(selected, 'uncached') : 'No calls match this filter.';
  }
  const buttons = filters.map((_, i) =>
    h('button', { type: 'button', onclick: () => select(i) }));
  allFolders();
  select(0);
  // Start from the whole ledger even if a previous selection narrowed the folder.
  function inspect(group) {
    folder.selectedIndex = 0;
    activity.selectedIndex = chain.selectedIndex = 0;
    allFolders();
    rank.selectedIndex = metrics.findIndex(([key])=>key==='uncached');
    order(rank.selectedIndex);
    menu.selectedIndex = group ? ranked.findIndex(g=>g.label===group.label) + 1 : 0;
    select(group ? 0 : unknownIndex);
    status.focus({preventScroll:true});
    status.scrollIntoView?.({block:'start'});
  }

  const overview = cacheGroups(calls, inspect);
  const controls = h('section', {}, heading,
    h('p', { class: 'small muted' }, 'Retries include repairs, fresh and transport attempts. Rejected means validation, syntax or patch errors. ' +
      'Both shows the overlap. Either counts each call once. Missing usage means input or output is unknown.'),
    chains.length ? h('div', {class:'mt8'},
      h('label', {class:'row'}, h('strong', {}, 'Repeated repairs'), chain),
      h('p', {class:'small muted'}, 'Jobs with at least two confirmed repairs, ranked by uncached repair input. ' +
        'Selecting one clears filters and shows the first call (#) plus its repairs.'),
      history) : null,
    folders.length ? h('div', {},
      h('label', {}, 'Assigned folder ', folder),
      h('label', {}, ' Assignment scope ', bucket),
      h('p', { class: 'small muted' }, 'Based on files assigned in the frozen plan. Shared calls count once under Inside and outside. ' +
        'Unassigned includes calls without a verified unit. These are whole calls, not file reads or per-file costs. Changing scope clears the job label.')) : null,
    h('label', {}, 'Tool activity ', activity),
    h('p', {class:'small muted'}, 'Receipt counts show MCP calls and shell commands. Tokens cover the entire model call. A missing count puts the call in Unknown counts. Changing activity clears the job label.'),
    h('label', {}, 'Rank labels by ', rank),
    h('label', {}, 'Job label ', menu),
    h('p', { class: 'small muted' }, 'Ranking includes all attempts for each label in scope. Missing values can change the order. Uncached input excludes cache hits. Model time adds durations even when calls overlap.'),
    h('div', { class: 'row', role: 'group', 'aria-label': 'Filter call receipts' }, buttons.slice(0, standardCount)),
    filters.length > standardCount && h('div', { class: 'mt8' },
      h('strong', {}, 'Repairs by preceding error'),
      h('p', { class: 'small muted' }, 'Select a group instead of a filter above. Counts and input cover the repair calls only. ' +
        'The previous attempt may list several errors or omit details. Unpaired means no reliable match.'),
      h('div', { class: 'row', role: 'group', 'aria-label': 'Repairs by preceding error' }, buttons.slice(standardCount))),
    status,
    h('button', {type:'button', class:'linkbtn receipt-back', onclick:()=>{
      overview.firstElementChild.focus({preventScroll:true});
      overview.scrollIntoView({block:'start'});
    }}, 'Back to input summary'),
    h('p', { class: 'small muted' }, 'Reported tokens only. Input includes cache hits. These totals do not estimate savings. The breakdown above covers all calls.'));
  return {controls, overview};
}

function receiptTokens(call) {
  const {input, cached, output} = call;
  const rate = cacheRate(input, cached);
  return [[input, cached, output].map(fmtNum).join(' / '),
    h('div', {class:'small receipt-cache'}, ' ', rate
      ? rate + ' cached · ' + fmtNum(input - cached) + ' uncached'
      : cacheLabel(input, cached))];
}

function callsTable(rows, fileUrl, stats = null) {
  if (!rows.length) return h('p', { class: 'muted' }, 'No model calls recorded.');
  const shared = rows.filter(r=>r.ambiguous).length;
  const tin = rows.reduce((n, r) => n + r.tokens_in, 0);
  const tout = rows.reduce((n, r) => n + r.tokens_out, 0);
  const cached = rows.every(r => Number.isSafeInteger(r.tokens_cached))
    ? rows.reduce((n, r) => n + r.tokens_cached, 0) : null;
  const mismatch = stats && stats.calls?.length !== rows.length;
  if (mismatch) stats = null;
  const receipts = readingTable('Individual calls', ['When', 'Job', 'Attempt', 'Model', 'Time', 'Tokens in / cached / out', 'Result', 'Files'], rows.map((r, i) => [
      h('span', { class: 'small muted' }, fmtTime(r.at)),
      h('div', { class: 'mono' }, r.label, r.context_budget ? contextSummary(r.context_budget) : null),
      [`${r.attempt} ${r.mode}`, stats?.calls[i]?.repair_after ?
        h('div', { class: 'small muted' }, 'Prior error group · ' + stats.calls[i].repair_after) : null],
      [r.model || 'default', stats ? h('div', { class:'small muted' }, receiptActivity(r).text) : null],
      fmtMs(r.elapsed_ms),
      stats ? receiptTokens(stats.calls[i]) : `${fmtNum(r.tokens_in)} / ${fmtNum(r.tokens_cached)} / ${fmtNum(r.tokens_out)}`,
      r.error_class ? h('span', { class: 'badge bad', title: r.error_message || '' }, r.error_class) : r.validation_errors ? h('span', { class: 'badge warn' }, costCount(r.validation_errors, 'validation error')) : stats?.calls[i]?.error ? h('span', {class:'badge warn'}, stats.calls[i].error) : h('span', { class: 'badge ok' }, 'ok'),
      r.ambiguous ? h('span',{class:'badge warn'},'Shared folder') :
        h('div', {}, r.files.filter((f) => !/output-schema\.json$/.test(f)).map((f) => fileToggle(`${fileUrl}?path=${encodeURIComponent(f)}`, f.split('/').pop()))),
    ]), 'call-receipts');
  const heading = stats ? h('h3', {tabindex:-1}, 'Filter call receipts') : null;
  const filters = stats && receiptFilters(stats.calls.map((c,i)=>({
    ...c, activity:receiptActivity(rows[i]).group
  })), receipts, heading, stats.assignmentFolders);
  return [
    shared ? h('p',{class:'notice'},shared+' calls share attempt folders. Token counts come from receipts. '+
      'Files cannot be attributed to individual calls.'+(stats?' Shared logs are excluded from observed tool results.':'')) : null,
    mismatch ? h('p', {class:'notice'}, 'Receipt breakdown unavailable. Reload to refresh.') :
    stats ? callBreakdown(stats, heading, filters.overview) : h('p', { class: 'small muted' }, `${rows.length} calls · ${rows.filter((r) => r.mode === 'repair').length} repairs · tokens in ${fmtNum(tin)} (${cacheLabel(tin, cached)}) / out ${fmtNum(tout)} · model time ${fmtMs(rows.reduce((n, r) => n + (r.elapsed_ms || 0), 0))}`),
    filters?.controls,
    receipts,
  ];
}

async function callsView(id) {
  const base = `/api/prs/${encodeURIComponent(id)}`;
  const data = await api('GET', base + '/calls?breakdown=1');
  const events = data.stats?.context_events || [];
  const calls=callsTable(data.rows || data, base + '/file', data.stats);
  return [
    id.includes('~') ? h('p',{class:'notice'},'These are plan and review receipts. Preflight and calls without receipts are counted separately in the session total above.') : null,
    data.stats?.forecast ? h('p',{class:'small'},'Packet forecast '+data.stats.forecast.status+
      ' / minimum remaining calls '+fmtNum(data.stats.forecast.minimum_packet_calls)+
      ' / estimated input ~'+fmtNum(data.stats.forecast.estimated_input)+' (excludes repairs and synthesis)') : null,
    (data.stats?.context_roots||[]).map(root=>h('details',{class:'panel'},
      h('summary',{},root.id+' / split review / '+root.validated+' of '+root.required+
        ' obligations validated / '+(root.mode?root.verified+' verified / '+root.unresolved+' unresolved ('+root.mode+') / ':'')+root.missing+' missing'),
      ...root.children.map(c=>h('div',{class:'small'},c.seam?'Cross-unit ':'Unit ',c.id,' ',
        h('span',{class:(c.verified??c.validated)?'badge ok':'badge warn'},c.verified===false?'unresolved':c.validated?'validated':'incomplete'))))),
    events.length ? h('details',{class:'panel',open:events.some(e=>e.blocked)},
      h('summary',{},'Recent context checks'),
      ...events.map(e=>h('div',{class:'small'},e.label+' '+e.decision+' ~'+fmtNum(e.estimate)+' / '+(e.limit==null?'unknown':fmtNum(e.limit))))) : null,
    ...(Array.isArray(calls) ? calls : [calls])
  ];
}

// ---------- ticket extras ----------
async function ticketExtras(key) {
  const [intake, calls] = await Promise.all([api('GET', `/api/tickets/${encodeURIComponent(key)}/intake`), api('GET', `/api/tickets/${encodeURIComponent(key)}/calls`)]);
  const fileUrl = (p) => `/api/tickets/${encodeURIComponent(key)}/file?path=${encodeURIComponent(p)}`;
  return [
    h('h2', {}, 'Intake'),
    h('div', { class: 'kv' },
      h('dt', {}, 'Source'), h('dd', {}, intake.source || '—'),
      h('dt', {}, 'Confluence pages'), h('dd', {}, intake.confluence_pages.length ? intake.confluence_pages.map((p) => `${p.title} (${p.id})`).join(' · ') : 'none'),
      h('dt', {}, 'Evidence files'), h('dd', {}, intake.evidence.map((f) => fileToggle(fileUrl(f), f))),
      h('dt', {}, 'Documents'), h('dd', {}, intake.docs.map((f) => fileToggle(fileUrl(f), f))),
      h('dt', {}, 'Rejected specs'), h('dd', {}, intake.spec_history.length ? intake.spec_history.map((f) => fileToggle(fileUrl(f), f.split('/').pop())) : 'none')),
    h('h2', {}, 'Model calls'),
    callsTable(calls, `/api/tickets/${encodeURIComponent(key)}/file`),
  ];
}

// ---------- settings ----------
// Plain names for the settings a new user sees first.
const FRIENDLY = {
  CODEX_MODEL: 'Model',
  CODEX_EFFORT: 'Reasoning effort',
  ARW_OUTPUT_LANGUAGE: 'Language of findings and reports',
  ARW_WORKERS: 'Reviewers working in parallel',
  ARW_MAX_CALLS: 'Model calls per review',
  ARW_MAX_INPUT_TOKENS: 'Input tokens per review',
  ARW_REVIEW_MODE: 'Review mode',
  ARW_PR_INTENT: 'A PR without a ticket',
};

const SETTING_GROUPS = {
  executor: 'Execution', review: 'Review quality', static: 'Code analysis',
  automation: 'Automation', jira: 'Integrations', mcp: 'Integrations',
};

function searchText(text) {
  return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/[_-]/g, ' ');
}

function settingsMeta(s) {
  const budget = ['ARW_MAX_CALLS', 'ARW_MAX_INPUT_TOKENS'].includes(s.key);
  const overview = s.essential || budget || s.key === 'ARW_REVIEW_MODE';
  const group = budget ? 'Cost & limits' : overview ? 'General' : SETTING_GROUPS[s.group] || 'Other';
  const label = s.key.replace(/^ARW_/, '').replaceAll('_', ' ').toLowerCase();
  const title = FRIENDLY[s.key] || label[0].toUpperCase() + label.slice(1);
  const tags = budget ? 'budget cost chi phí ngân sách giới hạn' :
    ({ CODEX_MODEL: 'mô hình', CODEX_EFFORT: 'suy luận', ARW_OUTPUT_LANGUAGE: 'ngôn ngữ', ARW_WORKERS: 'song song' })[s.key] || '';
  return { ...s, title, group, overview, index: searchText([s.key, title, group, s.help, tags].join(' ')) };
}

function matchesSetting(s, query, filter) {
  if (filter === 'custom' && !(s.source === '.env' && (s.type === 'secret' ? s.set : (s.value || s.default) !== s.default))) return false;
  if (filter === 'file' && s.source !== '.env' && !s.source.includes('overrides')) return false;
  if (filter === 'environment' && !s.source.startsWith('environment')) return false;
  return searchText(query).trim().split(/\s+/).every(word => s.index.includes(word));
}

function settingChangeText(s, value) {
  if (s.type === 'secret') return value === null ? 'Clear secret' : 'Replace secret';
  const display = v => v === '0' && s.group === 'Cost & limits' ? 'Unlimited' : v || '(empty)';
  return display(s.value || s.default) + ' → ' + (value === null ? 'Reset to default' : display(value));
}

// One input per setting; returns { row, read } where read() yields the
// change to send (undefined = unchanged, null = reset to default).
function settingField(s) {
  const id = `set-${s.key}`;
  let input;
  let reset = false;
  if (s.type === 'bool') input = h('input', { id, type: 'checkbox', checked: (s.value || s.default) === '1' });
  else if (s.type === 'enum') input = h('select', { id }, s.options.map((o) => h('option', { value: o, selected: (s.value || s.default) === o }, o || '(default)')));
  else if (s.type === 'secret') input = h('input', { id, type: 'password', autocomplete: 'off', placeholder: s.set ? '•••••• (set — type to replace)' : '(not set)' });
  else input = h('input', { id, type: s.type === 'number' ? 'number' : 'text', value: s.value, placeholder: s.default || '', min: s.range ? s.range[0] : null, max: s.range ? s.range[1] : null, list: /MODEL$/.test(s.key) ? 'model-list' : null, class: 'wide' });
  const clear = s.type === 'secret' && s.set ? h('label', { class: 'small' }, h('input', { type: 'checkbox', onchange: (e) => { reset = e.target.checked; input.disabled = reset; } }), ' clear') : null;
  const resetBtn = s.source === '.env' && s.type !== 'secret' ? h('button', { type: 'button', class: 'linkbtn small', title: `back to default (${s.default || 'empty'})`, onclick: () => { reset = !reset; input.disabled = reset; resetBtn.textContent = reset ? 'Undo reset' : 'reset'; } }, 'reset') : null;
  const help = s.help.length > 150 ? h('details', {}, h('summary', {}, 'How this works'), s.help) : s.help;
  const row = h('div', { class: 'setting' },
    h('label', { for: id, class: 'setting-key' }, h('strong', {}, s.title), h('code', {}, s.key), h('span', { class: `badge ${s.source === '.env' ? 'ok' : ''}` }, s.source)),
    h('div', {}, h('div', { class: 'row' }, input, clear, resetBtn),
      s.source.startsWith('environment') ? h('div', { class: 'small' }, 'The environment takes priority. Edits only change .env.') : null,
      h('div', { class: 'small muted' }, help, s.default && s.type !== 'secret' ? ` Default: ${s.default}.` : '')));
  // Browsers normalize invalid numbers and unknown select values on load.
  // A save in another category must never overwrite those untouched keys.
  let edited = false;
  input.addEventListener('input', () => { edited = true; });
  input.addEventListener('change', () => { edited = true; });
  const read = () => {
    if (reset) return null;
    if (!edited) return undefined;
    if (s.type === 'bool') {
      const v = input.checked ? '1' : '0';
      return v === (s.value || s.default) ? undefined : v;
    }
    if (s.type === 'secret') return input.value.trim() ? input.value : undefined;
    // A select starts on the effective value (often the default): compare to that.
    if (s.type === 'enum') return input.value === (s.value || s.default) ? undefined : input.value;
    return input.value === s.value ? undefined : input.value;
  };
  return { row, read, input };
}

// Keep a single field per key alive across searches and category changes.
function preferences(env) {
  const all = env.filter(s => s.key !== 'ARW_PRESET').map(settingsMeta);
  const fields = all.map(s => ({ s, ...settingField(s) }));
  const groups = [...new Set(all.map(s => s.group))].sort();
  const results = h('div', { class: 'preferences-results' });
  const count = h('span', { class: 'small muted', role: 'status' });
  const search = h('input', { type: 'search', placeholder: 'Search by name, key or purpose…', 'aria-label': 'Search settings' });
  const filter = h('select', { 'aria-label': 'Filter by source' },
    Object.entries({ all: 'All sources', custom: 'Customized', file: 'In .env', environment: 'Environment' }).map(([value, label]) =>
      h('option', { value }, label + ' (' + all.filter(s => matchesSetting(s, '', value)).length + ')')));
  const menu = h('div', { class: 'pref-menu', role: 'group', 'aria-label': 'Categories' });
  let category = 'Overview';
  const tabs = ['Overview', 'Cost & limits', ...groups.filter(g => !['Cost & limits', 'General'].includes(g)), 'All'].map(name => {
    const btn = h('button', { type: 'button', onclick: () => {
      category = name;
      search.value = '';
      filter.value = 'all';
      show();
    } }, name);
    menu.append(btn);
    return { name, btn };
  });
  function show() {
    const searching = search.value.trim() || filter.value !== 'all';
    const active = searching ? 'All' : category;
    for (const { name, btn } of tabs) btn.setAttribute('aria-pressed', String(name === active));
    const visible = fields.filter(({ s }) => (active === 'All' || (active === 'Overview' ? s.overview : s.group === active))
      && matchesSetting(s, search.value, filter.value));
    put(count, visible.length + ' of ' + fields.length + ' settings');
    const order = active === 'Overview' ? ['General', 'Cost & limits'] : groups;
    put(results, visible.length ? order.map(group => {
      const rows = visible.filter(f => f.s.group === group);
      if (!rows.length) return null;
      return h('section', { class: 'panel' }, h('h2', {}, group),
        group === 'Cost & limits' ? h('p', { class: 'small muted' }, '0 means unlimited. Reaching a limit can leave parts of a review unchecked.') : null,
        group === 'Integrations' ? h('p', { class: 'small muted' }, 'Configure the MCP server in Workspace. Saved secrets are never displayed.') : null,
        rows.map(f => f.row));
    }) : h('p', { class: 'panel' }, 'No settings match. Try another term or clear filters.'));
  }
  const clear = h('button', { class: 'linkbtn', onclick: () => { search.value = ''; filter.value = 'all'; show(); search.focus(); } }, 'Clear filters');
  search.addEventListener('input', show);
  filter.addEventListener('change', show);

  const summary = h('summary', {});
  const diff = h('div', { class: 'pref-diff' });
  const review = h('details', {}, summary, diff);
  const msg = h('div', { class: 'err small', role: 'alert' });
  const save = h('button', { class: 'btn primary', onclick: async () => {
    const invalid = fields.find(f => !f.input.disabled && (f.input.validity.badInput || (f.read() !== undefined && !f.input.validity.valid)));
    if (invalid) {
      search.value = invalid.s.key;
      filter.value = 'all';
      show();
      invalid.input.reportValidity();
      return;
    }
    const changes = Object.fromEntries(pending().map(f => [f.s.key, f.read()]));
    if (!Object.keys(changes).length) return;
    panel.inert = true;
    try {
      const r = await api('PUT', '/api/settings/env', { changes });
      toast('Saved ' + r.updated.join(', '));
      actions.hidden = true;
      await loadConfig().catch(() => toast('Preferences saved. Reload to refresh the header.'));
      if (panel.isConnected) await render();
    } catch (err) {
      put(msg, err.message);
    } finally {
      panel.inert = false;
    }
  } }, 'Save changes');
  const discard = h('button', { class: 'btn', onclick: () => {
    if (confirm('Discard all unsaved preference changes?')) panel.replaceWith(preferences(env));
  } }, 'Discard');
  const actions = h('div', { class: 'pref-actions' }, review, h('div', { class: 'row' }, discard, save), msg);
  const pending = () => fields.filter(f => f.read() !== undefined);
  function update() {
    const dirty = pending();
    actions.hidden = !dirty.length && !fields.some(f => f.input.validity.badInput);
    put(summary, 'Review changes (' + dirty.length + ')');
    put(diff, dirty.map(f => h('div', {}, h('strong', {}, f.s.title + ' '), settingChangeText(f.s, f.read()))));
    put(msg);
  }
  const panel = h('div', { class: 'preferences' },
    h('div', { class: 'row pref-search' }, search, filter, clear),
    h('div', { class: 'pref-grid' }, h('div', {}, menu, count), results), actions);
  results.addEventListener('input', update);
  results.addEventListener('change', update);
  results.addEventListener('click', e => { if (e.target.tagName === 'BUTTON') update(); });
  show();
  update();
  return panel;
}

function linesToMap(text, sep) {
  const out = {};
  for (const line of String(text).split('\n').map((l) => l.trim()).filter(Boolean)) {
    const i = line.indexOf(sep);
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

const MCP_PRESET = {
  transport: 'stdio',
  command: 'docker',
  args: ['run', '-i', '--rm', '-e', 'JIRA_URL', '-e', 'JIRA_PERSONAL_TOKEN', '-e', 'CONFLUENCE_URL', '-e', 'CONFLUENCE_PERSONAL_TOKEN', 'ghcr.io/sooperset/mcp-atlassian:latest'],
  env: { JIRA_URL: '${JIRA_URL}', JIRA_PERSONAL_TOKEN: '${JIRA_PAT}', CONFLUENCE_URL: '${CONFLUENCE_URL}', CONFLUENCE_PERSONAL_TOKEN: '${CONFLUENCE_PAT}' },
  tools: {},
};

function editorCell(label, control) {
  return h('td', {}, h('label', { class: 'editor-cell' }, h('span', {}, label), control));
}

function mcpEditor(saved) {
  let cfg = saved ? JSON.parse(JSON.stringify(saved)) : null;
  const holder = h('div', {});
  const result = h('div', {});
  const draw = () => {
    const c = cfg || { transport: 'stdio', command: '', args: [], env: {}, tools: {} };
    const transport = h('select', { 'aria-label': 'Transport' }, ['stdio', 'http'].map((t) => h('option', { value: t, selected: c.transport === t }, t)));
    const command = h('input', { type: 'text', class: 'wide', value: c.command || '', placeholder: 'docker / npx / uvx / path to server' });
    const args = h('textarea', { class: 'wide', placeholder: 'one argument per line' });
    args.value = (c.args || []).join('\n');
    const env = h('textarea', { class: 'wide', placeholder: 'NAME=${SETTING} per line' });
    env.value = Object.entries(c.env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
    const url = h('input', { type: 'text', class: 'wide', value: c.url || '', placeholder: 'https://mcp.example/atlassian/mcp' });
    const headers = h('textarea', { class: 'wide', placeholder: 'Authorization: Bearer ${ATLASSIAN_MCP_TOKEN}' });
    headers.value = Object.entries(c.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
    const toolRow = (kind, def) => {
      const t = c.tools && kind in c.tools ? c.tools[kind] : undefined;
      const off = h('input', { type: 'checkbox', checked: t === null, 'aria-label': 'Turn off ' + kind });
      const name = h('input', { type: 'text', value: t && t.name ? t.name : '', placeholder: def, 'aria-label': 'Tool name for ' + kind });
      const args2 = h('input', { type: 'text', class: 'wide', value: t && t.args ? JSON.stringify(t.args) : '', placeholder: 'arguments JSON (default for the server)', 'aria-label': 'Arguments for ' + kind });
      return { kind, off, name, args: args2, row: h('tr', {}, h('th', {scope:'row'}, kind), editorCell('Tool name', name), editorCell('Arguments', args2), h('td', {}, kind === 'issue' ? '' : h('label', { class: 'small' }, off, ' off'))) };
    };
    // attachments is off unless a tool name is given: the server must write
    // into a directory on this machine (not inside a container).
    const tools = [toolRow('issue', 'jira_get_issue'), toolRow('page', 'confluence_get_page'), toolRow('search', 'confluence_search'), toolRow('attachments', 'jira_download_attachments (optional, images)')];
    const stdioBox = h('div', { hidden: c.transport !== 'stdio' }, h('label', { class: 'field' }, 'Command', command), h('label', { class: 'field' }, 'Arguments', args), h('label', { class: 'field' }, 'Environment (values may use ${SETTING})', env));
    const httpBox = h('div', { hidden: c.transport !== 'http' }, h('label', { class: 'field' }, 'URL', url), h('label', { class: 'field' }, 'Headers (Name: value)', headers));
    transport.addEventListener('change', () => {
      stdioBox.hidden = transport.value !== 'stdio';
      httpBox.hidden = transport.value !== 'http';
    });
    const collect = () => {
      const out = { transport: transport.value, tools: {} };
      if (out.transport === 'stdio') Object.assign(out, { command: command.value.trim(), args: args.value.split('\n').map((s) => s.trim()).filter(Boolean), env: linesToMap(env.value, '=') });
      else Object.assign(out, { url: url.value.trim(), headers: linesToMap(headers.value, ':') });
      for (const t of tools) {
        if (t.off.checked) out.tools[t.kind] = null;
        else if (t.name.value.trim()) {
          let a;
          if (t.args.value.trim()) a = JSON.parse(t.args.value);
          out.tools[t.kind] = { name: t.name.value.trim(), ...(a ? { args: a } : {}) };
        }
      }
      return out;
    };
    const guard = (fn) => async () => {
      try {
        await fn();
      } catch (err) {
        put(result, h('div', { class: 'notice bad' }, err.message));
      }
    };
    put(holder,
      h('div', { class: 'row' }, h('span', { class: 'label' }, 'Transport'), transport,
        h('button', { type: 'button', class: 'btn', onclick: () => { cfg = JSON.parse(JSON.stringify(MCP_PRESET)); draw(); } }, 'Preset: mcp-atlassian (docker)')),
      stdioBox, httpBox,
      h('div', { class: 'label mt12' }, 'Tool mapping (empty = mcp-atlassian names)'),
      h('table', { class: 'editor-table' }, h('thead', {}, h('tr', {}, ['Use', 'Tool name', 'Arguments', ''].map((c) => h('th', {}, c)))), h('tbody', {}, tools.map((x) => x.row))),
      h('div', { class: 'row mt12' },
        h('button', { class: 'btn', onclick: guard(async () => {
          put(result, h('p', { class: 'small muted' }, 'Connecting…'));
          const r = await api('POST', '/api/settings/mcp/test', { server: collect() });
          put(result, r.ok ? h('div', { class: 'notice' }, `Connected to ${(r.server && r.server.name) || 'server'}: ${r.tools} tools, mapped tools present.`) : h('div', { class: 'notice bad' }, r.error || `Missing tools on the server: ${r.missing.join(', ')}`));
        }) }, 'Test connection'),
        h('button', { class: 'btn primary', onclick: guard(async () => {
          await api('PUT', '/api/settings/mcp', { server: collect() });
          toast('MCP configuration saved');
          render();
        }) }, 'Save MCP server'),
        saved ? h('button', { class: 'btn danger', onclick: guard(async () => {
          if (!confirm('Remove the MCP configuration? Ticket intake falls back to REST or files.')) return;
          await api('PUT', '/api/settings/mcp', { server: null });
          toast('MCP configuration removed');
          render();
        }) }, 'Remove') : null),
      result);
  };
  draw();
  return holder;
}

function reposEditor(repos) {
  const labels = { name: 'Repository', checkout: 'Local checkout', remote: 'Remote' };
  const rows = Object.entries(repos).map(([name, r]) => ({ name, checkout: r.checkout, remote: r.remote || '', watch: Boolean(r.watch) }));
  const body = h('tbody', {});
  const msg = h('div', {});
  const draw = () => put(body, rows.map((r, i) => h('tr', {},
    ...Object.keys(labels).map(k => editorCell(labels[k], h('input', { type: 'text', class: 'wide', 'aria-label': labels[k] + ' ' + (i + 1), value: r[k], placeholder: { name: 'owner/repository', checkout: 'D:/src/repo', remote: 'origin' }[k], oninput: (e) => { r[k] = e.target.value; } }))),
    editorCell('Watch', h('input', { type: 'checkbox', checked: r.watch, 'aria-label': 'Watch repository ' + (i + 1), onchange: (e) => { r.watch = e.target.checked; } })),
    h('td', {}, h('button', { type: 'button', class: 'linkbtn', 'aria-label': 'Remove repository ' + (i + 1), onclick: () => {
      rows.splice(i, 1);
      draw();
      (body.rows[Math.min(i, rows.length - 1)]?.querySelector('input') || add).focus();
    } }, 'remove')))));
  const add = h('button', { type: 'button', class: 'btn', onclick: () => {
    rows.push({ name: '', checkout: '', remote: '' });
    draw();
    body.lastElementChild.querySelector('input').focus();
  } }, 'Add repository');
  draw();
  return h('div', {},
    h('table', { class: 'editor-table' }, h('thead', {}, h('tr', {}, [...Object.values(labels), 'Watch', ''].map((c) => h('th', {}, c)))), body),
    h('p', { class: 'small muted' }, 'Watch: with ARW_WATCH on (Automation below), new PRs and new pushes are reviewed automatically; drafts and PRs labelled arw:skip are left alone.'),
    h('div', { class: 'row' },
      add,
      h('button', { class: 'btn primary', onclick: async () => {
        try {
          await api('PUT', '/api/settings/repos', { repos: rows.filter((r) => r.name || r.checkout) });
          toast('Repositories saved');
          await loadConfig();
          render();
        } catch (err) {
          put(msg, h('div', { class: 'notice bad' }, err.message));
        }
      } }, 'Save')),
    msg);
}

const mb = (b) => `${(b / 1048576).toFixed(1)} MB`;

// Measuring runs/ and wt/ walks every file: with many runs it takes a while.
// The panel opens with its controls and measures only when asked (and again,
// with the server's answer refreshed, on request).
function diskPanel() {
  const days = h('input', { type: 'number', min: '0', value: '14' });
  const runs = h('input', { type: 'checkbox' });
  const guard = previewGuard();
  const report = h('div',{role:'status'});
  const key = () => JSON.stringify([days.value,runs.checked]);
  const apply = h('button',{class:'btn danger',disabled:true,onclick:()=>{
    if (!guard.ready(key()) || !confirm('Remove '+(runs.checked?'whole runs':'worktrees and attempt files')+' untouched for '+days.value+' days?')) return;
    invalidate();
    startJob(api('POST','/api/clean',{olderThan:Number(days.value),runs:runs.checked,apply:true}),'Cleanup');
  }},'Clean up');
  function invalidate() {
    guard.begin(null);
    apply.disabled = true;
    put(report,'Preview these options before cleaning up.');
  }
  days.required = true;
  days.oninput = runs.onchange = invalidate;
  const preview = h('button',{class:'btn',onclick:async()=>{
    if (!days.reportValidity()) return;
    const request = guard.begin(key());
    apply.disabled = true;
    const log = h('pre',{class:'log live-log'});
    put(report,'Preparing preview…',log);
    try {
      const job = await api('POST','/api/clean',{olderThan:Number(days.value),runs:runs.checked,apply:false});
      if (!guard.current(request) || !report.isConnected) return;
      followJob(job.id,{pre:log,onEnd:j=>{
        if (!guard.current(request)) return;
        if (j.status === 'succeeded' && guard.accept(request)) apply.disabled = false;
        put(report,apply.disabled?'Preview incomplete. Try again.':'Check the preview before removing files.',log);
      }});
    } catch (err) { if (guard.current(request)) put(report,err.message); }
  }},'Preview');
  invalidate();
  const usage = h('div', {});
  const measure = async (refresh) => {
    put(usage, h('p', { class: 'muted small', role: 'status' }, 'Measuring runs and worktrees… (the dashboard stays usable meanwhile)'));
    try {
      const rows = await api('GET', `/api/disk${refresh ? '?refresh=1' : ''}`);
      const total = rows.reduce((n, r) => n + r.size, 0);
      put(usage,
        h('div', { class: 'row' }, h('strong', {}, `${mb(total)} in ${rows.length} run(s)`), h('button', { type: 'button', class: 'btn', onclick: () => measure(true) }, 'Refresh')),
        rows.length ? table(['Run', 'Size', 'Worktrees', 'Attempt files', 'Last activity'], rows.slice(0, 20).map((r) => [h('a', { href: r.kind === 'pr' ? `#/pr/${r.id}` : `#/ticket/${r.id}` }, r.id), mb(r.size), r.worktrees ? `${r.worktrees} · ${mb(r.worktree_bytes)}` : '—', mb(r.attempts), h('span', { class: 'small muted' }, fmtTime(r.last))])) : h('p', { class: 'muted' }, 'No runs yet.'));
    } catch (err) {
      put(usage, h('div', { class: 'notice bad' }, `Could not measure: ${err.message}`), h('button', { type: 'button', class: 'btn', onclick: () => measure(true) }, 'Try again'));
    }
  };
  put(usage, h('button', { type: 'button', class: 'btn', onclick: () => measure(false) }, 'Calculate disk usage'), h('span', { class: 'small muted' }, ' Walks runs/ and the worktrees; with many runs it takes a moment.'));
  return h('section', { class: 'panel' },
    h('h2', {}, 'Disk usage'),
    usage,
    h('div', { class: 'row mt12' }, h('label', { class: 'small' }, 'Untouched for ', days, ' days'), h('label', { class: 'small' }, runs, ' whole runs (otherwise worktrees and attempt files)'),
      preview, apply), report,
    h('p', { class: 'small muted' }, 'Removing a review worktree makes that run read-only: reports stay, re-validation and the source view need it.'));
}

// ---------- insights: retrospective, checklist proposals, acceptance ----------
function reviewCostGroup(title, rows) {
  const known = rows.filter(r => r.missing === 0);
  const unfinished = known.filter(r => !r.complete);
  const completed = known.length - unfinished.length;
  const sum = (list, key) => {
    const value = list.reduce((n,r) => n + r[key], 0);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  const reported = sum(rows,'tokens'), total = sum(known,'tokens'), partial = sum(unfinished,'tokens');
  const missing = sum(rows,'missing'), unnamed = sum(rows,'unattributed');
  const count = (n,label) => fmtNum(n) + ' ' + label + (n === 1 ? '' : 's');
  const ordered = [...rows].sort((a,b) => b.tokens - a.tokens || a.id.localeCompare(b.id));
  const entry = row => h('li', {class:'review-cost-line'},
    h('a', {href:'#/pr/'+row.id, onclick:() => TabState.set('pr-tab:'+row.id,'Cost')},
      row.id.replace('__','/').replace(/__(\d+)$/, '#$1')),
    h('span', {}, row.complete ? 'Complete' : 'Unfinished'),
    h('span', {}, fmtNum(row.tokens) + (row.missing ? ' reported tokens' : ' tokens')),
    row.missing ? h('span', {class:'small'}, count(row.missing,'call') + ' missing usage') : null);
  return h('section', {class:'review-cost-group'},
    h('h3', {}, title),
    h('p', {}, count(rows.length,'review'), ' · ', fmtNum(rows.filter(r=>r.complete).length), ' complete · ',
      count(sum(rows,'calls'),'call'), ' · ', reported == null ? 'Token sum unknown' : fmtNum(reported) + ' reported tokens'),
    missing ? h('p', {class:'notice'}, 'Total unknown. ', count(missing,'call'), ' missing usage across ',
      count(rows.length-known.length,'review'), '. Those reviews are outside the ratio below.') : null,
    reported == null || !known.length ? h('p', {}, 'Cost per completion unknown.') :
      h('div', {class:'review-cost-metric'},
        h('strong', {}, completed ? fmtNum(Math.round(total/completed)) + ' tokens per completed review'
          : 'No completed reviews with full token counts.'),
        h('div', {}, 'With full token counts · ', count(known.length,'review'), ' · ',
          fmtNum(total), ' tokens · ', fmtNum(completed), ' complete'),
        unfinished.length ? h('div', {}, fmtNum(partial), ' tokens in ', count(unfinished.length,'unfinished review'),
          total ? ' (' + (100*partial/total).toFixed(1) + '%)' : '') : null),
    unnamed ? h('p', {class:'small muted'}, 'Model name missing on ', count(unnamed,'call'), '.') : null,
    h('p', {class:'small muted'}, 'Open Cost for the current review. Sorted by reported tokens.'),
    h('ul', {class:'review-cost-list'}, ordered.slice(0,5).map(entry)),
    ordered.length > 5 ? h('details', {class:'fold'},
      h('summary', {}, 'Show ', fmtNum(ordered.length-5), ' more'),
      h('ul', {class:'review-cost-list'}, ordered.slice(5).map(entry))) : null);
}

function reviewCostView(rows) {
  if (!rows.length) return h('p', {}, 'No saved reviews in this period.');
  const prs = rows.filter(r=>r.kind==='pr'), local = rows.filter(r=>r.kind==='local');
  const excluded = rows.filter(r=>r.reason);
  return h('div', {},
    h('p', {class:'small muted'}, 'One current snapshot per review active in this period. Planning and review only. ',
      'Older revisions, tickets and separate reviewer sessions are excluded.'),
    excluded.length ? h('details', {class:'fold'},
      h('summary', {}, fmtNum(excluded.length), ' outside the totals'),
      h('ul', {}, excluded.map(r=>h('li',{},r.id,' · ',r.reason)))) : null,
    prs.length ? reviewCostGroup('Pull requests',prs) : null,
    local.length ? reviewCostGroup('Local diffs',local) : null,
    h('details', {class:'fold small'}, h('summary', {}, 'How to read these numbers'),
      h('p', {}, 'Complete means execution passed with all required work finished and no gaps. It does not mean the change is correct.'),
      h('p', {}, 'Divide input and output from all reviews with full counts, including unfinished work, by completions in that same group. ',
        'Cache hits and repairs are included once. Review size, tools and settings can vary. These figures do not establish savings or ROI.')));
}

function reviewCostPanel(since, signal) {
  const content = h('div', {});
  let loaded = false;
  async function refresh() {
    loaded = true;
    put(content,h('p',{role:'status'},'Reading saved costs…'));
    try {
      const rows = await api('GET', '/api/review-costs'+(since==='all'?'':'?since='+since), undefined, signal);
      put(content,reviewCostView(rows),h('button',{class:'btn',onclick:refresh},'Refresh costs'));
    } catch (e) {
      if (!signal?.aborted) put(content,h('p',{class:'notice bad',role:'alert'},'Costs unavailable. ',e.message),
        h('button',{class:'btn',onclick:refresh},'Retry costs'));
    }
  }
  const panel = h('details', {class:'panel fold',id:'review-costs',open:document.getElementById('review-costs')?.open,
    ontoggle:()=>{if (panel.open && !loaded) return refresh();}},
    h('summary', {}, 'Tokens per completed review'), content);
  return panel;
}

async function renderInsights() {
  const since = TabState.get('retro-since') || '30';
  const pick = h('select', { 'aria-label': 'period' }, [['7', 'last 7 days'], ['30', 'last 30 days'], ['90', 'last 90 days'], ['all', 'all runs']].map(([v, l]) => h('option', { value: v, selected: v === since }, l)));
  pick.addEventListener('change', () => { TabState.set('retro-since', pick.value); render(); });
  const pctOf = (x) => (x == null ? '–' : `${Math.round(x * 100)}%`);
  // The page opens at once; each part fills in when its own answer arrives
  // (the parts are computed from the run directories, which can take a while).
  const wait = (what) => h('p', { class: 'muted small', role: 'status' }, `Loading ${what}…`);
  const fail = (what, err) => h('div', { class: 'notice bad' }, `${what}: ${err.message}`);
  const retroTop = h('div', {}, wait('the retrospective'));
  const proposalsBox = h('div', {}, wait('checklist proposals'));
  const retroBottom = h('div', {});
  const acceptanceBox = h('div', {}, wait('acceptance'));
  put($main,
    h('h1', {}, 'Insights'),
    h('p', { class: 'muted' }, 'Based on local runs and recorded decisions. Missing labels are unknown. Small samples may not represent future reviews.'),
    h('div', { class: 'row' }, pick),
    retroTop,
    isDemoMode() ? null : reviewCostPanel(since, state.navigationRead?.signal),
    h('details', { class: 'panel fold', open: true }, h('summary', {}, 'Feedback & acceptance'), acceptanceBox),
    h('details', { class: 'panel fold' }, h('summary', {}, 'Jobs, validation and reviewers'), retroBottom),
    h('details', { class: 'panel fold' }, h('summary', {}, 'Checklist proposals'), proposalsBox),
  );
  api('GET', `/api/retro${since === 'all' ? '' : `?since=${since}`}`).then((r) => {
    const t = r.totals;
    put(retroTop,
      h('div', { class: 'stats' }, stat(t.runs, 'runs'), stat(t.calls, 'model calls'), stat(t.repairs, 'repairs'), stat(t.input_tokens, 'input tokens'), stat(t.findings, 'findings'), stat(t.withdrawn, 'withdrawn')),
      ...section('Suggestions', h('ul', {}, r.suggestions.map((s) => h('li', {}, h('span', { class: 'badge' }, s.area), ` ${s.text}`)))));
    put(retroBottom,
      ...section('Jobs', table(['Kind', 'Jobs', 'Calls', 'Repairs', 'First try', 'Ended invalid', 'Input tokens'],
        Object.entries(r.kinds).sort((a, b) => b[1].input_tokens - a[1].input_tokens).map(([k, x]) => [h('span', { class: 'mono small' }, k), x.jobs, x.calls, x.repairs, pctOf(x.first_try_rate), x.failed, fmtNum(x.input_tokens)]))),
      ...section('Most common validator rejections', r.patterns.length
        ? h('ul', {}, r.patterns.slice(0, 15).map((p) => h('li', { class: 'small' }, h('strong', {}, `${p.count}× `), h('code', {}, p.pattern), h('span', { class: 'muted' }, ` — ${Object.keys(p.kinds).join(', ')}`))))
        : h('p', { class: 'muted small' }, 'None recorded.')),
      ...section('Who produces findings', table(['Reviewer', 'Findings', 'Own', 'Withdrawn', 'Kept', 'Dropped'],
        Object.entries(r.producers).map(([w, p]) => [w, p.findings, p.canonical, p.withdrawn, p.kept, p.dropped]))));
  }, (err) => put(retroTop, fail('Retrospective', err)));
  api('GET', '/api/checklist/proposals').then(
    (mined) => put(proposalsBox, ...section(`Checklist proposals (${mined.proposals.length})`, checklistProposals(mined))),
    (err) => put(proposalsBox, fail('Checklist proposals', err)));
  api('GET', '/api/acceptance').then(
    (acc) => put(acceptanceBox, acceptanceView(acc)),
    (err) => put(acceptanceBox, fail('Acceptance', err)));
}

function checklistProposals(mined) {
  if (!mined.proposals.length) return h('p', { class: 'muted small' }, `Nothing to propose from ${mined.decided} decided finding(s). Proposals appear when the same kind of finding is kept, or rejected, in at least two reviews.`);
  const kindText = { add: 'add a viewpoint', avoid: 'stop reporting', revise: 'revise an item' };
  return mined.proposals.map((p) => {
    const text = h('input', { type: 'text', class: 'minw', value: p.text, maxlength: '300', 'aria-label': 'checklist line' });
    const cat = h('input', { type: 'text', value: p.kind === 'avoid' ? 'NO' : 'LR', pattern: '[A-Z]{2,4}', size: '4', 'aria-label': 'category' });
    const accept = async () => {
      if (!confirm('Add this line to the checklist? Later reviews will cite it.')) return;
      try {
        const res = await api('POST', '/api/checklist/accept', { id: p.id, text: text.value, category: cat.value });
        toast(`Added ${res.id}`);
        render();
      } catch (err) {
        toast(err.message);
      }
    };
    return h('div', { class: 'panel' },
      h('div', { class: 'row' }, h('span', { class: `badge ${p.kind === 'avoid' ? 'warn' : p.kind === 'revise' ? 'bad' : 'ok'}` }, kindText[p.kind]), p.ck ? h('code', {}, p.ck) : null, h('span', { class: 'small muted' }, p.evidence)),
      h('ul', {}, p.examples.map((e) => h('li', { class: 'small' }, h('a', { href: `#/pr/${e.run}` }, e.run), ` ${e.finding} [${e.severity}] ${e.title}`))),
      p.kind === 'revise'
        ? h('p', { class: 'small' }, 'Current line: ', h('q', {}, p.text), ' — edit it in config/policies/checklist.md.')
        : h('div', { class: 'row mt8' }, text, cat, h('button', { class: 'btn primary', onclick: accept }, 'Add to checklist')));
  });
}

// ---------- evals ----------
const pctText = (x) => (x == null ? '–' : `${Math.round(x * 1000) / 10}%`);
// What precision can still be while findings are unlabelled: all of them
// false (low) or all true (high). Counted here so older scorecards show it.
const precisionRange = (t) => {
  const u = t.unlabelled || 0;
  const n = (t.tp || 0) + (t.fp || 0) + u;
  if (!u || !n) return '';
  return `range ${pctText((t.tp || 0) / n).replace('%', '')}–${pctText(((t.tp || 0) + u) / n)}`;
};
const precisionCell = (t) => [pctText(t.precision), precisionRange(t) ? ` (${precisionRange(t)})` : ''].join('');

function evaluationPicks(cases) {
  return Object.fromEntries(cases.filter(c => !c.errors.length).map(c =>
    [c.id,h('input',{type:'checkbox','aria-label':'Select '+c.id})]));
}

async function renderEvals(runId) {
  if (runId && runId.startsWith('compare:')) return renderEvalCompare(...runId.slice(8).split('..'));
  if (runId) return renderEvalRun(runId);
  const route = location.hash;
  put($main, h('p', { role: 'status' }, 'Loading evaluation cases…'));
  const e = await api('GET', '/api/evals');
  if (location.hash !== route) return;
  const running = state.jobs.find((j) => j.kind === 'eval' && ['queued', 'running'].includes(j.status));
  const label = h('input', { type: 'text', placeholder: 'label, e.g. prompt-v2', pattern: '[A-Za-z0-9._\\-]{1,40}', class: 'minw' });
  const picks = evaluationPicks(e.cases);
  const pickA = h('select', { 'aria-label': 'baseline run' }, e.runs.map((r, i) => h('option', { value: r.id, selected: i === 1 }, r.id)));
  const pickB = h('select', { 'aria-label': 'new run' }, e.runs.map((r, i) => h('option', { value: r.id, selected: i === 0 }, r.id)));
  const config = h('select', { 'aria-label': 'configuration' },
    h('option', { value: '' }, 'flags of each case'),
    h('option', { value: 'single-agent' }, 'single-agent (baseline: one reviewer)'),
    h('option', { value: 'multi-agent' }, 'multi-agent (planner, waves, red team)'));
  const runCases = h('button', { class: 'btn primary', onclick: () => start() });
  const updateCount = () => {
    const count = Object.values(picks).filter(box => box.checked).length;
    runCases.disabled = sending || Boolean(running) || !count;
    put(toggle,count && count === Object.keys(picks).length ? 'Clear selection' : 'Select all valid');
    put(runCases, 'Run selected cases (' + count + ')');
  };
  Object.values(picks).forEach(box => box.addEventListener('change', updateCount));
  let sending = false;
  const start = async () => {
    const cases = Object.keys(picks).filter(id => picks[id].checked);
    if (!cases.length || sending || running || !label.reportValidity()) return;
    if (!confirm('Run '+cases.length+' real model reviews using '+config.selectedOptions[0].textContent+'?\n'+cases.join(', '))) return;
    sending = true;
    runCases.disabled = true;
    await startJob(api('POST','/api/evals/run',{cases,label:label.value.trim() || undefined,config:config.value || undefined}),'Eval');
    sending = false;
    updateCount();
  };
  const toggle = h('button',{class:'btn',onclick:()=>{
    const select = !Object.values(picks).every(box => box.checked);
    Object.values(picks).forEach(box => { box.checked = select; });
    updateCount();
  }},'Select all valid');
  updateCount();
  const historyPanel = h('details',{class:'panel fold',open:!e.cases.length},h('summary',{},'Run history ('+e.runs.length+')'));
  const casePanel = h('details',{class:'panel fold',open:!e.runs.length},h('summary',{},'New evaluation · '+e.cases.length+' cases'));
  const compare = e.runs.length > 1 ? h('section',{class:'panel'},
    h('h2',{},'Compare runs'),h('div',{class:'row'},
    h('label',{class:'field'},'Baseline',pickA),h('label',{class:'field'},'Candidate',pickB),
    h('button',{class:'btn primary',onclick:()=>{
      if(pickA.value === pickB.value) return toast('Choose two different runs.');
      location.hash = '#/evals/'+encodeURIComponent('compare:'+pickA.value+'..'+pickB.value);
    }},'Compare'))) : h('p',{class:'muted'},'Compare becomes available after two runs.');
  put($main,
    h('h1', {}, 'Evaluations'),
    h('p', {class:'muted'}, 'Compare past results without model calls. Recall measures expected defects found. Precision uses labelled findings only.'),
    running ? livePanel(running) : null, compare, historyPanel, casePanel);
  add(casePanel, ...section(`Cases (${e.cases.length})`,
      e.cases.length ? [
        h('p',{class:'notice'},'Each selected case runs a real model review. Scoring uses no model.'),
        h('div',{class:'row'},h('label',{class:'field'},'Configuration',config),h('label',{class:'field'},'Run label',label),toggle,runCases)] : null,
      e.cases.length ? table(['', 'Case', 'Repository', 'Expected', 'Not expected', 'Problems'], e.cases.map((c) => [
        picks[c.id] || '', h('strong', {}, c.id), h('span', { class: 'mono small' }, c.repo || ''), c.expected, c.not_expected,
        c.errors.length ? h('span', { class: 'err small' }, c.errors.join('; ')) : h('span', { class: 'badge ok' }, 'ok')]))
        : h('p', { class: 'muted small' }, `No cases yet. Write JSON files in ${e.dir}/cases (see the README), or build one from a reviewed PR: arw eval add --repo owner/name --pr N.`),
    ));
  add(historyPanel,
    ...section('Runs', e.runs.length ? [
      table(['Run', 'Config', 'Recall', 'Precision', 'TP / FP / unlabelled', 'Cases', 'Calls', 'Model', 'Started'], e.runs.map((r) => [
        h('a', { href: `#/evals/${encodeURIComponent(r.id)}` }, r.id), r.config || '–', pctText(r.totals.recall), precisionCell(r.totals),
        `${r.totals.tp} / ${r.totals.fp} / ${r.totals.unlabelled}`, `${r.totals.completed}/${r.totals.cases}`, fmtNum(r.totals.calls), r.model || 'default', fmtTime(r.started_at)])),
    ] : h('p', { class: 'muted small' }, 'No eval runs yet.')),
  );
}

async function renderEvalRun(id) {
  const [card, audit] = await Promise.all([
    api('GET', `/api/evals/${encodeURIComponent(id)}`),
    api('GET', `/api/evals/${encodeURIComponent(id)}/audit`).catch(() => null),
  ]);
  const t = card.totals;
  const label = (caseId, findingId, as, extra = {}) => async () => {
    try {
      await api('POST', `/api/evals/${encodeURIComponent(id)}/label`, { case: caseId, finding: findingId, as, ...extra });
      await api('POST', `/api/evals/${encodeURIComponent(id)}/rescore`, {});
      toast(extra.to ? `Linked ${findingId} as TP to ${extra.to}` : as === 'tp' ? 'Labelled as a real defect' : 'Labelled as a false positive');
      render();
    } catch (err) {
      toast(err.message);
    }
  };
  const verdictCls = { tp: 'ok', fp: 'bad', unlabelled: 'warn' };
  const auditSection = audit
    ? h('section', { class: 'panel' },
      h('h2', {}, 'Calibration audit'),
      h('div', { class: 'stats' },
        stat(audit.near_misses.length, 'near misses'),
        stat(`${Math.round((audit.repairs.repair_rate || 0) * 1000) / 10}%`, `repair rate (${audit.repairs.repair_calls}/${audit.repairs.total_calls})`),
        stat(audit.redteam.total ? `${audit.redteam.FINDING_STANDS}/${audit.redteam.total}` : '0', 'red-team STANDS'),
        stat(audit.redteam.FINDING_WITHDRAWN, 'red-team WITHDRAWN'),
        stat(audit.redteam.UNRESOLVED, 'red-team UNRESOLVED')),
      audit.near_misses.length
        ? [
          h('h3', {}, `Near misses (${audit.near_misses.length})`),
          table(['Case / Label', 'Expected defect', 'Candidate findings', 'Action'], audit.near_misses.flatMap((nm) =>
            nm.candidates.slice(0, 3).map((cand) => [
              h('div', {}, h('strong', {}, nm.case_id), ' ', h('span', { class: 'badge warn' }, nm.label_id), nm.repeat > 1 ? h('span', { class: 'small muted' }, ` r${nm.repeat}`) : null),
              h('span', { class: 'small' }, nm.expected_summary || '—'),
              h('div', {}, cand.severity ? h('span', { class: `badge ${cand.severity}` }, cand.severity) : null, ` ${cand.title}`,
                h('div', { class: 'mono small muted' }, `${cand.id}${cand.path ? ` · ${cand.path}${Array.isArray(cand.lines) ? `:${cand.lines.join('-')}` : ''}` : ''}`)),
              h('button', { type: 'button', class: 'btn primary', onclick: label(nm.case_id, cand.id, 'tp', { to: nm.label_id, repeat: nm.repeat }) }, `Link as TP to ${nm.label_id}`),
            ]))),
        ]
        : h('p', { class: 'small muted' }, 'No near misses to link.'),
      Object.keys(audit.by_unit || {}).length
        ? h('details', { class: 'mt8' },
          h('summary', { class: 'small' }, 'Finding yield by unit role'),
          table(['Unit role', 'Total', 'TP', 'FP', 'Unlabelled'], Object.entries(audit.by_unit)
            .sort((a, b) => b[1].total - a[1].total)
            .map(([k, u]) => [h('span', { class: 'mono small' }, k), u.total, u.tp, u.fp, u.unlabelled])))
        : null)
    : null;
  put($main,
    h('a', { href: '#/evals' }, '← evals'),
    h('h1', {}, `Eval ${card.id}`),
    h('p', { class: 'small muted' }, `tool ${card.tool_sha256.slice(0, 12)} · arw ${String(card.arw_commit || '?').slice(0, 12)} · model ${card.model || 'default'} · ${card.executor} · ${fmtTime(card.started_at)}${card.rescored_at ? ` · re-scored ${fmtTime(card.rescored_at)}` : ''}`),
    h('div', { class: 'stats' }, stat(pctText(t.recall), `recall (${t.found}/${t.expected})`), stat(pctText(t.precision), precisionRange(t) ? `precision · ${precisionRange(t)} with ${t.unlabelled} unlabelled` : 'precision'), stat(t.tp, 'true'), stat(t.fp, 'false'), stat(t.unlabelled, 'unlabelled'), stat(t.calls, 'model calls')),
    auditSection,
    card.cases.map((s) => h('section', { class: 'panel' },
      h('h2', {}, s.id, ' ', statusBadge(s.status)),
      h('p', { class: 'small' }, `recall ${pctText(s.recall)} · precision ${precisionCell(s)} · ${s.cost ? s.cost.calls : 0} calls`, s.recommendation ? ` · ${s.recommendation}` : ''),
      s.error ? h('div', { class: 'notice bad small' }, `exit ${s.exit_code}: ${s.error}`) : null,
      (s.details.expected || []).length ? table(['Expected', 'Found by', 'Severity'], s.details.expected.map((e) => [
        h('strong', {}, e.id), e.found ? e.by.join(', ') : h('span', { class: 'badge bad' }, e.withdrawn_by && e.withdrawn_by.length ? `missed (withdrawn: ${e.withdrawn_by.join(', ')})` : 'missed'),
        e.severity ? `${e.severity}${e.severity_ok === false ? ' (too low)' : ''}` : '–'])) : null,
      (s.details.findings || []).length ? table(['Finding', 'Verdict', 'Label'], s.details.findings.map((f) => [
        h('div', {}, h('span', { class: `badge ${f.severity}` }, f.severity), ` ${f.title}`, h('div', { class: 'mono small muted' }, `${f.id}${f.path ? ` · ${f.path}` : ''}`)),
        h('span', { class: `badge ${verdictCls[f.verdict]}` }, f.verdict, f.labels && f.labels.length ? ` (${f.labels.join(', ')})` : ''),
        f.verdict === 'unlabelled' ? h('div', { class: 'row' },
          h('button', { class: 'btn', onclick: label(s.id, f.id, 'tp') }, 'Real defect'),
          h('button', { class: 'btn', onclick: label(s.id, f.id, 'fp') }, 'False positive')) : ''])) : h('p', { class: 'muted small' }, 'No findings shown.'))),
  );
}

async function renderEvalCompare(a, b) {
  const c = await api('GET', `/api/evals/compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`);
  const pair = (x) => `${pctText(x[0])} → ${pctText(x[1])}`;
  put($main,
    h('a', { href: '#/evals' }, '← evals'),
    h('h1', {}, 'Compare eval runs'),
    h('p', {}, h('span', { class: 'mono' }, c.a.id), ' → ', h('span', { class: 'mono' }, c.b.id)),
    h('div', { class: 'stats' },
      stat(pair([c.a.totals.recall, c.b.totals.recall]), 'recall'),
      stat(pair([c.a.totals.precision, c.b.totals.precision]), 'precision'),
      stat(`${c.a.totals.calls} → ${c.b.totals.calls}`, 'model calls')),
    c.a.tool !== c.b.tool ? h('p', { class: 'small muted' }, 'The review tool changed between these runs.') : null,
    table(['Case', 'Recall', 'Precision', 'False positives', 'Calls', 'Changes'], c.rows.map((r) => [
      r.id, pair(r.recall), pair(r.precision), `${r.fp[0] == null ? '–' : r.fp[0]} → ${r.fp[1]}`, `${r.calls[0] == null ? '–' : r.calls[0]} → ${r.calls[1]}`,
      h('div', {}, r.newly_missed.length ? h('span', { class: 'badge bad' }, `newly missed ${r.newly_missed.join(', ')}`) : null, r.newly_found.length ? h('span', { class: 'badge ok' }, `newly found ${r.newly_found.join(', ')}`) : null)])),
  );
}

// A panel built on demand: a placeholder now, the panel once load() is called
// (once). A failure is shown in its place.
function lazyPanel(build) {
  const box = h('div', {}, h('p', { class: 'muted small', role: 'status' }, 'Loading…'));
  let started = false;
  const load = () => {
    if (started) return;
    started = true;
    Promise.resolve().then(build).then((el) => put(box, el), (err) => put(box, h('div', { class: 'notice bad' }, err.message)));
  };
  return { box, load };
}

async function watchPanel() {
  const w = await api('GET', '/api/watch').catch(() => null);
  if (!w) return null;
  const pollNow = async () => {
    try {
      const r = await api('POST', '/api/watch/poll', {});
      toast(`${r.queued.length} review(s) queued${r.errors.length ? `, ${r.errors.length} error(s)` : ''}`);
      render();
    } catch (err) {
      toast(err.message);
    }
  };
  const wRepos = Array.isArray(w.repos) ? w.repos : [];
  const wState = w.state || {};
  const prs = Object.entries(wState.prs || {}).sort((a, b) => String(b[1].queued_at).localeCompare(String(a[1].queued_at))).slice(0, 10);
  return h('section', { class: 'panel' },
    h('h2', {}, 'Watcher'),
    h('p', { class: 'small' }, w.enabled ? `On: every ${w.interval_s}s` : 'Off (set ARW_WATCH to on under Automation)', ' · watching ', wRepos.length ? wRepos.map((r) => r.name).join(', ') : 'no repository (tick Watch above)'),
    h('div', { class: 'row' }, h('button', { class: 'btn', disabled: isDemoMode() || !wRepos.length, onclick: pollNow }, 'Poll now'),
      (wState.polls || [])[0] ? h('span', { class: 'small muted' }, `last poll ${fmtTime(wState.polls[0].at)}: ${wState.polls[0].queued} queued${wState.polls[0].errors.length ? ` · ${wState.polls[0].errors.join('; ')}` : ''}`) : null),
    prs.length ? table(['PR', 'Head', 'Why', 'Queued'], prs.map(([k, v]) => [k, h('span', { class: 'mono small' }, String(v.head).slice(0, 12)), v.reason, fmtTime(v.queued_at)])) : null);
}

async function memoryPanel() {
  const entries = await api('GET', '/api/memory').catch(() => []);
  const forget = (id) => async () => {
    try {
      await api('POST', `/api/memory/${encodeURIComponent(id)}/forget`, {});
      toast(`Forgot ${id}`);
      render();
    } catch (err) {
      toast(err.message);
    }
  };
  return h('section', { class: 'panel' },
    h('h2', {}, `Rejected findings (${entries.length})`),
    h('p', { class: 'small muted' }, 'Findings a person rejected. Similar findings in the same repository are marked; P3/P4 look-alikes are left out of published drafts, P1/P2 are still published with a note. Validation itself never reads this list.'),
    entries.length
      ? table(['Id', 'Repository', 'Finding', 'Reason', 'By', ''], entries.map((e) => [
        h('span', { class: 'mono small' }, e.id), e.scope,
        h('div', {}, h('span', { class: `badge ${e.severity}` }, e.severity), e.kind ? [' ', h('span', { class: 'badge' }, e.kind)] : null, ` ${e.title}`, e.path ? h('div', { class: 'mono small muted' }, e.path) : null),
        e.reason, h('span', { class: 'small muted' }, `${e.source} ${fmtTime(e.at)}`),
        h('button', { type: 'button', class: 'btn', onclick: forget(e.id) }, 'Forget')]))
      : h('p', { class: 'muted small' }, 'Nothing rejected yet.'));
}

async function renderSettings(workspace, signal) {
  const s = await api('GET', '/api/settings', undefined, signal);
  if (isDemoMode() || s.demo_mode) {
    return put($main,
      h('h1', {}, workspace ? 'Repositories & system health' : 'Settings'),
      h('section', { class: 'panel' },
        h('h2', {}, 'Read-only demo mode'),
        h('p', {}, 'Host settings, repository mappings, diagnostics, and credentials are isolated and disabled in ', h('code', {}, 'arw demo'), '.'),
        h('p', { class: 'small muted' }, 'Run ', h('code', {}, 'node src/cli/arw.js setup --check'), ' or ', h('code', {}, 'node src/cli/arw.js ui'), ' outside demo mode to configure your local environment.'),
        h('div', { class: 'row' },
          h('a', { class: 'btn primary', href: '#/' }, 'Back to Review inbox'),
          workspace ? h('a', { class: 'btn', href: '#/settings' }, 'Settings notice') : h('a', { class: 'btn', href: '#/settings/workspace' }, 'Repositories & health notice'))));
  }
  const envList = Array.isArray(s.env) ? s.env : [];
  const modelsList = Array.isArray(s.models) ? s.models : [];
  if (!workspace) {
    const preset = envList.find(e => e.key === 'ARW_PRESET');
    return put($main,
      h('div', { class: 'row' }, h('h1', {}, 'Settings'), h('span', { class: 'spacer' }),
        h('a', { class: 'btn', href: '#/settings/workspace' }, 'Repositories & health →')),
      h('datalist', { id: 'model-list' }, modelsList.map(m => h('option', { value: m }))),
      h('div', { class: 'row pref-intro' },
        h('span', {}, 'Last preset applied: ', h('strong', {}, preset?.value || 'None')),
        h('a', { href: '#/setup' }, 'Open setup'),
        h('span', { class: 'small muted' }, 'Changes to .env apply to new jobs. Environment variables take precedence.')),
      preferences(envList));
  }
  const jira = envList.filter(e => e.group === 'jira');
  const active = s.mcp ? 'MCP server' : jira.find((e) => e.key === 'JIRA_URL')?.value ? 'Jira REST' : 'files only (--from-file / paste)';
  const running = state.jobs.find((j) => j.kind === 'doctor' && ['queued', 'running'].includes(j.status));
  const last = !running && state.jobs.find((j) => j.kind === 'doctor');
  let diag = null;
  if (running) diag = livePanel(running);
  else if (last) {
    const pre = h('pre', { class: 'log live-log' });
    diag = h('div', {}, h('div', { class: 'row' }, h('span', { class: 'label' }, 'Last check'), statusBadge(last.status), h('span', { class: 'small muted' }, fmtTime(last.finished_at))), pre);
    followJob(last.id, { pre });
  }
  const lazy = [lazyPanel(watchPanel), lazyPanel(memoryPanel)];
  put($main,
    h('a', { href: '#/settings' }, '← Settings'),
    h('h1', {}, 'Repositories & system health'),
    h('div', { class: 'workspace-tools' },
      h('section', { class: 'panel' },
        h('div', { class: 'row' }, h('h2', {}, 'Repositories'), h('span', { class: 'spacer' }), h('a', { class: 'btn primary', href: '#/onboard' }, 'Onboard repository')),
        h('p', { class: 'small muted' }, 'Onboarding reads a repository, proves a build and one test on this machine, and drafts its profile and checklist. Nothing is written until you approve.'),
        reposEditor(s.repos)),
      h('section', { class: 'panel' },
        h('h2', {}, 'Diagnostics'),
        h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => startJob(api('POST', '/api/doctor', {}), 'Doctor') }, 'Run doctor'),
          h('span', { class: 'small muted' }, 'git, gh, codex (a real call that must read a file), repositories and the ticket source.')),
        diag),
      h('section', { class: 'panel' },
        h('h2', {}, 'Ticket source'),
        h('p', {}, 'Active: ', h('strong', {}, active), h('span', { class: 'small muted' }, ' — an MCP server wins, then Jira REST, then files.')),
        h('h3', {}, 'MCP server (when Jira/Confluence are not reachable from this machine)'),
        mcpEditor(s.mcp)),
      lazy[0].box,
      lazy[1].box,
      diskPanel()),
    h('p', { class: 'small muted' }, `Files: ${s.files.env} · ${s.files.repos} · ${s.files.mcp}`),
  );
  lazy.forEach(l => l.load());
}

// ---------- onboarding wizard ----------
// `arw project onboard` from the page. The engine's questions arrive as the session's
// pending question and an answer goes back to it; nothing is written, and no
// command runs on this machine, before a person answers. Everything the
// repository, the model or the engine says is shown as text.
const ONBOARD_STAGES = [['recon', 'Read the repository'], ['questions', 'Questions'], ['verify', 'Build and test here'], ['synthesis', 'Draft the policy'], ['gate', 'Review and approve']];
const onboardLive = (s) => s.status === 'running' || s.status === 'waiting_input';
const ONBOARD_STATUS = {
  running: ['working', 'warn'],
  waiting_input: ['waiting for you', 'warn'],
  done: ['finished', 'ok'],
  declined: ['declined: nothing written', 'warn'],
  aborted: ['stopped: nothing written', 'warn'],
  error: ['failed', 'bad'],
};
const ONBOARD_OUTCOME = { WRITTEN: 'written to config', DRY_RUN: 'dry run: nothing written', DECLINED: 'declined: nothing written' };

function onboardStepper(s) {
  const at = s.status === 'done' ? ONBOARD_STAGES.length : onboardLive(s) ? ONBOARD_STAGES.findIndex(([id]) => id === s.stage) : -1;
  return h('ol', { class: 'stepper', 'aria-label': 'progress' }, ONBOARD_STAGES.map(([id, label], i) => h('li', { class: i < at ? 'done' : i === at ? 'current' : '', 'aria-current': i === at ? 'step' : null }, label)));
}

// The pending question, as the right control: the host command gets its four
// buttons, the approval its two, anything else a text box.
function onboardQuestion(s, actions) {
  const p = s.pending;
  if (!p) return null;
  const send = (value) => async (e) => {
    const panel = e.currentTarget.closest('.question');
    const buttons = panel ? [...panel.querySelectorAll('button')] : [];
    buttons.forEach((b) => { b.disabled = true; });
    try {
      await actions.answer(value(), p.seq);
    } finally {
      buttons.forEach((b) => { b.disabled = false; });
    }
  };
  const constant = (v) => () => v;
  const body = [];
  if (p.id === 'run-confirm') {
    body.push(
      h('h3', {}, 'Run this command on this machine?'),
      h('pre', { class: 'log' }, p.text),
      h('p', { class: 'small muted' }, 'It runs in the repository folder with credentials removed from its environment. Edit changes the command first; Skip ends the verification; Quit stops the onboarding.'),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn primary', onclick: send(constant('y')) }, 'Run'),
        h('button', { type: 'button', class: 'btn', onclick: send(constant('e')) }, 'Edit'),
        h('button', { type: 'button', class: 'btn', onclick: send(constant('s')) }, 'Skip verification'),
        h('button', { type: 'button', class: 'btn danger', onclick: send(constant('q')) }, 'Quit')));
  } else if (p.kind === 'confirm' && p.id === 'approve-write') {
    body.push(
      h('h3', {}, 'Approve and write?'),
      h('p', {}, 'Review the draft below. Approving writes the repository entry to config/repos.json and the profile and checklist to config/projects/. Nothing has been written yet.'),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn primary', onclick: send(constant(true)) }, 'Approve and write'),
        h('button', { type: 'button', class: 'btn', onclick: send(constant(false)) }, 'Decline')));
  } else if (p.kind === 'confirm') {
    body.push(
      h('h3', {}, 'Question'),
      h('p', {}, p.text),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: p.default_value ? 'btn primary' : 'btn', onclick: send(constant(true)) }, 'Yes'),
        h('button', { type: 'button', class: p.default_value ? 'btn' : 'btn primary', onclick: send(constant(false)) }, 'No')));
  } else {
    const isCommand = p.id === 'edit-command';
    const input = h('input', { type: 'text', class: 'wide', value: p.default_value, 'aria-label': isCommand ? 'command' : 'answer', placeholder: /path/.test(p.id || '') ? 'D:/src/repo (leave empty for none)' : '' });
    const submit = send(() => input.value);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit({ currentTarget: input }); });
    body.push(
      h('h3', {}, isCommand ? 'Edit the command' : 'Question'),
      h('pre', { class: 'log' }, p.text),
      input,
      h('div', { class: 'row mt8' },
        h('button', { type: 'button', class: 'btn primary', onclick: submit }, isCommand ? 'Use this command' : 'Answer'),
        p.default_value !== '' ? h('button', { type: 'button', class: 'linkbtn small', onclick: () => { input.value = p.default_value; } }, 'restore the suggestion') : null,
        !isCommand ? h('span', { class: 'small muted' }, 'An empty answer is an answer (for example: no such repository).') : null));
  }
  return h('section', { class: 'panel question live', role: 'group', 'aria-label': 'question' }, body);
}

function onboardResult(s) {
  const r = s.result;
  if (!r) return null;
  const v = r.verification;
  return h('section', { class: 'panel' },
    h('div', { class: 'row' }, h('h2', {}, ONBOARD_OUTCOME[r.status] || r.status || 'finished'), v ? statusBadge(v.status === 'VERIFIED' ? 'verified' : v.status) : null, r.name ? h('code', {}, r.name) : null),
    v && v.test_command ? h('p', { class: 'small' }, 'Verified on this machine with ', h('code', {}, v.test_command)) : null,
    v && v.reason ? h('p', { class: 'small muted' }, v.reason) : null,
    (r.upstream || []).length ? h('p', { class: 'small' }, 'Upstream: ', r.upstream.map((u) => h('span', { class: 'chip' }, `${u.name} · ${u.verification ? u.verification.status : '?'}`))) : null,
    r.status === 'WRITTEN' ? h('p', { class: 'small' }, 'Check it with ', h('code', {}, `arw project check ${r.name}`), '. Reviews of this repository now use the profile and checklist below.') : null,
    r.profile_md ? h('details', { open: true }, h('summary', {}, h('strong', {}, 'profile.md')), h('pre', { class: 'log' }, r.profile_md)) : null,
    r.checklist_md ? h('details', { open: true }, h('summary', {}, h('strong', {}, 'checklist.md')), h('pre', { class: 'log' }, r.checklist_md)) : null,
    r.patch ? h('details', {}, h('summary', {}, h('strong', {}, 'repository entry (config/repos.json)')), h('pre', { class: 'log' }, JSON.stringify(r.patch, null, 2))) : null,
    r.runDir ? h('p', { class: 'small muted' }, `Drafts and logs: ${r.runDir}`) : null);
}

// A session as the page shows it. Pure: given the snapshot and the actions.
function onboardSessionView(s, actions) {
  const [label, cls] = ONBOARD_STATUS[s.status] || [s.status, 'warn'];
  const optionName = { dryRun: 'dry run', yesRun: 'run commands without asking', skipVerify: 'skip verification', force: 'overwrite policy' };
  const opts = Object.entries(s.options || {}).filter(([, on]) => on).map(([k]) => optionName[k] || k);
  const lines = (s.logs || []).slice(-300);
  return h('div', {},
    h('div', { class: 'row' },
      h('strong', {}, s.name || s.target), s.name ? h('span', { class: 'small muted mono' }, s.target) : null,
      h('span', { class: `badge ${cls}` }, label), opts.map((o) => h('span', { class: 'chip' }, o)),
      h('span', { class: 'spacer' }),
      onboardLive(s) ? h('button', { type: 'button', class: 'btn danger', onclick: () => actions.cancel() }, 'Cancel') : h('button', { type: 'button', class: 'btn', onclick: () => actions.again() }, 'Onboard another')),
    onboardStepper(s),
    s.error ? h('div', { class: 'notice bad' }, s.error) : null,
    onboardQuestion(s, actions),
    s.preview && !s.result ? h('details', { open: true }, h('summary', {}, h('strong', {}, 'Draft for approval')), h('pre', { class: 'log tall-log' }, s.preview)) : null,
    onboardResult(s),
    h('h2', {}, 'Log'),
    h('pre', { class: 'log live-log onboard-log', 'aria-label': 'log' }, lines.length ? lines.map((l) => h('span', { class: 'log-line' }, l.text)) : h('span', { class: 'log-line log-dim' }, 'Nothing yet.')));
}

async function renderOnboard(id, signal) {
  if (!id) return renderOnboardStart(signal);
  const url = `/api/onboard/${encodeURIComponent(id)}`;
  let s = await api('GET', url, undefined, signal);
  const box = h('div', {});
  put($main, h('h1', {}, 'Onboard repository'), box);
  let last = '';
  let reloaded = false;
  const signature = (x) => JSON.stringify([x.status, x.stage, x.pending && x.pending.seq, x.logs.length, x.logs.length ? x.logs[x.logs.length - 1].text : '', Boolean(x.result), Boolean(x.preview), x.error]);
  const draw = (force) => {
    const key = signature(s);
    if (!force && key === last) return;
    last = key;
    put(box, onboardSessionView(s, actions));
    const log = box.querySelector('.onboard-log');
    if (log) log.scrollTop = log.scrollHeight;
  };
  const refresh = async () => {
    s = await api('GET', url, undefined, signal);
    draw(false);
    // a repository was added: the header chips and the repository list follow
    if (s.result && s.result.status === 'WRITTEN' && !reloaded) {
      reloaded = true;
      loadConfig().catch(() => {});
    }
    if (!onboardLive(s)) state.viewTimer?.();
  };
  const actions = {
    answer: async (value, seq) => {
      try {
        s = await api('POST', `${url}/answer`, { seq, value });
        draw(true);
      } catch (err) {
        toast(err.message);
        await refresh().catch(() => {});
      }
    },
    cancel: async () => {
      if (!confirm('Stop this onboarding? Nothing will be written.')) return;
      try {
        s = await api('POST', `${url}/cancel`, {});
        draw(true);
        state.viewTimer?.();
      } catch (err) {
        toast(err.message);
      }
    },
    again: () => { location.hash = '#/onboard'; },
  };
  draw(true);
  if (onboardLive(s)) state.viewTimer = pollVisible(() => refresh().catch(() => {}), 800);
  else if (s.result && s.result.status === 'WRITTEN') loadConfig().catch(() => {});
}

async function renderOnboardStart(signal) {
  const sessions = await api('GET', '/api/onboard/sessions', undefined, signal).catch(() => []);
  if (signal?.aborted) return;
  const msg = h('div', {});
  const target = h('input', { type: 'text', class: 'wide', placeholder: 'D:/src/payment-api (a git checkout), or a configured owner/name', 'aria-label': 'Repository folder or name' });
  const configured = (state.config && state.config.repos) || [];
  const pick = h('select', { 'aria-label': 'configured repository' }, [h('option', { value: '' }, configured.length ? 'Or pick a configured repository…' : 'No configured repository yet'), ...configured.map((r) => h('option', { value: r }, r))]);
  pick.addEventListener('change', () => { if (pick.value) target.value = pick.value; });
  const name = h('input', { type: 'text', class: 'minw', pattern: '[A-Za-z0-9._\\-]+/[A-Za-z0-9._\\-]+', placeholder: 'owner/name (optional)', 'aria-label': 'owner/name' });
  const dryRun = h('input', { type: 'checkbox', 'aria-label': 'Dry run' });
  const skipVerify = h('input', { type: 'checkbox', 'aria-label': 'Skip host build/test verification' });
  const force = h('input', { type: 'checkbox', 'aria-label': 'Overwrite an existing project policy' });
  const start = async () => {
    if (launch.disabled) return;
    launch.disabled = true;
    launch.textContent = 'Starting…';
    put(msg);
    try {
      const body = { target: target.value.trim(), dryRun: dryRun.checked, skipVerify: skipVerify.checked, force: force.checked };
      if (name.value.trim()) body.name = name.value.trim();
      const res = await api('POST', '/api/onboard/start', body);
      if (signal?.aborted) return toast('Onboarding started. Open Onboard repository to resume.');
      location.hash = `#/onboard/${encodeURIComponent(res.id)}`;
    } catch (err) {
      put(msg, h('div', { class: 'notice bad', role: 'alert' }, err.message));
      launch.disabled = false;
      launch.textContent = 'Start onboarding';
    }
  };
  const launch = h('button', { type: 'button', class: 'btn primary', onclick: start }, 'Start onboarding');
  target.addEventListener('keydown', (e) => { if (e.key === 'Enter') start(); });
  put($main,
    h('h1', {}, 'Onboard repository'),
    h('p',{class:'small muted'},'Inspect → Answer questions → Verify commands → Review draft → Approve changes. This workflow uses model calls.'),
    h('p', { class: 'muted' }, 'Reads a repository, asks only what the code cannot say, proves a build and one test on this machine, and drafts its profile and checklist. You decide each command that runs and approve before anything is written.'),
    h('section', { class: 'panel onboard-start' },
      h('h2', {}, 'Repository'),
      h('div', { class: 'row' }, target),
      h('div', { class: 'row mt8' }, pick, name),
      h('div', { class: 'row mt12' }, h('label', { class: 'small' }, dryRun, ' Dry run (preview only, do not write config)')),
      h('div', { class: 'row' }, h('label', { class: 'small' }, skipVerify, ' Skip host build/test verification')),
      h('div', { class: 'row' }, h('label', { class: 'small' }, force, ' Overwrite an existing project policy (--force)')),
      h('div', { class: 'row mt12' }, launch, h('span', { class: 'small muted' }, 'The same steps as arw project onboard.')),
      msg),
    ...section('Recent', sessions.length
      ? table(['Repository', 'Status', 'Stage', 'Started', ''], sessions.map((x) => [x.name || x.target, h('span', { class: `badge ${(ONBOARD_STATUS[x.status] || [0, 'warn'])[1]}` }, (ONBOARD_STATUS[x.status] || [x.status])[0]), x.stage, h('span', { class: 'small muted' }, fmtTime(x.created_at)), h('a', { href: `#/onboard/${encodeURIComponent(x.id)}` }, 'open')]))
      : h('p', { class: 'muted small' }, 'No onboarding in this dashboard session yet.')));
}

// ---------- setup wizard ----------
// The same core as `arw setup`: this machine, a preset, a repository, a first review.
async function renderSetup(signal) {
  const [s, cfg] = await Promise.all([api('GET', '/api/setup', undefined, signal), api('GET', '/api/settings', undefined, signal)]);
  if (isDemoMode() || s.demo_mode) {
    return put($main,
      h('h1', {}, 'Set up arw'),
      h('section', { class: 'panel' },
        h('h2', {}, 'Read-only demo mode'),
        h('p', {}, 'Setup actions (initializing ', h('code', {}, '.env'), ', applying presets, and mapping repositories) are disabled in ', h('code', {}, 'arw demo'), '.'),
        h('p', { class: 'small muted' }, 'Run ', h('code', {}, 'node src/cli/arw.js setup --check'), ' in your terminal to inspect offline and model readiness on your machine.'),
        h('div', { class: 'row' }, h('a', { class: 'btn primary', href: '#/' }, 'Back to Review inbox'))));
  }
  const env = s.environment;
  const status = (i) => (i.ok ? h('span', { class: 'badge ok' }, 'ok') : h('span', { class: `badge ${i.required ? 'bad' : ''}` }, i.required ? 'missing' : 'optional'));
  const have = new Map(env.items.map((i) => [i.id, i.ok]));
  const apply = (p, force = false) => async () => {
    try {
      if (!s.state.env) await api('POST', '/api/setup/init', {});
      const r = await api('POST', '/api/setup/preset', { id: p.id, force });
      toast(`Preset ${p.name} applied: ${r.updated.join(', ')}`);
      await loadConfig();
      render();
    } catch (err) {
      toast(err.message);
    }
  };
  const presetCard = (p) => {
    const missing = p.needs.filter((n) => !have.get(n));
    const current = s.state.preset === p.id;
    return h('div', { class: `panel preset${current ? ' current' : ''}` },
      h('div', { class: 'row' }, h('strong', {}, p.name), current ? h('span', { class: 'badge ok' }, 'current') : null),
      h('p', { class: 'small' }, p.summary),
      p.leavesOut.length ? h('ul', { class: 'small muted' }, p.leavesOut.map((x) => h('li', {}, x))) : null,
      p.needs.length ? h('p', { class: 'small' }, 'Needs: ', p.needs.map((n) => h('span', { class: `badge ${have.get(n) ? 'ok' : 'bad'}` }, n))) : null,
      missing.length
        ? h('div', { class: 'row' }, h('button', { class: 'btn', disabled: true }, `${missing.join(' and ')} not ready (see step 1)`),
          h('button', { class: 'linkbtn small', onclick: () => confirm(`${p.name} needs ${missing.join(' and ')}. Apply anyway? Reviews will report those steps as blocked.`) && apply(p, true)() }, 'apply anyway'))
        : h('button', { class: `btn${current ? '' : ' primary'}`, onclick: apply(p) }, current ? 'Apply again' : 'Use this preset'));
  };
  put($main,
    h('h1', {}, 'Set up arw'),
    h('p', { class: 'muted' }, 'Three steps, the same as ', h('code', {}, 'arw setup'), ' on the command line. Everything else can stay at its default; Find all options in Settings.'),
    h('section', { class: 'panel' },
      h('h2', {}, '1. This machine'),
      table(['', 'Tool', 'Found', 'How to fix'], env.items.map((i) => [status(i), i.label, h('span', { class: 'small' }, i.detail), i.fix ? h('span', { class: 'small' }, i.fix) : ''])),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => render() }, 'Check again'),
        env.ready ? h('span', { class: 'small' }, 'Everything required is here.') : h('span', { class: 'small err' }, 'Install what is missing (or run scripts/setup), then check again.'))),
    h('section', { class: 'panel' },
      h('h2', {}, '2. How to review'),
      h('p', { class: 'small muted' }, 'A preset sets effort, review depth and a budget. You can change any of them later in Settings.'),
      h('div', { class: 'preset-grid' }, s.presets.map(presetCard))),
    h('section', { class: 'panel' },
      h('h2', {}, '3. A repository'),
      h('p', { class: 'small muted' }, 'Map owner/name to a local clone, or run guided onboarding to build a project profile and checklist.'),
      h('div', { class: 'row' }, h('a', { class: 'btn primary', href: '#/onboard' }, 'Onboard a repository'), h('span', { class: 'small muted' }, 'guided: reads it, builds and tests it here, drafts its profile and checklist, adds it after you approve')),
      reposEditor(cfg.repos)),
    h('section', { class: 'panel' },
      h('h2', {}, 'Then'),
      h('div', { class: 'row' }, h('a', { class: 'btn primary', href: '#/new-review' }, 'Review a PR or local changes'), h('a', { class: 'btn', href: '#/new-ticket' }, 'Analyse a ticket'), h('a', { class: 'btn', href: '#/settings' }, 'Settings'))),
  );
}

'use strict';
// A bookmark always names a particular review context.
function workspaceLink(d,id,extra={}){
  return '#/workspace/'+encodeURIComponent(d.id)+'?'+new URLSearchParams({context:d.validation.context_id,finding:id,...extra});
}
function behaviorDiagnostics(b,f,repo){
  const d=b?.diagnostics;
  if(!d)return null;
  const overlap=r=>f?.evidence?.some(e=>e.kind==='code'&&(!e.repo||e.repo===repo)&&e.path===r.path&&
    (e.revision||'reviewed')===(r.revision||'reviewed')&&e.start_line<=r.line&&r.line<=e.end_line);
  const ids=new Set((b.changes||[]).filter(c=>overlap(c)||
    ['base','head'].some(key=>c[key]&&overlap({path:c[key].file,line:c[key].line,revision:key==='base'?'base':'reviewed'}))).map(c=>c.id));
  for(const r of d.readers)if(overlap(r))ids.add(r.change_id);
  const row=r=>{
    const value=x=>x===undefined?'?':JSON.stringify(x);
    const title=[r.rank,r.binding,r.direction,r.status,r.reason,
      'before' in r||'after' in r?value(r.before)+' → '+value(r.after):null,
      r.path?r.path+':'+r.line:null].filter(Boolean).join(' · ');
    return h('details',{},h('summary',{},title),h('pre',{},JSON.stringify(r,null,2)));
  };
  return h('details',{},h('summary',{},'Static diagnostics (not executed)'),
    ['readers','comparisons','negative_paths','gaps'].map(k=>{
      const rows=d[k].filter(r=>!f||ids.has(r.change_id)||overlap(r));
      return h('details',{},h('summary',{},k,' ',d.modes[k]||'', ' (',rows.length,' shown of ',d.totals[k],')'),
        rows.map(row));
    }));
}
function behaviorPanel(d,f){
  const b=d.behavior,c=b?.coverage;
  if(!c)return h('p',{class:'muted'},'Observable analysis unavailable for this revision.');
  const rows=b.assessments.filter(a=>!f||f.evidence.some(e=>{
    const p=e.revision==='base'?a.base:a.head;
    return e.kind==='code'&&(!e.repo||e.repo===d.identity.repo)&&p&&p.file===e.path&&p.line>=e.start_line&&p.line<=e.end_line;
  }));
  const search=h('input',{type:'search','aria-label':'Filter behavior',placeholder:'Field, method, status or file'});
  const reverse=h('input',{type:'checkbox'}),hide=h('input',{type:'checkbox'});
  const list=h('div'),detail=h('div');
  let ticket=0,active;
  async function open(a,offset=0){
    active=a;
    const current=++ticket;
    put(detail,'Loading trace…');
    const q=new URLSearchParams({context:d.validation.context_id,change:a.change_id,offset});
    try{
      const r=await api('GET','/api/prs/'+encodeURIComponent(d.id)+'/behavior?'+q);
      if(ticket!==current)return;
      const state=r.states[0],v=r.assessments[0];
      const obs=new Map(r.observables.map(o=>[o.id,o]));
      const max=Math.max(r.paths_total,r.readers_total,r.gaps_total,r.counter_evidence_total);
      const json=(label,value)=>h('details',{},h('summary',{},label),h('pre',{},JSON.stringify(value,null,2)));
      const value=(side,key)=>JSON.stringify(state?.[key]??state?.[side]?.last_explicit_write?.value??'unknown');
      put(detail,h('h3',{},a.field),h('p',{},a.status,' · ',a.reason,' · ',a.scope),
        h('p',{},state?.status,' · base ',value('base','before'),' → head ',value('head','after')),
        v.entry && v.inputs?h('p',{},v.entry,' · inputs ',JSON.stringify(v.inputs),' · ',v.attribution):null,
        json('State and assumptions',state),json('Static assessment',v),
        a.observations.map(o=>h('p',{class:'notice'},o.status,' · ',o.issuer,' · ',o.scenario_id,' · ',o.attribution)),
        h('h4',{},r.paths_total,' static paths · ',r.readers_total,' readers · ',r.gaps_total,' gaps'),
        r.paths.filter(p=>!hide.checked||obs.get(p.observable_id)?.binding==='RESOLVED').map(p=>{
          const o=obs.get(p.observable_id),steps=reverse.checked?[...p.steps].reverse():p.steps;
          return h('details',{},h('summary',{},o?.revision,' · ',o?.kind,' · ',o?.binding,' · ',o?.path,':',o?.line),
            h('ol',{},steps.map(x=>h('li',{},x.kind,' · ',x.method,' · ',x.path,':',x.line,x.binding?' · '+x.binding:''))),
            json('Step details',steps));
        }),
        json('Readers',r.readers),json('Counter-evidence',r.counter_evidence),json('Gaps',r.gaps),
        offset?h('button',{class:'btn',onclick:()=>open(a,offset-50)},'Previous trace page'):null,
        offset+50<max?h('button',{class:'btn',onclick:()=>open(a,offset+50)},'Next trace page'):null);
    }catch(e){if(ticket===current)put(detail,e.message);}
  }
  function draw(start=0){
    const filtered=rows.filter(a=>[a.field,a.method,a.status,a.head?.file,a.base?.file,...a.observations.map(o=>o.status)]
      .join(' ').toLowerCase().includes(search.value.toLowerCase())&&(!hide.checked||a.status!=='POTENTIAL_IMPACT'));
    ticket++;active=null;put(detail);
    put(list,h('p',{class:'small muted'},filtered.length,' matches · ',f?'by source overlap':'in frozen PR'),
      filtered.slice(start,start+20).map(a=>h('button',{class:'explore-node',onclick:()=>open(a)},
        h('strong',{},a.field),h('span',{},a.status,' · ',a.scope,' · ',a.reason,' ',a.observations.map(o=>o.status).join(', ')))),
      start?h('button',{class:'btn',onclick:()=>draw(start-20)},'Previous'):null,
      start+20<filtered.length?h('button',{class:'btn',onclick:()=>draw(start+20)},'Next'):null);
  }
  search.oninput=hide.onchange=()=>draw();
  reverse.onchange=()=>{if(active)open(active);};
  draw();
  return h('section',{},h('h3',{},'Observable behavior'),behaviorDiagnostics(b,f,d.identity?.repo),
    h('p',{},c.state_changes,' changes · ',c.with_readers,' with readers · ',c.test_only,' test-only · ',b.totals[3],' gaps'),
    h('p',{class:'small muted'},'Indexed Java only. Static paths do not establish execution. Imported outcomes apply only to the signed scenario.'),
    b.imports.filter(x=>x.status==='UNVERIFIED_IMPORT').map(x=>h('p',{class:'notice'},x.status,' · ',x.reason)),
    h('div',{class:'row'},search,h('label',{},reverse,' Reverse steps'),h('label',{},hide,' Hide candidates')),list,detail);
}

function revealReadingPosition(preview) {
  const line = preview.querySelector('.ws-highlight');
  const target = line || preview;
  target.setAttribute('tabindex', '-1');
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: line ? 'center' : 'start', inline: 'nearest' });
}

async function renderWorkspace(arg, signal){
  const route=location.hash,[raw,q]=arg.split('?'),id=decodeURIComponent(raw),params=new URLSearchParams(q);
  const url='/api/prs/'+encodeURIComponent(id),d=await api('GET',url+'?view=workspace',undefined,signal);
  if(signal.aborted||location.hash!==route)return;
  const back=h('a',{href:'#/pr/'+raw},'← Review');
  const context=params.get('context'),meta=d.findings?.find(x=>x.id===params.get('finding'));
  const reading = ReviewNotes.open(d);
  const resume = params.has('resume');
  // The resume flag is one-shot. A later reload can still have the original
  // source index in its URL after revalidation within the same context.
  const expired = resume && (!params.has('source') || context !== d.validation?.context_id ||
    !reading.matches(meta, Number(params.get('source'))));
  if (reading.stale || expired) {
    state.expiredReading = id;
    location.replace('#/pr/' + raw);
    return;
  }
  params.delete('resume');
  if(!context||context!==d.validation?.context_id||!meta?.detail)return put($main,back,h('p',{class:'notice'},'Finding unavailable in this revision.'));
  const f=meta.detail,links=f.evidence_links;
  const nav=h('nav',{'aria-label':'Findings'}),source=h('section',{class:'panel'}),inspector=h('section',{class:'panel'});
  const markers = new Map(d.findings.map(x => [x.id, reading.badge(x)]));
  const search=h('input',{class:'review-search',type:'search','aria-label':'Filter findings',placeholder:'File, symbol, ID, title',value:params.get('q')||''});
  const dimensions={severity:x=>x.severity,confidence:x=>x.detail?.confidence,authority:x=>x.detail?.authority?.kind,
    verification:x=>x.detail?.evidence_links?.graph_status||'Legacy',assessment:x=>d.judgements?.entries?.filter(e=>e.finding_id===x.id&&!e.stale).at(-1)?.label||'Pending'};
  const controls=Object.entries(dimensions).map(([key,get])=>{
    const select=h('select',{'aria-label':key},h('option',{value:''},'All '+key),
      [...new Set(d.findings.map(get).filter(Boolean))].map(v=>h('option',{value:v},v)));
    select.value=params.get(key)||'';select.onchange=filter;return {key,get,select};
  });
  const group = ['open','all','withdrawn','duplicates','warnings'].includes(params.get('group')) ? params.get('group') : 'open';
  params.set('group',inFindingGroup(meta,group) ? group : 'all');
  const scope = findingScope(d.findings, params.get('group'), key => {
    params.set('group',key);
    filter();
  });
  const save=()=>history.replaceState(null,'',route.split('?')[0]+'?'+params);
  function filter(){
    for (const { key, select } of [{ key: 'q', select: search }, ...controls]) {
      if (select.value) params.set(key, select.value);
      else params.delete(key);
    }
    save();
    const rows=d.findings.filter(x=>inFindingGroup(x,params.get('group'))&&[x.title,x.id,...(x.detail?.evidence||[]).map(e=>e.path+' '+e.quote)].join(' ').toLowerCase().includes(search.value.toLowerCase())&&controls.every(c=>!c.select.value||c.get(x)===c.select.value));
    put(nav,h('p',{class:'small muted',role:'status'},rows.length+' of '+d.findings.length+' findings'),
      rows.includes(meta) ? null : h('p',{class:'notice'},'Current finding is outside this filter. Choose a result to switch.'),
      rows.map(x=>{
      if (!x.detail) return h('p',{class:'small'},x.title,' · Details unavailable');
      const next=new URLSearchParams(params);next.set('finding',x.id);next.delete('source');next.delete('layout');
      return h('a',{class:'ws-row',href:route.split('?')[0]+'?'+next,'aria-current':x===meta?'page':null},
        h('b',{},x.severity+' · '+(x.state || 'unknown').replaceAll('_',' ')),h('div',{},x.title),h('small',{},x.duplicate_of?'Duplicate of '+x.duplicate_of:x.id),markers.get(x.id));
    }));
  }
  search.addEventListener('input', filter);
  const refs = f.evidence || [];
  const preview = h('div', { class: 'ws-source' });
  const layout = h('select', { 'aria-label': 'Source layout', onchange: () => {
    params.set('layout', layout.value);
    load(Number(params.get('source')));
  } }, h('option', { value: 'cited' }, 'Cited revision'),
  h('option', { value: 'stack' }, 'Compare revisions'), h('option', { value: 'split' }, 'Side by side'));
  layout.value = ['stack', 'split'].includes(params.get('layout')) ? params.get('layout') : 'cited';
  const selector = h('select', { 'aria-label': 'Evidence source', onchange: () => load(Number(selector.value)) });
  let codeFirst = params.get('reading') === 'code';
  function sourceChoices() {
    put(selector, refs.map((ev, i) => {
      const role = !codeFirst && FindingReader.roleAt(f, i);
      return h('option', { value: i }, (i + 1) + '/' + refs.length + ' · ', FindingReader.locationOf(ev, true), role ? ' · ' + role : '');
    }));
    selector.value = params.get('source') || '0';
  }
  let epoch = 0;
  async function load(i) {
    const token = ++epoch;
    const ev = refs[i];
    if (!refs.length) reading.remember(meta, -1, codeFirst);
    if (!ev) {
      put(preview, h('p', { class: 'notice' }, 'No source for this selection.'));
      if (resume && token === 1) revealReadingPosition(preview);
      return;
    }
    params.set('source', i);
    reading.remember(meta, i, codeFirst);
    selector.value = String(i);
    save();
    layout.hidden = ev.kind !== 'code' || Boolean(ev.repo);
    const where = h('p', { class: 'mono' }, FindingReader.locationOf(ev));
    if (ev.kind !== 'code') {
      put(preview, where, h('pre', { class: 'code ws-input' }, ev.quote));
      if (resume && token === 1) revealReadingPosition(preview);
      return;
    }
    const cited = ev.revision || 'reviewed';
    const compare = !ev.repo && layout.value !== 'cited';
    put(preview, where, h('p', { role: 'status' }, 'Reading pinned source…'));
    async function column(revision) {
      try {
        const s = await api('GET', FindingReader.sourceUrl(d, ev, revision), undefined, signal);
        const match = revision === cited ? FindingReader.compareQuote(ev, s) : null;
        return h('div', {}, h('strong', {}, revision + ' · ' + s.sha.slice(0, 10), s.diff ? ' · Saved diff · cited lines only' : ''),
          match?.message,
          s.lines.length ? h('pre', { class: 'code', tabindex: 0, role: 'region',
            'aria-label': revision + ' source · ' + FindingReader.locationOf(ev) }, s.lines.map((line, j) => {
            const n = s.from + j, mark = revision === cited && n >= ev.start_line && n <= ev.end_line;
            return h('span', { class: 'src-line' + (mark ? ' ws-highlight' : '') }, n + '  ', match ? match.line(n, line) : line, '\n');
          })) : h('p', { class: 'notice' }, 'No lines at this position.'));
      } catch (err) {
        return h('div', { class: 'notice' }, revision, ' · ', err.message,
          revision === cited ? [h('p', {}, 'Saved quote'), h('pre', { class: 'code' }, ev.quote)] : null);
      }
    }
    const cols = await Promise.all((compare ? ['base', 'reviewed'] : [cited]).map(column));
    if (signal.aborted || token !== epoch || !preview.isConnected) return;
    put(preview, where, FindingReader.savedQuote(ev),
      compare ? h('p', { class: 'small muted' }, 'Same line numbers in each revision. Highlight marks the cited lines.') : null,
      h('div', { class: layout.value === 'split' && compare ? 'ws-split' : '' }, cols));
    if (resume && token === 1) revealReadingPosition(preview);
  }

  const trace = h('div');
  const findings = h('aside', { class: 'panel' },
    h('details', { class: 'fold', open: window.matchMedia('(min-width: 761px)').matches },
      h('summary', {}, 'Browse findings'), scope, search,
      h('details', { class: 'fold small', open: controls.some(c => c.select.value) },
        h('summary', {}, 'More filters'), controls.map(c => c.select)), nav));
  const analysis = h('div', {}, h('h2', {}, f.title), FindingReader.scenario(f), FindingReader.regressionDraft(d, meta));
  const suggestions = h('details', { class: 'fold mt12' }, h('summary', {}, 'Behavior & suggested change'),
    h('h3', {}, 'Current behavior'), h('p', {}, f.asis), h('h3', {}, 'Expected behavior'), h('p', {}, f.tobe),
    h('h3', {}, f.fix?.kind === 'code_change' ? 'Suggested change' : 'Decision needed'), h('p', {}, f.fix?.reason),
    diffView(f.fix?.asis || f.asis, f.fix?.tobe || f.tobe));
  const toggle = h('button', { class: 'btn', onclick: () => {
    codeFirst = !codeFirst;
    if (codeFirst) params.set('reading', 'code');
    else params.delete('reading');
    reading.remember(meta, Number(params.get('source')), codeFirst);
    drawMode();
    filter();
  } });
  const expand = h('button', { class: 'btn', onclick: () => {
    const expanded = workspace.classList.toggle('reading');
    put(expand, expanded ? 'Show panels' : 'Expand code');
  } }, 'Expand code');
  const personal = reading.tools(meta);
  const workspace = h('div', { class: 'workspace' }, findings, source, inspector);
  const prompt = h('p', { class: 'small muted' }, 'What happens on this path? Read the cited lines before revealing the analysis.');
  function drawMode() {
    workspace.classList.toggle('code-first', codeFirst);
    workspace.classList.toggle('reading', false);
    findings.hidden = inspector.hidden = analysis.hidden = suggestions.hidden = expand.hidden = codeFirst;
    if (personal) personal.hidden = codeFirst;
    prompt.hidden = !codeFirst;
    put(toggle, codeFirst ? 'Show analysis' : 'Read code first');
    put(expand, 'Expand code');
    sourceChoices();
  }
  put(source, h('div', { class: 'row' }, h('span', { class: 'badge' }, meta.severity + ' · ' + (meta.state || 'unknown').replaceAll('_', ' ')), toggle, expand),
    prompt, analysis, h('div', { class: 'row mt8 ws-select' }, selector, layout), preview, reading.observation(meta), personal, suggestions);
  put(inspector, h('h2', {}, 'Evidence'), FindingReader.checks(d, meta),
    h('details', { class: 'fold mt8' }, h('summary', {}, 'Authority · ', f.authority?.kind || 'Unavailable'),
      h('p', {}, f.authority?.id), f.authority?.source ? h('ul', {}, evidenceItem(d, f.authority.source)) : null),
    trace, h('details', { class: 'fold mt8' }, h('summary', {}, 'Behavior analysis'), behaviorPanel(d, f)), judgementPanel(d, meta));
  const v = d.validation;
  put($main, back, h('div', { class: 'row' }, h('h1', {}, 'Finding workspace'),
    statusBadge(v.status, !v.complete || Boolean(v.drift?.length)),
    !v.complete ? h('span', { class: 'badge warn' }, 'Incomplete review') : null,
    verificationBadge(d.verification || v),
    links?.limitations?.length ? h('span', { class: 'badge warn' }, 'Limited evidence') : null),
    h('details', { class: 'fold small my10' }, h('summary', {}, d.identity.repo + '#' + d.identity.pr,
      ' · ', String(d.identity.head_sha || '').slice(0, 10), ' · ', FindingReader.methodOf(f)),
      h('div', { class: 'mono' }, 'Head ', d.identity.head_sha, ' · Context ', context)),
    v.drift?.length ? h('div', { class: 'notice bad' }, 'Reviewed inputs changed. Refresh before deciding.') : null,
    d.legacyUnbound ? h('div', { class: 'notice' }, 'Historical report · read only') : null,
    workspace);
  drawMode();
  filter();
  load(Number(params.get('source')));
  if(!d.validation.evidence_digest)return;
  try{
    const r=await api('GET',url+'/findings/'+encodeURIComponent(meta.id)+'/trace?context='+encodeURIComponent(context));
    if(!trace.isConnected||r.legacy)return;
    const refs=r.nodes.filter(n=>!['FINDING','SOURCE_LOCATION'].includes(n.kind));
    const methods=d.flow_graph?.graph_v4?.nodes||[];
    const matched=methods.filter(n=>(f.evidence||[]).some(e=>!e.repo&&e.revision!=='base'&&e.path===n.path&&n.line<=e.end_line&&(n.end||n.line)>=e.start_line));
    put(trace,h('h3',{},'Linked evidence'),refs.map(n=>h('details',{},h('summary',{},links?.counter_evidence?.includes(n.id)?'Counter · ':'',n.kind,' · ',n.category||n.symbol||n.reason||n.id,n.field?' · '+(n.object_key||'Unknown receiver')+' · '+n.field:''),h('pre',{},JSON.stringify(n,null,2)))),
      r.nodes_total>r.nodes.length?h('p',{class:'notice'},'Partial view · '+r.nodes_total+' references. See CLI trace.'):null,
      r.paths?.map(p=>h('p',{},p.node.relation,' · ',(p.node.steps||[]).join(' → '))),
      matched.map(n=>h('button',{class:'btn',onclick:()=>{location.hash='#/explore/'+raw+'?'+new URLSearchParams({context,revision:d.identity.head_sha,symbol:n.id,returnTo:location.hash});}},'Explore impact · '+n.symbol)));
  }catch(e){if(trace.isConnected)put(trace,h('p',{class:'notice'},e.message));}
}

function graphDiagram(r,jump){
  if(!r.edges.length)return null;
  const svg=(tag,attrs,txt)=>{
    const el=document.createElementNS('http://www.w3.org/2000/svg',tag);
    for(const [k,v] of Object.entries(attrs))el.setAttribute(k,v);
    if(txt)el.textContent=txt;
    return el;
  };
  const names=new Map(r.nodes.map(n=>[n.id,(n.changed?'Δ ':'')+n.symbol]));
  const rows=r.paths?.length?r.paths[0].map(id=>r.edges.find(e=>e.id===id)):r.edges.slice(0,12);
  const root=svg('svg',{viewBox:'0 0 640 '+rows.length*56,role:'img','aria-label':'Call edges. Dashed lines indicate candidates.'});
  rows.forEach((e,i)=>{
    const y=i*56+27,uncertain=e.resolution!=='RESOLVED';
    for(const [x,n] of [[2,e.from],[403,e.to]]){
      root.append(svg('rect',{x,y:y-19,width:234,height:39,rx:6,fill:'var(--panel-2)'}),svg('text',{x:x+7,y:y+4,fill:'currentColor','font-size':12},names.get(n)?.slice(0,32)));
    }
    root.append(svg('line',{x1:236,x2:397,y1:y,y2:y,stroke:'currentColor','stroke-dasharray':uncertain?'4 4':'none'}),
      svg('text',{x:257,y:y-6,fill:'currentColor','font-size':11},e.resolution),svg('text',{x:386,y:y+5,fill:'currentColor'},'→'));
  });
  return h('div',{class:'ws-graph'},root,rows.length<r.edges.length?h('small',{},'Diagram shows '+rows.length+' of '+r.edges.length+' edges. Full list below.'):null);
}
function renderExplorer(prId,link=new URLSearchParams()) {
  const box=h('section',{class:'explorer'}),status=h('p',{role:'status',class:'small muted'});
  const list=h('div'),panel=h('section',{class:'panel'});
  const field=(label,value='')=>h('input',{'aria-label':label,placeholder:label,value});
  const select=(label,items)=>h('select',{'aria-label':label},items.map(([value,text])=>h('option',{value},text)));
  const button=(text,fn,cls='btn')=>h('button',{type:'button',class:cls,onclick:fn},text);
  const repo=select('Repository',state.config.repos.map(r=>[r,r]));
  const scope=select('Scope',[['','Repository at SHA'],...state.runs.prs.map(p=>[p.id,'PR · '+p.id])]);
  const sha=field('Full commit SHA'),base=field('Indexed base SHA'),term=field('Search method or file');
  const direction=select('Direction',[['both','Both directions'],['upstream','Callers'],['downstream','Callees']]);
  const resolution=select('Resolution',[['','All bindings'],['RESOLVED','Resolved only'],['CANDIDATE','Candidates only']]);
  const depth=field('Depth','5');
  depth.type='number';depth.min=1;depth.max=8;
  let epoch=0,chosen=null,origin=null,mode='flow';
  function params() { return scope.value?{pr:scope.value}:{repo:repo.value,sha:sha.value.trim()}; }
  async function fetchGraph(action,extra,renderResult) {
    const token=++epoch;
    if(action!=='source') put(status,'Loading…');
    try {
      const r=await api('GET','/api/explore/'+action+'?'+new URLSearchParams({...params(),...extra}));
      if(epoch!==token||!box.isConnected) return;
      if(link.has('revision')&&scope.value===prId&&r.revision!==link.get('revision'))throw Error('Revision changed. Reopen the finding.');
      if(action==='source') return renderResult(r);
      const gaps=[...(Array.isArray(r.coverage)?r.coverage.flatMap(c=>c.gaps):r.coverage?.gaps||[]),...(r.cuts||[])];
      const current=state.runs.prs.find(p=>p.id===scope.value);
      put(status,r.scope||'Compare',' · ',r.revision||r.head,' · ',gaps.length?'Partial · '+[...new Set(gaps.map(g=>g.reason))].join(' · '):r.coverage?.status||'',
        current&&state.config.repos.includes(current.repo)?button('Search entire commit',()=>{
          scope.value='';repo.value=current.repo;sha.value=r.revision;switchScope();
          put(status,'Index this commit or search an existing index.');
        }):null,
        gaps.length?h('details',{},h('summary',{},'Coverage details'),h('pre',{},JSON.stringify(gaps,null,2))):null);
      renderResult(r);
    } catch(e) {
      if(epoch!==token) return;
      if(action!=='source') put(panel,'Query unavailable for this scope.');
      put(status,e.message);
    }
  }
  const clear=()=>{epoch++;chosen=origin=null;put(list);put(panel,'Select a method to trace callers and callees.');put(status);};
  const goal=select('Question', [['both','Trace calls in both directions'],['upstream','Who calls this method?'],['downstream','What does it call?'],['impact','What could break if it changes?']]);
  goal.onchange=()=>{
    direction.value=goal.value==='impact'?'both':goal.value;
    if(chosen) show(chosen,goal.value==='impact'?'impact':'flow');
  };
  const row=n=>button([h('strong',{},n.symbol),h('span',{class:'small muted'},n.kind,' · ',n.path,':',n.line)],()=>show(n,goal.value==='impact'?'impact':'flow'),'explore-node');
  function search(offset=0) {
    chosen=null;
    put(list);
    put(panel,origin?'Select a destination for '+origin.symbol:'Select a method to trace callers and callees.');
    fetchGraph('symbol',{query:term.value,offset},r=>put(list,h('h3',{},r.total ? r.total+' matches' : 'No matches. Try a shorter name or a different revision.'),r.nodes.map(row),
      offset?button('Previous',()=>search(offset-50)):null,offset+50<r.total?button('Next',()=>search(offset+50)):null));
  }
  function show(n,action='flow') {
    chosen=n;
    mode=action;
    if(link.has('context')&&scope.value===prId){
      for(const [k,v] of Object.entries({symbol:n.id,direction:direction.value,resolution:resolution.value,depth:depth.value,action,from:origin?.id||''}))link.set(k,v);
      history.replaceState(null,'',location.hash.split('?')[0]+'?'+link);
    }
    put(panel,'Loading…');
    fetchGraph(action,{symbol:n.id,direction:direction.value,resolution:resolution.value,depth:depth.value,
      ...(action==='path'?{from:origin.id,to:n.id}:{})},r=>{
      const byId=new Map(r.nodes.map(x=>[x.id,x]));
      const jump=id=>button(byId.get(id)?.symbol||id,()=>show(byId.get(id)),'linkbtn');
      const extra=h('div',{class:'mt12'});
      put(panel,h('h2',{},action==='path'?origin.symbol+' → '+n.symbol:n.symbol),h('p',{class:'small muted'},n.path,':',n.line,' · Static evidence · execution unknown'),
        h('div',{class:'row'},button('Flow',()=>show(n)),button('Impact',()=>show(n,'impact')),
          button('Source',()=>fetchGraph('source',{symbol:n.id},s=>put(extra,h('pre',{},s.lines.map((line,i)=>(s.start+i)+'  '+line).join('\n'))))),
          button('Set path start',()=>{origin=n;show(n);}),origin?button('Path from '+origin.symbol,()=>show(n,'path')):null),
        extra,
        r.other_routes?.length?h('details',{},h('summary',{},'Other known paths outside this view ('+r.presentation.omitted_routes+')'),
          r.other_routes.map(p=>h('p',{},p.id,' · ',p.reason)),button('Reset filters',()=>{direction.value='both';resolution.value='';depth.value=8;show(n);})):null,
        r.routes.filter(p=>p.impact).map(p=>h('p',{class:'notice'},p.impact.relation,' · return value only · execution unknown',
          h('br'),p.nodes.map(id=>id.split('#').at(-1).split('@')[0]).join(' → '))),
        h('h3',{},action==='impact'?(r.hypothetical?'Hypothetical impact':'Potential callers'):action==='path'?'Shortest path in scope':'Call relationships'),
        graphDiagram(r,jump),
        !r.edges.length?h('p',{},action==='path'&&r.paths.length?'Same method · zero hops.':r.search_status==='INCOMPLETE_SEARCH'?'Search incomplete. Review coverage and limits.':'No edges found within this scope and filters.'):null,
        (action==='path'?(r.paths[0]||[]).map(id=>r.edges.find(e=>e.id===id)):r.edges).map(e=>h('div',{class:'explore-edge'},jump(e.from),' → ',jump(e.to),
          h('div',{class:'small muted'},e.kind,' · ',e.resolution,' · ',e.origin,' · ',e.evidence.path,':',e.evidence.line))),
        h('h3',{},'Related tests in scope ('+r.tests.length+')'),r.tests.map(row),
        h('details',{class:'mt12'},h('summary',{},'Data, effects and guards · '+r.root.symbol+' ('+r.details.length+')'),
          !r.details.length?h('p',{},'No semantic facts recorded in this scope.'):null,
          r.details.map(f=>h('div',{class:'explore-edge'},f.kind,' · line ',f.line,' · ',f.field?[f.object_key||'Unknown receiver',f.field,f.operation,f.expression].filter(Boolean).join(' · '):f.condition||f.target||f.operation||f.expression||f.symbol||f.method,' · ',f.resolution))));
    });
  }
  const indexButton=button('Index SHA',async()=>{
    clear();
    const token=epoch,pre=h('pre');
    try {
      const job=await api('POST','/api/explore/index',params());
      if(token!==epoch||!box.isConnected)return;
      put(panel,h('a',{href:'#/job/'+job.id},'Index job'),pre);
      followJob(job.id,{pre,onEnd:j=>{if(token!==epoch)return;if(j.status==='succeeded') search();else put(status,'Index '+j.status);}});
    } catch(e) {if(token===epoch)put(status,e.message);}
  });
  const repoFields=h('div',{class:'row'},repo,sha,indexButton,h('details',{},h('summary',{},'Compare revisions'),base,
    button('Compare',()=>fetchGraph('diff',{base:base.value.trim()},r=>put(panel,
      h('h2',{},'Semantic changes ('+r.changes.length+')'),
      h('p',{class:'small muted'},r.base,' → ',r.head),
      r.gaps.map(g=>h('p',{class:'notice'},g)),
      r.changes.map(c=>h('details',{class:'explore-edge'},h('summary',{},c.category,' · ',c.field?[c.object_key||'Unknown receiver',c.field,c.context_kind].join(' · '):c.method),
        h('h3',{},'Before'),h('pre',{},JSON.stringify(c.base,null,2)||'Absent'),
        h('h3',{},'After'),h('pre',{},JSON.stringify(c.head,null,2)||'Absent'))))))));
  async function showBehavior(){
    const current=++epoch;
    if(!scope.value)return put(status,'Choose a frozen PR for base and head behavior.');
    put(status,'Loading behavior…');
    try{
      const d=await api('GET','/api/prs/'+encodeURIComponent(scope.value)+'?view=behavior');
      if(current!==epoch)return;
      put(status,'Frozen PR · ',d.validation.context_id);
      put(panel,behaviorPanel(d));
    }catch(e){if(current===epoch)put(status,e.message);}
  }
  scope.value=prId || state.runs.prs[0]?.id || '';
  function switchScope() {clear();repoFields.hidden=!!scope.value;if(scope.value)search();}
  scope.onchange=switchScope;
  repo.onchange=sha.oninput=clear;
  direction.onchange=()=>{goal.value=direction.value;if(chosen)show(chosen);};
  for(const el of [resolution,depth]) el.onchange=()=>{
    if(depth.reportValidity() && chosen)show(chosen,mode);
  };
  put($main,box);
  put(box,h('h1',{},'Code Explorer'),h('p',{class:'muted'},'Inspect a frozen review or search methods across an indexed commit.'),
    h('section',{class:'panel'},h('div',{class:'row'},h('label',{class:'field'},'Review or commit',scope),repoFields,button('What changed?',showBehavior)),
      h('form',{class:'row mt12',onsubmit:e=>{e.preventDefault();search();}},goal,term,h('button',{class:'btn primary'},'Search')),
      h('details',{class:'mt12'},h('summary',{},'Advanced options'),
        h('div',{class:'row'},direction,resolution,h('label',{},'Depth ',depth)),
        h('p',{class:'small muted'},'Resolved links have a known target. Candidates are possible matches. More depth follows more calls. Δ marks changed code.'))),
    status,h('div',{class:'explore-grid mt12'},list,panel));
  if(link.get('returnTo')?.startsWith('#/workspace/'))box.prepend(h('a',{href:link.get('returnTo')},'← Back to finding'));
  if(prId&&link.has('symbol')){
    repoFields.hidden=true;
    const t=++epoch;
    api('GET','/api/prs/'+encodeURIComponent(prId)+'?view=workspace').then(d=>{
      if(t!==epoch||!box.isConnected)return;
      const node=d.flow_graph?.graph_v4?.nodes.find(n=>n.id===link.get('symbol'));
      if(!node||link.get('context')!==d.validation?.context_id)return put(status,'Stale path. Reopen this finding.');
      direction.value=link.get('direction')||'both';resolution.value=link.get('resolution')||'';depth.value=link.get('depth')||5;
      goal.value=link.get('action')==='impact'?'impact':direction.value;
      origin=d.flow_graph.graph_v4.nodes.find(n=>n.id===link.get('from'));
      const mode=link.get('action');
      show(node,mode==='path'&&origin?'path':mode==='flow'?'flow':'impact');
    }).catch(e=>put(status,e.message));
  }else switchScope();
}
// ---------- boot ----------
function hasPreferenceDraft() {
  return Boolean(document.querySelector('.pref-actions:not([hidden])'));
}
window.addEventListener('beforeunload', e => {
  if (hasPreferenceDraft() || document.querySelector('.ra-form[data-unsaved]')) {
    e.preventDefault();
    e.returnValue = true;
  }
});
window.addEventListener('hashchange', () => {
  if (!state.config) return;
  if (document.querySelector('.ra-form[data-unsaved]') && !confirm('Discard unsaved review feedback?')) {
    history.replaceState(null, '', state.route);
    const picker=document.querySelector('.ra select[aria-label="Review session"]');
    if (picker) picker.value=state.route.split('/')[2] || picker.options[0].value;
    return;
  }
  if (hasPreferenceDraft() && !confirm('Leave Settings and discard unsaved changes?')) {
    history.replaceState(null, '', state.route);
    return;
  }
  render();
});
async function startDashboard() {
  try {
    await loadConfig();
  } catch (err) {
    put($main, h('div', { class: 'notice bad', role: 'alert' }, `Cannot reach the dashboard server: ${err.message} `,
      h('button', { class: 'btn', type: 'button', onclick: e => {
        e.currentTarget.disabled = true;
        e.currentTarget.textContent = 'Retrying…';
        startDashboard();
      } }, 'Try again')));
    return;
  }
  navigation();
  await refreshJobs();
  render();
  pollVisible(refreshJobs, 2000);
  pollVisible(refreshSidebar, 10000);
}
startDashboard();

// Match observations by ID, never by response order. Membership in a filtered
// list says nothing by itself about whether the server committed a write.
function compareBulkLists(requested, results, immediate, reloaded) {
  const valid = x => typeof x === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/.test(x);
  function list(text, name) {
    if (text.length > 1000000) throw Error(name+' exceeds 1 million characters.');
    let rows;
    try { rows = JSON.parse(text); } catch { /* Never echo private input in parser errors. */ }
    if (!Array.isArray(rows) || rows.length > 10000) throw Error(name+' needs a JSON array of up to 10,000 entries.');
    return rows;
  }
  function ids(text, name) {
    const rows = list(text,name);
    if (!rows.every(valid) || new Set(rows).size !== rows.length) throw Error(name+' needs unique string IDs.');
    return new Set(rows);
  }
  const sent = ids(requested,'Requested IDs');
  if (!sent.size) throw Error('Requested IDs must include at least one ID.');
  const replies = new Map();
  let keys = 0;
  for (const row of list(results,'Item results')) {
    if (!valid(row?.id) || !sent.has(row.id) || replies.has(row.id))
      throw Error('Item results must use requested IDs at most once each.');
    const hasError = Object.hasOwn(row,'error');
    if (typeof row.success !== 'boolean' || (hasError && (row.success || !valid(row.error))) ||
        Object.keys(row).length !== (hasError ? 3 : 2))
      throw Error('Item results need only id, boolean success and an optional error code for false.');
    keys += hasError ? 3 : 2;
    replies.set(row.id,row);
  }
  // As in compareTestPlan, allowed strings cannot contain a quote. Count
  // delimiters before accepting JSON.parse's last value for a duplicate key.
  if ((results.match(/"\s*:/g) || []).length !== keys) throw Error('Item results contain repeated keys.');
  const first = ids(immediate,'Visible right after'), last = ids(reloaded,'Visible after reload');
  return Array.from(sent, id => {
    const result = replies.get(id);
    return {id, success:result?.success ?? null, error:result?.error ?? null,
      immediate:first.has(id), reloaded:last.has(id)};
  });
}

function bulkResults(rows) {
  const changed = rows.filter(r=>r.immediate !== r.reloaded);
  const missing = rows.filter(r=>r.success === null).length;
  const only = h('input',{type:'checkbox', onchange:()=>{ start = 0; draw(); }});
  const visible = flag => flag ? 'Visible' : 'Absent';
  const list = h('div',{}), range = h('span',{role:'status'});
  const size = 40;
  let start = 0;
  const move = (label,step) => h('button',{class:'btn',type:'button',onclick:()=>{ start += step; draw(); }},label);
  const prev = move('Previous',-size), next = move('Next',size);
  function draw() {
    const shown = only.checked ? changed : rows;
    prev.disabled = !start;
    next.disabled = start+size >= shown.length;
    prev.hidden = next.hidden = shown.length <= size;
    put(range,shown.length ? (start+1)+'–'+Math.min(start+size,shown.length)+' of '+shown.length : 'No changes');
    put(list,shown.slice(start,start+size).map(r=>h('div',{'data-item-id':r.id,class:'bulk-item'},
      h('code',{},r.id),
      h('span',{},r.success === null ? 'No result' : 'success: '+r.success+(r.error ? ' · '+r.error : '')),
      h(r.immediate !== r.reloaded ? 'strong' : 'span',{},visible(r.immediate)+' → '+visible(r.reloaded)))));
  }
  draw();
  return h('section',{},
    h('p',{role:'status'},rows.length+' requested · '+changed.length+' changed after reload · '+missing+
      (missing === 1 ? ' missing result' : ' missing results')),
    h('div',{class:'row'},h('label',{},only,' Changes only'),prev,range,next),
    h('p',{class:'small'},'List visibility · Right after → After reload. Only requested IDs are shown.'),
    list,
    h('p',{class:'small'},'Compare with the intended behavior. A filter, another update or a delayed refresh can change visibility. The list alone cannot confirm a write.'));
}

function bulkCheck(row) {
  if (row) {
    // Request and Response in the version matrix normally contain free text.
    try {
      if (![row.request,row.response].every(text=>text.trimStart().startsWith('[') && Array.isArray(JSON.parse(text)))) return null;
    } catch { return null; }
  }
  const output = h('div',{class:'bulk-output'});
  const same = h('input',{type:'checkbox',onchange:()=>put(output)});
  const fields = [];
  function field(name, placeholder) {
    const input = h('textarea',{rows:3,placeholder,spellcheck:'false',autocomplete:'off',
      oninput:()=>{ same.checked = false; put(output); }});
    fields.push(input);
    return h('label',{},name,input);
  }
  const inputs = h('div',{class:'pair-cells'},
    row ? null : [field('Requested IDs','["A","C"]'),
      field('Item results','[{"id":"A","success":true},{"id":"C","success":false,"error":"rejected"}]')],
    field('Visible right after','["B","D"]'),field('Visible after reload','["B","C","D"]'));
  function clear() {
    for (const input of fields) input.value = '';
    same.checked = false;
    put(output);
  }
  function compare() {
    if (!same.checked) return put(output,h('p',{role:'alert'},'Check the filter, page range and processing status first.'));
    const data = fields.map(el=>el.value);
    if (row) data.unshift(row.request,row.response);
    try {
      put(output,bulkResults(compareBulkLists(...data)));
    } catch (err) {
      put(output,h('p',{role:'alert'},err.message));
    }
  }
  const panel = h('details',{class:'panel bulk-check'},
    h('summary',{},row ? 'Check this bulk action' : 'Check a bulk action'),
    h('p',{},row ? 'Uses Request and Response above. New snapshots stay out of copied observations.'
      : 'Compare one action without loading reviews. These snapshots are separate from the version pairs below.'),
    h('p',{class:'small'},'Use anonymized test IDs. Paste JSON arrays of strings for each list. Use [] for an empty list. Enter one result per returned ID with id, success and an optional error code on failure.'),
    inputs,
    h('label',{},same,' I checked the same filter and page range after processing finished.'),
    h('p',{class:'row'},
      h('button',{type:'button',class:'btn primary',onclick:compare},'Compare lists'),
      h('button',{type:'button',class:'btn',onclick:()=>{ clear(); fields[0].focus(); }},'Clear snapshots')),
    h('small',{},'Closing clears the snapshots. This check runs no tests and cannot change a review.'),
    output);
  new MutationObserver(changes=>{
    if (changes.some(change=>change.oldValue !== null)) clear();
  }).observe(panel,{attributeFilter:['open'],attributeOldValue:true});
  return panel;
}

// Test evidence stays in the browser. A matching string is never a review gate.
function pairMatrix(raw, client, server) {
  if (client.repo.toLowerCase() === server.repo.toLowerCase()) throw Error('Choose two different repositories.');
  if (raw.length > 1000000) throw Error('Use at most 1 million characters per comparison.');
  const lines = raw.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  if (lines.length > 1000) throw Error('Use at most 1,000 rows per comparison.');
  const groups = new Map();
  let feature;
  for (const [i, line] of lines.entries()) {
    const fields = line.split('\t');
    const [pbi, scenario, web, c, apiRepo, s, request, response, expected, observed, evidence] = fields;
    if (fields.length !== 11 || fields.some(v => !v.trim() || /[\r\0]/.test(v))) {
      throw Error('Row ' + (i+1) + ' needs all 11 tab-separated values. Omit untested rows.');
    }
    feature ??= pbi;
    if (feature !== pbi || web !== client.repo || apiRepo !== server.repo ||
        ![client.base, client.head].includes(c) || ![server.base, server.head].includes(s)) {
      throw Error('Row ' + (i+1) + ' does not match this PBI, repository pair or full commit IDs.');
    }
    if (!groups.has(scenario)) groups.set(scenario, {pbi, scenario, cells:[[], [], [], []]});
    const index = (c === client.head ? 2 : 0) + (s === server.head ? 1 : 0);
    groups.get(scenario).cells[index].push({request, response, expected, observed, evidence});
  }
  return [...groups.values()].map(group => {
    const cells = group.cells;
    const differs = rows => rows[0].expected !== rows[0].observed;
    const conflict = rows => new Set(rows.map(({request,response,expected,observed}) =>
      JSON.stringify([request,response,expected,observed]))).size > 1;
    const result = cells.some(conflict) ? 'Conflicting observations'
      : cells.some(rows => rows.length > 1) ? 'Duplicate observations'
      : cells.some(rows => !rows.length) ? 'Incomplete'
      : differs(cells[0]) ? (differs(cells[3]) ? 'Also differs at baseline' : 'Baseline differs')
      : differs(cells[1]) || differs(cells[2]) ? 'Mixed versions differ'
      : differs(cells[3]) ? 'Only the new pair differs' : 'All reported outcomes match';
    return {...group, result};
  });
}

// A shared reference is optional. Compare wording, not business equivalence.
function pairCriteriaValid(rows) {
  return Array.isArray(rows) && rows.length > 0 && rows.length <= 1000 &&
    rows.every(r => [r?.id,r?.given,r?.when,r?.then].every(v=>typeof v === 'string' && v.trim())) &&
    new Set(rows.map(r=>r.id)).size === rows.length;
}

function pairMatcher(rows) {
  if (!pairCriteriaValid(rows)) return () => ({state:'Unknown'});
  const wording = r=>JSON.stringify([r.given,r.when,r.then]);
  const byId = new Map(), byText = new Map();
  for (const row of rows) {
    const key = wording(row);
    byText.set(key,byText.has(key) ? null : row);
    byId.set(row.id,row);
  }
  return ac=>{
    if (!pairCriteriaValid([ac])) return {state:'Unknown'};
    const same = byText.get(wording(ac));
    if (same === null) return {state:'Ambiguous'};
    if (same) return {state:'Same wording',ac:same};
    const reused = byId.get(ac.id);
    return reused ? {state:'Different wording',ac:reused} : {state:'No exact match'};
  };
}

function pairInventory(criteria,pair) {
  const lookups = pair.map(({basis})=>pairMatcher(basis.criteria));
  return criteria.map((ac,index)=>{
    const matches = lookups.map(lookup=>lookup(ac));
    const links = matches.filter(m=>m.state === 'Same wording' && m.ac.checks.length).length;
    return {index,ac,matches,links};
  });
}

function pairOverview(rows,pair,choose) {
  const size = 20;
  const counts = [0,0,0];
  for (const row of rows) counts[row.links]++;
  const filter = h('select',{'aria-label':'Filter by linked reviews'},
    h('option',{value:'all'},'All criteria ('+rows.length+')'),
    ['Neither side','One side','Both sides'].map((name,i)=>h('option',{value:String(i)},name+' ('+counts[i]+')')));
  const page = h('select',{'aria-label':'Criteria page'});
  const content = h('div',{});
  const status = h('p',{class:'small',role:'status'});
  let filtered;
  function describe(m,i) {
    if (m.state === 'Unknown') return pair[i].basis.state === 'No SPEC inputs' ? 'No SPEC' : 'Unknown';
    if (m.state === 'Ambiguous') return 'Multiple matches';
    if (m.state === 'Different wording') return 'Wording differs';
    if (m.state === 'No exact match') return 'No match';
    const n = m.ac.checks.length;
    const results = [...new Set(m.ac.checks.map(c=>c.result))].join(', ');
    const label = n ? n+(n === 1 ? ' item' : ' items')+' · '+results : 'No item';
    return label+(m.ac.kind === 'inferred' ? ' · inferred' : '');
  }
  function show() {
    const start = Math.max(0,page.selectedIndex)*size;
    const visible = filtered.slice(start,start+size);
    status.textContent = visible.length ? 'Showing '+(start+1)+'–'+(start+visible.length)+' of '+filtered.length :
      'No criteria in this group. Choose another filter.';
    put(content,visible.length ? h('table',{'aria-label':'Review items by criterion'},
      h('thead',{},h('tr',{},['Criterion','Client','Server'].map(t=>h('th',{scope:'col'},t)))),
      h('tbody',{},visible.map(({ac,index,matches})=>h('tr',{},
        h('th',{scope:'row'},h('button',{type:'button',class:'linkbtn',onclick:()=>choose(index)},
          ac.id+(ac.kind === 'inferred' ? ' · inferred' : '')),
          h('div',{},ac.then.length > 90 ? ac.then.slice(0,90)+'…' : ac.then)),
        matches.map((m,i)=>h('td',{},describe(m,i))))))) : null);
  }
  function refresh() {
    filtered = filter.value === 'all' ? rows : rows.filter(r=>r.links === Number(filter.value));
    const pages = Math.ceil(filtered.length/size);
    put(page,Array.from({length:pages},(_,i)=>h('option',{},'Page '+(i+1)+' of '+pages)));
    page.hidden = pages <= 1;
    show();
  }
  filter.addEventListener('change',refresh);
  page.addEventListener('change',show);
  refresh();
  return h('details',{class:'pair-overview'},
    h('summary',{},'Review items · Both sides '+counts[2]+' · One side '+counts[1]+' · Neither '+counts[0]),
    h('p',{},'Select an ID for details. Counts show links only. An item can be unresolved or shared. Some criteria apply to just one side.'),
    filter,page,status,content);
}

function pairReference(ticket) {
  const formal = ticket.spec;
  const version = formal ? ticket.spec_version : ticket.requirements_version;
  const criteria = formal ? formal.requirement_items : ticket.requirements?.items;
  if ((!formal && ticket.state !== 'LIGHTWEIGHT_READY') ||
      (formal?.requirements_sha256 && formal.requirements_sha256 !== ticket.requirements_version) ||
      !/^[a-f0-9]{64}$/.test(version || '') || !pairCriteriaValid(criteria)) {
    throw Error('Cannot verify this reference. Check the saved criteria or choose Source only.');
  }
  return {key:ticket.key,version,criteria,mode:formal ? 'Formal SPEC' : 'Lightweight requirements'};
}

function pairEvidenceRows(pin,ref,detail,ticket) {
  const {answers,...current} = detail;
  const reference = pairReference(ticket);
  if (JSON.stringify(current) !== JSON.stringify(pin) || ref.key !== reference.key ||
      ref.version !== reference.version || ref.mode !== reference.mode) {
    throw Error('Review or SPEC changed. Reload revisions before inspecting evidence.');
  }
  const rows = new Map(answers.map(r=>[r.id,r.notes]));
  if (rows.size !== answers.length) throw Error('Ambiguous review items.');
  return rows;
}

function pairEvidence(pin,ref,checks) {
  const content = h('div',{});
  const button = h('button',{class:'btn',type:'button',onclick:read},'Show review evidence');
  async function read() {
    button.disabled = true;
    put(content,h('p',{role:'status'},'Checking recorded answers…'));
    try {
      const [detail,ticket] = await Promise.all([
        api('GET','/api/prs/'+encodeURIComponent(pin.id)+'?view=pair-evidence'),
        api('GET','/api/tickets/'+encodeURIComponent(ref.key)),
      ]);
      const rows = pairEvidenceRows(pin,ref,detail,ticket);
      const reader = {id:pin.id,validation:{context_id:pin.context.slice(0,16)},pairPin:pin};
      put(content,h('p',{class:'small'},'Citations support individual answers. A review item may cover several criteria.'),
        checks.map(check=>{
          const notes = rows.get(check.id);
          return h('div',{},h('strong',{},check.id+' · '+check.result),
            notes?.length ? notes.map(note=>h('div',{class:'pair-observation'},
              h('b',{},note.role+' · '+note.unit_id+' · '+note.verdict),
              h('p',{},note.note),checkEvidence(reader,check.id,note))) :
              h('p',{},'No recorded answer for this item.'));
        }));
      button.hidden = true;
    } catch (err) {
      put(content,h('p',{class:'notice',role:'status'},err.message));
      button.disabled = false;
    }
  }
  return h('div',{class:'pair-evidence'},button,content);
}

function pairSpecView(ref,pair) {
  const rows = pairInventory(ref.criteria,pair);
  const panel = h('div', {});
  const select = h('select', {'aria-label':'Reference criterion'},ref.criteria.map((ac,i)=>
    h('option',{value:String(i)},ac.id+' · '+ac.then.slice(0,100))));
  const statement = ac => h('div',{},
    ac.kind === 'inferred' ? h('strong',{},'Inferred · confirm with the owner') : null,
    ['given','when','then'].map(key=>h('p',{},h('b',{},key[0].toUpperCase()+key.slice(1)+' '),ac[key])));
  function update() {
    const ac = ref.criteria[select.selectedIndex];
    put(panel,statement(ac),h('div',{class:'pair-cells'},pair.map(({basis,repo},i)=>{
      const match = rows[select.selectedIndex].matches[i];
      const found = match.ac;
      return h('section',{class:'panel'},
        h('strong',{},(i ? 'Server' : 'Client')+' · '+repo),
        h('p',{},basis.state),
        h('h3',{},match.state+(found ? ' · '+found.id : '')),
        found ? statement(found) : null,
        match.state === 'Different wording' ? h('p',{},'The same ID refers to different text. Check which version applies.') : null,
        match.state === 'Same wording' && found.checks.length ?
          h('div',{},'Recorded review items',h('ul',{},found.checks.map(c=>h('li',{},c.id+' · '+c.result))),
            pairEvidence(pair[i],ref,found.checks)) :
          h('p',{},'No unique check linked to the reference. Inspect this review separately.'),
        h('a',{href:'#/pr/'+encodeURIComponent(pair[i].id),target:'_blank',rel:'noopener'},'Inspect '+(i ? 'server' : 'client')+' review'));
    })));
  }
  select.addEventListener('change',update);
  update();
  return h('section',{class:'pair-spec'},
    h('h2',{},'Expected behavior · '+ref.key),
    h('p',{},ref.mode+' · Reference only. Check its current decision before relying on it.'),
    h('a',{href:'#/ticket/'+encodeURIComponent(ref.key),target:'_blank',rel:'noopener'},'Open saved SPEC in new tab'),
    h('details',{},h('summary',{},'Reference version'),h('code',{},ref.version)),
    pairOverview(rows,pair,index=>{
      select.selectedIndex = index;
      update();
      select.focus();
      select.scrollIntoView({block:'center'});
    }),
    h('label',{},'Criterion',select),panel,
    h('p',{class:'small'},'Only Given, When and Then text is compared. The same wording does not prove the same source, execution or coverage. Test observations below are separate.'));
}


// A checksum detects stale or edited copies. It cannot authenticate supplied tests.
async function pairLinkDigest(raw,pair,ref,entries) {
  if (!ref) throw Error('Select the shared SPEC used for these observations.');
  const pins = pair.map(p=>[p.id,p.repo,p.base,p.head,p.context,p.validation]);
  const data = JSON.stringify(['arw-e2e-v1',pins,ref.key,ref.mode,ref.version,raw,entries]);
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}

function checkedPairLinks(groups,ref,entries) {
  if (!ref || !Array.isArray(entries) || !entries.length || entries.length > 1000 ||
      !pairCriteriaValid(ref.criteria)) throw Error('Select at least one criterion in a verified reference.');
  const criteria = new Map(ref.criteria.map(ac=>[ac.id,ac]));
  const links = new Map();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) throw Error('Invalid criterion link.');
    const [index,id] = entry;
    const rows = groups[Math.floor(index/4)]?.cells[index%4];
    if (!Number.isSafeInteger(index) || index < 0 || links.has(index) || rows?.length !== 1 ||
        criteria.get(id)?.then !== rows[0].expected) {
      throw Error('A link needs one observation and a criterion with exactly the expected text.');
    }
    links.set(index,id);
  }
  return links;
}

async function savePairObservations(raw,pair,ref,links) {
  const entries = [...links];
  checkedPairLinks(pairMatrix(raw,...pair),ref,entries);
  const checksum = await pairLinkDigest(raw,pair,ref,entries);
  const text = JSON.stringify({format:'arw-e2e-v1',spec:ref.key,version:ref.version,raw,entries,checksum});
  if (text.length > 8000000) throw Error('Copy fewer observations at a time.');
  return text;
}

async function readPairObservations(text,pair,ref) {
  if (text.length > 8000000) throw Error('Use a smaller comparison.');
  if (text.includes('\t') || !text.trimStart().startsWith('{')) {
    return {raw:text,groups:pairMatrix(text,...pair),links:new Map()};
  }
  let saved;
  try { saved = JSON.parse(text); } catch { throw Error('Paste the complete copied JSON or the original tab-separated rows.'); }
  if (!ref || saved.format !== 'arw-e2e-v1' || saved.spec !== ref.key || saved.version !== ref.version ||
      typeof saved.raw !== 'string') throw Error('Use the original shared SPEC and version for this copy.');
  const {raw,entries} = saved;
  const groups = pairMatrix(raw,...pair);
  const links = checkedPairLinks(groups,ref,entries);
  if (await pairLinkDigest(raw,pair,ref,entries) !== saved.checksum) {
    throw Error('Review or observation changed. Check the original rows and link them again.');
  }
  return {raw,groups,links};
}

function pairLinkEditor(ref,row,name,index,links,onChange) {
  const choices = ref.criteria.filter(ac=>ac.then === row.expected);
  if (!choices.length) return h('p',{class:'small'},'Unlinked · No Then text equals this expected result.');
  const detail = h('div',{class:'small'});
  const picker = h('select',{'aria-label':name+' criterion'},
    h('option',{value:''},'Unlinked'),
    choices.map(ac=>h('option',{value:ac.id},ac.id+' · '+ac.when.slice(0,90))));
  picker.value = links.get(index) || '';
  function update() {
    const ac = choices.find(item=>item.id === picker.value);
    put(detail,ac ? h('div',{},
      h('b',{},ac.kind === 'inferred' ? 'Inferred · confirm this rule' : 'Manual link'),
      h('div',{},'Given · ',ac.given),h('div',{},'When · ',ac.when),h('div',{},'Then · ',ac.then)) : null);
  }
  picker.addEventListener('change',()=>{
    if (picker.value) links.set(index,picker.value);
    else links.delete(index);
    update();
    onChange();
  });
  update();
  return h('div',{},h('label',{},'SPEC criterion',picker),detail);
}


function routePair(pin,detail) {
  for (const key of ['id','repo','base','head','context','validation']) {
    if (pin[key] !== detail[key]) throw Error('Review changed. Reload revisions.');
  }
  if (detail.routes.error) throw Error(detail.routes.error);
  return detail.routes;
}

function routeMatch(call,operations) {
  if (!call.path || !call.root) return null;
  const hits = operations.filter(op=>op.root === call.root && op.path === call.path && op.verb === call.verb);
  return hits.length === 1 && hits[0].operation ? hits[0] : null;
}

function requestLimits(call,server) {
  const base = routeMatch(call,server.base || []), head = routeMatch(call,server.head || []);
  if (!base?.body || !head?.body || base.route !== head.route || base.operation !== head.operation ||
      base.body.schema !== head.body.schema) return null;
  const current = new Map(head.body.fields.map(f=>[f.key,f]));
  const checked = base.body.fields.filter(f=>current.has(f.key));
  if (!checked.length) return null;
  const changed = checked.map(before=>({before,after:current.get(before.key)}))
    .filter(({before,after})=>before.min !== after.min || before.max !== after.max);
  return {base,head,checked:checked.length,changed};
}

function requestSamples(before,after) {
  const min = Math.max(before.min,after.min);
  return {removed:compareLengths(before,after),added:compareLengths(after,before),
    common:min <= Math.min(before.max,after.max) ? min : null};
}

function requestPanel(limits,server) {
  if (!limits) return h('p',{class:'small'},'Request lengths not compared. Check both operations and their JSON schemas.');
  const {base,head,checked,changed} = limits;
  const intro = 'Server request lengths · '+changed.length+' changed out of '+checked+' compared';
  if (!changed.length) return h('p',{class:'small'},intro);
  const select = h('select',{'aria-label':'Changed request field'},changed.map(({before})=>
    h('option',{},base.body.schema+'.'+before.key)));
  const detail = h('div',{});
  function evidence(label,op,field,key) {
    const reader = {id:server.id,pairPin:server,validation:{context_id:server.context.slice(0,16)}};
    const range = field.min === field.max ? 'exactly '+field.min : field.min+'–'+field.max;
    const unit = field.min === 1 && field.max === 1 ? ' character' : ' characters';
    return h('section',{class:'panel'},h('strong',{},label+' · '+range+unit),
      h('p',{class:'small'},server[key].slice(0,12)),
      h('ul',{},[op.body.ref,field.low,field.high].map(r=>FindingReader.citation(reader,{
        kind:'code',revision:key === 'base' ? 'base' : 'reviewed',path:op.file,
        start_line:r.line,end_line:r.line,quote:r.quote}))));
  }
  function update() {
    const {before,after} = changed[select.selectedIndex];
    const {removed,added,common} = requestSamples(before,after);
    put(detail,h('p',{},'Try these character counts with otherwise valid data.'),
      h('ul',{},removed.length ? h('li',{},'Base only · '+removed.join(', ')) : null,
        added.length ? h('li',{},'New only · '+added.join(', ')) : null,
        h('li',{},common === null ? 'No shared length' : 'Both versions · '+common)),
      h('div',{class:'pair-cells'},evidence('Base server',base,before,'base'),evidence('New server',head,after,'head')));
  }
  select.addEventListener('change',update);
  update();
  return h('section',{class:'request-limits'},h('h3',{},intro),
    h('p',{},'Only declared lengths are compared. Patterns, client payloads and live responses are unchecked.'),select,detail);
}

function pairRoutes(client,server,signal) {
  const output = h('div',{}), status = h('p',{role:'status'});
  const run = h('button',{type:'button',class:'btn',onclick:load},'Find write routes');
  const names = {head:'New',base:'Base'};
  function display(c,s) {
    const choices = ['head','base'].flatMap(a=>['head','base'].map(b=>({a,b})));
    const choose = h('select',{'aria-label':'Route revisions'},choices.map(({a,b})=>
      h('option',{},names[a]+' client · '+names[b].toLowerCase()+' server')));
    const rows = h('div',{});
    let selection;
    const identity = c=>JSON.stringify([c.file,c.method,c.verb]);
    function show() {
      const {a,b} = choices[choose.selectedIndex];
      const calls = c[a], operations = s[b];
      put(rows);
      if (!calls || !operations) {
        status.textContent = 'Unknown · Cannot read '+[!calls && 'client',!operations && 'server'].filter(Boolean).join(' and ')+
          ' declarations. Check the pinned checkout, supported syntax and size limits.';
        return;
      }
      if (!calls.length) {
        status.textContent = 'No supported Angular write calls found. Other request styles are not checked.';
        return;
      }
      const pairs = calls.map(call=>({call,op:routeMatch(call,operations),limits:requestLimits(call,s)}));
      const matched = pairs.filter(r=>r.op).length;
      status.textContent = matched+' of '+calls.length+' detected writes have a candidate · '+(calls.length-matched)+' unresolved';
      const select = h('select',{'aria-label':'Client write'},pairs.map(({call,op,limits})=>
        h('option',{},call.method+' · '+call.verb.toUpperCase()+' '+(op?.route || call.path || 'Unknown')+(limits?.changed.length ? ' · length changed' : op ? '' : ' · unresolved'))));
      const detail = h('div',{});
      function side(label,pin,key,r,name) {
        const reader = {id:pin.id,pairPin:pin,validation:{context_id:pin.context.slice(0,16)}};
        const ev = {kind:'code',revision:key === 'base' ? 'base' : 'reviewed',path:r.file,
          start_line:r.line,end_line:r.line,quote:r.quote};
        return h('section',{class:'panel'},h('strong',{},label+' · '+name),
          h('ul',{},FindingReader.citation(reader,ev)),h('p',{class:'small'},pin.repo+' · '+pin[key].slice(0,12)));
      }
      if (selection) {
        const found = calls.filter(c=>identity(c) === selection);
        select.selectedIndex = found.length === 1 ? calls.indexOf(found[0]) : -1;
      }
      function inspect() {
        if (select.selectedIndex < 0) return put(detail,h('p',{},
          'No unique call with the previous file, method and verb. Select a write to inspect.'));
        const {call,op,limits} = pairs[select.selectedIndex];
        selection = identity(call);
        put(detail,h('h3',{},call.verb.toUpperCase()+' '+(op?.route || call.path || 'Unknown path')),
          h('div',{class:'pair-cells'},side('Client',client,a,call,call.method),op ?
            side('OpenAPI',server,b,op,op.operation) :
            h('p',{},call.path ? 'No unique operation. Check the server URL, path and method.' :
              'Cannot resolve the URL from this service. Inspect the call manually.')),requestPanel(limits,server));
      }
      select.addEventListener('change',inspect);
      put(rows,h('p',{class:'small'},'Server request lengths compared for '+pairs.filter(p=>p.limits).length+
        ' of '+pairs.length+' writes · '+pairs.filter(p=>p.limits?.changed.length).length+' with changes'),
        h('label',{},'Client write',select),detail);
      inspect();
    }
    choose.addEventListener('change',show);
    put(output,h('label',{},'Route revisions',choose),rows);
    show();
  }
  async function load() {
    run.disabled = true;
    put(output);
    status.textContent = 'Reading pinned declarations…';
    try {
      const pair = await Promise.all([client,server].map(async (pin,i)=>routePair(pin,
        await api('GET','/api/prs/'+encodeURIComponent(pin.id)+'?view='+(i ? 'pair-api' : 'pair-writes'),undefined,signal))));
      display(...pair);
    } catch (err) {
      status.textContent = err.message;
    } finally { run.disabled = false; }
  }
  return h('details',{class:'pair-routes'},h('summary',{},'Angular writes and OpenAPI'),
    h('p',{},'Compare service calls with the declared server URL, method and path. Uses environment.ts. Deployment settings, payloads and runtime behavior are unverified.'),
    run,status,output);
}

function renderPairReview(signal) {
  const available = state.runs.prs.filter(r => !r.id.includes('~') && r.complete && r.status === 'EXECUTED_PASS');
  const select = name => h('select', {'aria-label':name},
    h('option', {value:''}, 'Select review…'),
    available.map(r => h('option', {value:r.id}, r.repo + ' #' + r.pr + ' · ' + (r.title || r.id))));
  const client = select('Client review'), server = select('Server review');
  const reference = h('select',{'aria-label':'Shared SPEC'},
    h('option',{value:''},'Source only'),
    state.runs.tickets.map(t=>h('option',{value:t.key},t.key+' · '+t.state)));
  const status = h('p', {role:'status'}), pins = h('div', {}), output = h('div', {});
  const input = h('textarea', {rows:5, spellcheck:'false', 'aria-label':'Test observations', autocomplete:'off'});
  const names = ['Base client × base server', 'Base client × new server',
    'New client × base server', 'New client × new server'];
  let generation = 0;
  function clear() {
    generation++;
    put(status);
    put(output);
  }
  function reset() { clear(); put(pins); }
  input.addEventListener('input', clear);
  for (const el of [client, server, reference]) el.addEventListener('change', reset);

  function show({groups,raw,links},pair,ref) {
    const count = h('span',{role:'status'});
    const total = groups.reduce((sum,g)=>sum+g.cells.filter(rows=>rows.length === 1).length,0);
    const copy = h('button',{class:'btn',onclick:async()=>{
      const token = generation;
      try {
        const json = await savePairObservations(raw,pair,ref,links);
        if (token === generation && !signal.aborted) await copyText(json,'Copied observations and SPEC links');
      } catch (err) {
        if (token === generation && !signal.aborted) put(count,err.message);
      }
    }},'Copy linked observations');
    function refresh() {
      generation++;
      copy.disabled = !links.size;
      put(count,links.size+' of '+total+' unique observations linked');
    }
    refresh();
    const actions = ref ? h('section',{class:'panel'},
      h('strong',{},'Manual links · '+ref.key),
      h('p',{},'Choose a criterion per version pair. Only identical Then text is listed. Verify Given and When yourself.'),
      h('div',{class:'row'},copy,count),
      h('p',{class:'small'},'Copy before editing or comparing again. Paste this JSON into Test observations to restore. Links do not verify test provenance or coverage.')) : null;
    const choose = h('select', {'aria-label':'Scenario'}, groups.map((g,i) =>
      h('option', {value:String(i)}, g.scenario + ' · ' + g.result)));
    const panel = h('div', {});
    function update() {
      const g = groups[choose.selectedIndex];
      put(panel, h('h3', {}, g.result), h('div', {class:'pair-cells'}, g.cells.map((rows,i) =>
        h('section', {class:'panel'}, h('strong', {}, names[i]),
          !rows.length ? h('p', {}, 'Not checked') :
          rows.length > 1 ? h('p', {class:'notice'}, 'Multiple records · unresolved') : null,
          rows.map(row => h('div', {class:'pair-observation'},
            rows.length === 1 ? h('b', {}, row.expected === row.observed ? 'Matches' : 'Mismatch') : null,
            h('div', {}, 'Request · ', row.request), h('div', {}, 'Response · ', row.response),
            h('div', {}, 'Expected · ', row.expected), h('div', {}, 'Observed · ', row.observed),
            h('small', {}, 'Evidence · ', row.evidence),
            rows.length === 1 ? bulkCheck(row) : null,
            ref && rows.length === 1 ? pairLinkEditor(ref,row,names[i],4*choose.selectedIndex+i,links,refresh) : null))))));
    }
    choose.addEventListener('change', update);
    put(output, h('h2', {}, groups[0].pbi), actions, h('label', {}, 'Scenario ', choose), panel);
    update();
  }

  async function load(compare, previous) {
    clear();
    const token = generation;
    let checked = false;
    try {
      if (!client.value || !server.value) throw Error('Select a client and a server review.');
      put(status, 'Checking saved reviews…');
      const key = reference.value;
      const view = key ? 'pair-spec' : 'pair-pin';
      const [pair,ticket] = await Promise.all([
        Promise.all([client,server].map(el=>api('GET','/api/prs/'+encodeURIComponent(el.value)+'?view='+view,undefined,signal))),
        key ? api('GET','/api/tickets/'+encodeURIComponent(key),undefined,signal) : null,
      ]);
      if (token !== generation || signal.aborted) return;
      const [a,b] = pair;
      if (a.repo.toLowerCase() === b.repo.toLowerCase()) throw Error('Choose two different repositories.');
      if (key && ticket?.key !== key) throw Error('Reference unavailable. Reload revisions.');
      const ref = key ? pairReference(ticket) : null;
      const snapshot = JSON.stringify([pair,ref?.version,ref?.key,ref?.mode]);
      if (compare && snapshot !== previous) {
        put(pins);
        throw Error(key ? 'Review or SPEC changed. Reload revisions and check your test data.' : 'Review changed. Reload revisions and check your test data.');
      }
      if (compare) {
        checked = true;
        const data = await readPairObservations(input.value,pair,ref);
        if (token !== generation || signal.aborted) return;
        show(data,pair,ref);
        put(status, data.groups.length + ' scenario(s) · Exact text comparison of supplied results. Test provenance is unverified.');
        return;
      }
      const template = [a.base,a.head].flatMap(c => [b.base,b.head].map(s =>
        ['PBI','Scenario',a.repo,c,b.repo,s,'','','','',''].join('\t'))).join('\n');
      put(pins, h('div', {class:'pair-cells'}, pair.map((pin,i) =>
        h('section', {class:'panel'}, h('strong', {}, (i ? 'Server' : 'Client') + ' · ' + pin.repo),
          h('p', {}, 'Base ', h('code', {}, pin.base)), h('p', {}, 'New ', h('code', {}, pin.head)),
          h('a', {href:'#/pr/' + encodeURIComponent(pin.id),target:'_blank',rel:'noopener'}, 'Open review in new tab')))),
        ref ? pairSpecView(ref,pair) : null,
        pairRoutes(a,b,signal),
        pairLengths(a,b,names),
        h('h2', {}, 'Compare test results'),
        h('p', {}, 'Copy the four rows into a spreadsheet. Set the same PBI and scenario on each row. Fill the last five columns. Omit untested pairs. Repeat for each scenario.'),
        h('button', {class:'btn',onclick:()=>copyText(template)}, 'Copy four rows'),
        h('p', {class:'small'}, 'PBI · Scenario · Client repo · Client SHA · Server repo · Server SHA · Request · Response · Expected · Observed · Evidence ID'),
        ref ? h('p',{},'You can also paste linked JSON saved with this SPEC and review pair.') : null,
        input, h('button', {class:'btn primary',onclick:()=>load(true,snapshot)}, 'Compare outcomes'));
      put(status, 'Saved review revisions checked. Paste tab-separated rows without a header. Data stays in this tab.');
    } catch (err) {
      if (signal.aborted || token !== generation) return;
      if (compare && !checked) put(pins);
      put(status, err.message);
    }
  }
  put($main, h('div', {class:'pair-review'},
    h('a', {href:'#/'}, '← Review inbox'), h('h1', {}, 'E2E review'),
    bulkCheck(),
    h('h2', {}, 'Compare versions'),
    h('p', {}, 'Compare one feature across two completed PR, local branch or commit range reviews. No tests run here. Results do not change findings or approvals.'),
    h('div', {class:'pair-cells'}, h('label', {}, 'Client ', client), h('label', {}, 'Server ', server)),
    h('label',{},'Shared SPEC (optional)',reference),
    h('a',{href:'#/new-ticket',target:'_blank',rel:'noopener'},'Create standalone SPEC'),
    h('p',{class:'small'},'Choose a saved reference to compare its criteria with each review. Reload the page after creating a SPEC.'),
    h('button', {class:'btn primary my10',onclick:()=>{reset();load(false);}}, 'Load revisions'),
    available.length < 2 ? h('p', {class:'notice'}, 'Complete reviews in two repositories first.') : null,
    status, pins, output));
}

function compareLengths(a,b) {
  const examples = [];
  if (a.min < b.min) examples.push(Math.min(a.max,b.min-1));
  if (a.max > b.max) examples.push(Math.max(a.min,b.max+1));
  return examples;
}

function lengthSummary(rules) {
  const [baseClient,newClient,baseServer,newServer] = rules;
  const different = (a,b) => a.min !== b.min || a.max !== b.max;
  const checks = [];
  if (different(baseClient,baseServer)) checks.push('baseline already differs');
  if (different(baseClient,newServer)) checks.push('server first');
  if (different(newClient,baseServer)) checks.push('client first');
  if (different(newClient,newServer)) checks.push('both updated');
  return checks.length ? 'Check these combinations · '+checks.join(' · ') : 'Same limits across all four pairs';
}

function pairLengths(client,server,names) {
  const groups = new Map();
  for (const [i,pin] of [client,server].entries()) {
    for (const r of pin.lengths || []) {
      if (!groups.has(r.field)) groups.set(r.field,[[],[],[],[]]);
      groups.get(r.field)[2*i + Number(r.side === 'head')].push(r);
    }
  }
  const fields = [...groups.keys()].filter(k=>groups.get(k).every(xs=>xs.length));
  if (!fields.length) return h('p', {class:'small'}, 'Length comparison unknown · No complete set of supported declarations in both saved patches.');
  const choose = h('select', {'aria-label':'Compare field lengths'},fields.map(k=>h('option',{value:k},k)));
  const results = h('div', {});
  function selectField() {
    const choices = groups.get(choose.value);
    const cells = h('div', {});
    const selectors = choices.map((list,i) => {
      const name = ['Base client','New client','Base server','New server'][i];
      const select = h('select', {'aria-label':name+' declaration',onchange:update},
        list.length > 1 ? h('option',{value:''},'Select source…') : null,
        list.map((v,j)=>h('option',{value:String(j)},v.file+' · L'+v.line+(v.end === v.line ? '' : '–'+v.end))));
      return {name,select};
    });
    function update() {
      const rules = selectors.map(({select},i)=>select.value === '' ? null : choices[i][Number(select.value)]);
      if (rules.includes(null)) return put(cells,h('p',{role:'status'},'Unknown · Select the declarations for the same operation.'));
      put(cells,h('p',{role:'status'},h('strong',{},lengthSummary(rules))),
        h('div',{class:'pair-cells'},names.map((name,i)=>{
        const web = rules[i>>1], api = rules[2+i%2];
        const send = compareLengths(web,api), block = compareLengths(api,web);
        return h('section',{class:'panel'},h('strong',{},name),
          h('p',{},'Client '+web.min+'–'+web.max+' · Server '+api.min+'–'+api.max),
          send.length ? h('p',{class:'notice'},'Outside server range · Try lengths '+send.join(', ')) : null,
          block.length ? h('p',{},'Outside client range · Try lengths '+block.join(', ')) : null,
          !send.length && !block.length ? h('p',{},'Same length limits') : null);
      })));
    }
    put(results,h('div',{class:'pair-cells'},selectors.map(({name,select})=>h('label',{},name,select))),cells);
    update();
  }
  choose.addEventListener('change',selectField);
  selectField();
  return h('section',{class:'pair-lengths'},h('h2',{},'Field length changes'),
    h('p',{},'Check that these declarations belong to the same operation. Matching names alone cannot establish that link.'),
    h('label',{},'Field ',choose),results,
    h('p',{class:'small'},'Saved patch excerpts only. Check other validators, storage and the actual response before attributing a regression. No tests ran.'));
}
