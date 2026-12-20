'use strict';

// The dashboard may run with browser storage blocked. Keep tab navigation
// usable even then. A failed update takes precedence over an older value.
const TabState = (() => {
  const fallback = new Map();
  return {
    get(key) {
      if (fallback.has(key)) return fallback.get(key);
      try { return sessionStorage.getItem(key); } catch { return null; }
    },
    set(key, value) {
      try {
        if (value === null) sessionStorage.removeItem(key);
        else sessionStorage.setItem(key, value);
        fallback.delete(key);
        return true;
      } catch {
        fallback.set(key, value);
        return false;
      }
    },
  };
})();

const ReviewNotes = (() => {
  const statuses = { read: 'Read', thinking: 'Thinking', evidence: 'Need evidence', ask: 'Ask author', done: 'Done reading' };
  const intents = {
    question: ['Ask a question', 'Question', 'Could you clarify what should happen in this case?'],
    test: ['Request a test', 'Test request', 'Could you add a test for this case and show the expected result?'],
    change: ['Suggest a change', 'Suggestion', 'Could we consider this behavior instead?'],
    own: ['Write my own', 'Comment', ''],
  };
  const timings = { discuss: 'For discussion', before: 'Before merge' };
  // Free text never enters storage, links or review artifacts.
  const drafts = new Map();

  function composer(meta, draft, sourceIndex, subscribe, retain) {
    const f = meta.detail;
    const intent = h('select', { 'aria-label': 'Comment intent', onchange: () => {
      draft.intent = intent.value;
      retain();
      edit();
    } }, Object.entries(intents).map(([key, [label]]) => h('option', { value: key }, label)));
    intent.value = draft.intent;
    const timing = h('select', { 'aria-label': 'Requested timing', onchange: () => {
      current().timing = timing.value;
      current().edited = true; retain();
      update();
    } }, Object.entries(timings).map(([key, label]) => h('option', { value: key }, label)));
    const location = h('select', { 'aria-label': 'Comment location', onchange: () => {
      current().source = Number(location.value);
      current().edited = true; retain();
      update();
    } }, h('option', { value: '-1' }, 'No location'),
    (f.evidence || []).map((ev, i) => h('option', { value: i }, (i + 1) + ' · ' + FindingReader.locationOf(ev, true))));
    const text = h('textarea', { rows: 5, 'aria-label': 'Comment text', placeholder: 'Write a comment…',
      oninput: () => { current().text = text.value; current().edited = true; retain(); update(); } });
    const preview = h('div', { class: 'author-preview', 'aria-label': 'Author preview', role: 'region' });
    const copy = h('button', { class: 'btn primary', type: 'button', onclick: () => {
      if (text.value.trim()) copyText(preview.textContent, 'Comment copied');
    } }, 'Copy comment');
    function current() {
      if (!draft.messages.has(draft.intent)) {
        const context = draft.intent === 'own' ? '' : draft.intent === 'change' ? f.tobe :
          [f.trigger?.given, f.trigger?.when].filter(Boolean).join('\n');
        const body = [intents[draft.intent][2], context].filter(Boolean).join('\n\n');
        draft.messages.set(draft.intent, { timing: 'discuss', text: body, source: sourceIndex() });
      }
      return draft.messages.get(draft.intent);
    }
    function edit() {
      const message = current();
      text.value = message.text;
      timing.value = message.timing;
      location.value = String(message.source);
      update();
    }
    function update() {
      const message = current(), ev = f.evidence?.[message.source];
      const header = intents[draft.intent][1] + ' · ' + timings[message.timing];
      copy.disabled = !message.text.trim();
      put(preview, copy.disabled ? 'Write a comment to preview it here.' :
        header + (ev ? '\n' + FindingReader.locationOf(ev) : '') + '\n\n' + message.text.trim());
    }
    // A typed draft stays anchored to its chosen source when browsing other
    // citations. Before editing, follow the source being read.
    subscribe(() => {
      const message = current();
      if (!message.edited) {
        message.source = sourceIndex();
        edit();
      }
    });
    edit();
    return h('div', { class: 'compose-body' },
      h('p', { class: 'small muted' }, 'Private until copied. Drafts disappear on reload. Nothing is posted.'),
      h('div', { class: 'row' }, h('label', { class: 'field' }, 'Intent', intent), h('label', { class: 'field' }, 'Timing', timing)),
      h('label', { class: 'field' }, 'Reference', location),
      h('label', { class: 'field' }, 'Your message', text),
      h('h3', {}, 'What the author would see'), preview,
      h('div', { class: 'row mt8' }, copy, h('span', { class: 'small muted' }, 'Copying leaves the review decision unchanged.')));
  }

  function open(d) {
    const v = d.validation;
    const key = 'arw:reading:1:' + d.id;
    const hashes = d.judgements?.hashes || {};
    // gate.version includes decisions and judgements. Keep those independent
    // from reading progress, but require a bound, unchanged validation.
    const eligible = !isDemoMode() && !d.legacyUnbound && d.gate?.version && !v?.drift?.length &&
      d.identity?.head_sha && v?.context_id && v.validated_at;
    const stamp = eligible && JSON.stringify([d.id, d.identity.head_sha, v.context_id, v.validated_at, v.evidence_digest]);
    const valid = m => Boolean(stamp && m?.detail && m.state !== 'preliminary' && Object.hasOwn(hashes, m.id));
    const byId = new Map((d.findings || []).filter(valid).map(m => [m.id, m]));
    const hasSource = (m, i) => Number.isInteger(i) && (m.detail.evidence?.length ? i >= 0 && i < m.detail.evidence.length : i === -1);
    let saved = null;
    const raw = TabState.get(key);
    try { if (raw) saved = JSON.parse(raw); } catch { /* ignore invalid tab data */ }
    const mark = saved?.last;
    const savedFinding = byId.get(mark?.id);
    const stale = Boolean(raw && (!savedFinding || saved?.stamp !== stamp || mark?.hash !== hashes[mark?.id] ||
      !hasSource(savedFinding, mark.source)));
    if (stale) {
      TabState.set(key, null);
      saved = null;
    }
    let localOnly = false;
    const marks = new Map();
    if (saved && Array.isArray(saved.marks)) for (const row of saved.marks) {
      if (byId.has(row?.id) && hashes[row.id] === row.hash && Object.hasOwn(statuses, row.status)) marks.set(row.id, row);
    }
    let last = saved?.last || null;
    const subscriptions = [];
    const subscribe = fn => subscriptions.push(fn);
    const banner = h('div', { class: 'reading-banner' });
    let notes = drafts.get(key);
    if (notes?.stamp !== stamp || !stamp || stale) {
      drafts.delete(key);
      notes = { stamp, entries: new Map() };
    }
    function matches(meta, index) {
      return Boolean(valid(meta) && last?.id === meta.id && last.hash === hashes[meta.id] && last.source === index);
    }
    function sourceOf(m) {
      if (!m?.detail) return -1;
      if (last?.id === m.id) return last.source;
      const refs = m.detail.evidence || [];
      return refs.length ? Math.max(0, refs.findIndex(ev => ev.kind === 'code')) : -1;
    }
    function remember(meta, source = sourceOf(meta), codeFirst = last?.id === meta.id && last.codeFirst) {
      if (!valid(meta) || !hasSource(meta, source)) return;
      last = { id: meta.id, hash: hashes[meta.id], source, codeFirst: Boolean(codeFirst) };
      localOnly = !TabState.set(key, JSON.stringify({ stamp, last, marks: [...marks.values()] }));
      refresh();
    }
    function clear() {
      marks.clear();
      last = null;
      TabState.set(key, null);
      refresh();
    }
    function refresh() {
      for (const fn of subscriptions) fn();
      if (!last) return put(banner, stale ? h('p', { class: 'notice' }, 'Reading position cleared. The report or the saved reference changed.') : null);
      const meta = byId.get(last.id);
      const ev = meta.detail.evidence?.[last.source];
      const where = ev ? FindingReader.locationOf(ev, true) : meta.id;
      const extra = { source: last.source, resume: '1' };
      if (last.codeFirst) extra.reading = 'code';
      put(banner, h('div', { class: 'row my10' },
        h('a', { href: workspaceLink(d, last.id, extra), title: meta.title }, 'Continue reading · ', where),
        statusLabel(meta),
        h('span', { class: 'small muted' }, localOnly ? 'Storage unavailable · until reload' : 'This tab only'),
        h('button', { class: 'linkbtn small', type: 'button', onclick: clear }, 'Clear reading progress')));
    }
    function statusLabel(meta) {
      const status = marks.get(meta.id)?.status;
      return status ? h('span', { class: 'chip' }, statuses[status]) : null;
    }
    function badge(meta) {
      const el = h('span', { class: 'reading-marker' });
      const show = () => { el.hidden = !marks.has(meta.id); put(el, statusLabel(meta)); };
      subscribe(show);
      show();
      return el;
    }
    function link(meta) {
      const anchor = h('a', { class: 'btn primary' }, 'Investigate finding');
      const update = () => anchor.setAttribute('href', workspaceLink(d, meta.id, { source: sourceOf(meta) }));
      subscribe(update);
      update();
      return anchor;
    }
    function entry(meta) {
      if (notes.entries.get(meta.id)?.hash !== hashes[meta.id]) {
        notes.entries.set(meta.id, { hash: hashes[meta.id], intent: 'question', messages: new Map(), observation: '' });
      }
      return notes.entries.get(meta.id);
    }
    function observation(meta) {
      if (!valid(meta)) return null;
      const note = h('textarea', { rows: 3, 'aria-label': 'Private observation',
        placeholder: 'What would you check on this path?', oninput: () => {
          entry(meta).observation = note.value;
          drafts.set(key, notes);
        } });
      note.value = entry(meta).observation;
      return h('details', { class: 'fold small mt8' }, h('summary', {}, 'Private observation'),
        h('p', { class: 'muted' }, 'Visible only to you. Excluded from comments and cleared on reload.'), note);
    }
    function tools(meta) {
      if (!valid(meta)) return null;
      const select = h('select', { 'aria-label': 'My reading status', onchange: () => {
        if (Object.hasOwn(statuses, select.value)) marks.set(meta.id, { id: meta.id, hash: hashes[meta.id], status: select.value });
        else marks.delete(meta.id);
        remember(meta);
      } }, h('option', { value: '' }, 'Unmarked'),
      Object.entries(statuses).map(([id, text]) => h('option', { value: id }, text)));
      const hint = h('span', { class: 'small muted' });
      const update = () => {
        select.value = marks.get(meta.id)?.status || '';
        put(hint, localOnly ? 'Storage unavailable · until reload' : 'Personal · this tab only');
      };
      subscribe(update);
      update();
      // Large reviews can have many citations per finding. Build editable
      // fields and previews only for comments the reviewer opens.
      let mounted = false;
      const editor = h('details', { class: 'fold compose', ontoggle: () => {
        if (!editor.open || mounted) return;
        editor.append(composer(meta, entry(meta), () => sourceOf(meta), subscribe, () => drafts.set(key, notes)));
        mounted = true;
      } }, h('summary', {}, 'Draft for author'));
      return h('div', { class: 'personal-tools' },
        h('div', { class: 'row' }, h('label', { class: 'row small' }, 'My progress', select), hint), editor);
    }
    refresh();
    return { banner, remember, matches, badge, tools, link, observation, get last() { return last; }, stale };
  }
  return { open };
})();
