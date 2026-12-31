'use strict';

// Shared by the compact finding card and the source workspace. A citation
// always names the frozen revision. No assessment or gate is written here.
const FindingReader = (() => {
  const methods = {
    inspected: 'Code inspection',
    executed: 'Execution reported',
    not_run: 'Not run',
    environment_blocked: 'Environment blocked',
  };
  const roles = { trigger: 'Trigger', impact: 'Impact', counter: 'Counter-evidence', requirement: 'Requirement' };
  const methodOf = f => methods[f.verification?.method] || 'Verification unknown';

  function locationOf(ev, short = false) {
    const name = short ? ev.path?.split('/').at(-1) : ev.path;
    const repo = ev.repo ? ev.repo + (ev.source_ref_id ? '@' + ev.source_ref_id.slice(0, 12) : '') + ' ' : '';
    const lines = ev.start_line === ev.end_line ? ev.start_line : ev.start_line + '–' + ev.end_line;
    return repo + name + ':' + lines + (ev.revision === 'base' ? ' (base)' : '');
  }

  function sourceUrl(d, ev, revision = ev.revision || 'reviewed') {
    const query = new URLSearchParams({
      context: d.validation?.context_id || '', path: ev.path, revision, start: ev.start_line, end: ev.end_line,
      repo: ev.repo || '', source_ref_id: ev.source_ref_id || '',
    });
    if (!ev.repo && revision === (ev.revision || 'reviewed')) query.set('finding_diff', '1');
    return '/api/prs/' + encodeURIComponent(d.id) + '/source?' + query;
  }

  function savedQuote(ev) {
    return h('details', { class: 'fold small saved-quote' }, h('summary', {}, 'Saved quote'),
      h('div', { class: 'mono' }, locationOf(ev)), h('pre', { class: 'code' }, ev.quote));
  }

  // Keep the entire citation visible. Only a unique literal occurrence can
  // identify which characters the reviewer quoted within those lines.
  function quoteExcerpt(ev, source, at) {
    const marks = new Map();
    let offset = 0;
    for (let n = ev.start_line; n <= ev.end_line; n++) {
      const line = source.lines[n - source.from];
      const lo = Math.max(0, at - offset);
      const hi = Math.min(line.length, at + ev.quote.length - offset);
      if (lo < hi) marks.set(n, [lo, hi]);
      offset += line.length + 1;
    }
    const numbers = [...marks.keys()];
    const start = numbers[0], end = numbers.at(-1);
    const range = (a, b) => a === b ? 'line ' + a : 'lines ' + a + '–' + b;
    const outside = [];
    if (start > ev.start_line) outside.push(range(ev.start_line, start - 1));
    if (end < ev.end_line) outside.push(range(end + 1, ev.end_line));
    const text = outside.length
      ? 'Quote found verbatim on ' + range(start, end) + '. Read ' + outside.join(' and ') + ' as well.'
      : 'Quote found verbatim in part of ' + range(start, end) + '.';
    return {
      message: h('p', {class:'small', role:'status'}, text),
      line(n, value) {
        if (!marks.has(n)) return value;
        const [lo, hi] = marks.get(n);
        return [value.slice(0, lo), h('mark', {}, value.slice(lo, hi)), value.slice(hi)];
      },
    };
  }

  // Compare text only in the cited span. A match says nothing about the finding.
  function compareQuote(ev, source) {
    const first = ev.start_line - source.from;
    const last = ev.end_line - source.from;
    const quote = ev.quote;
    const plain = message => ({message, line: (_, value) => value});
    const status = text => plain(h('p', {class:'small muted', role:'status'}, text));
    if (source.path !== ev.path || source.revision !== (ev.revision || 'reviewed') ||
        !Number.isSafeInteger(ev.start_line) || !Number.isSafeInteger(ev.end_line) ||
        !Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
        first < 0 || last < first || last >= source.lines.length || !quote?.trim()) {
      return status('Comparison unavailable for this range.');
    }
    const span = source.lines.slice(first, last + 1).join('\n');
    const at = span.indexOf(quote);
    if (at !== -1) {
      if (span.trim() === quote.trim()) return status('Quote found verbatim in the cited lines.');
      if (span.indexOf(quote, at + 1) !== -1) return status('The quote appears more than once in these lines. Check each occurrence.');
      return quoteExcerpt(ev, source, at);
    }
    const fold = text => text.replace(/\s+/g, ' ').trim();
    const message = fold(span).includes(fold(quote))
      ? 'Whitespace differs. Check spacing inside strings and indentation.'
      : 'Quote differs from the cited lines. Check the original source.';
    const reveal = text => text.replace(/ /g, '·').replace(/\t/g, '→').replace(/\r/g, '␍').replace(/\n/g, '↵\n');
    return plain(h('div', { class: 'notice' }, h('p', { role: 'status' }, message),
      h('details', { class: 'fold small' }, h('summary', {}, 'Show whitespace'),
        h('p', {}, '· space, → tab, ␍ carriage return, ↵ line break. Original text is unchanged.'),
        h('strong', {}, 'Saved quote'), h('pre', { class: 'code' }, reveal(quote)),
        h('strong', {}, 'Cited lines'), h('pre', { class: 'code' }, reveal(span)))));
  }

  function citation(d, ev, { compact = false, role, onRead } = {}) {
    const where = locationOf(ev);
    const label = role ? h('span', { class: 'small muted' }, role, ' · ') : null;
    if (ev.kind !== 'code') return h('li', {}, label, h('span', { class: 'mono small' }, ev.kind + ' ' + where), ' — ', h('q', {}, ev.quote));
    const holder = h('div', {});
    let expanded = false, version = 0;
    const button = h('button', { type: 'button', class: 'linkbtn mono small', title: where,
      'aria-label': where, 'aria-expanded': 'false', onclick: toggle }, locationOf(ev, compact));
    async function toggle() {
      const request = ++version;
      expanded = !expanded;
      button.setAttribute('aria-expanded', String(expanded));
      if (!expanded) return put(holder);
      onRead?.();
      put(holder, h('span', { class: 'small muted', role: 'status' }, 'Reading pinned source…'));
      try {
        const s = await api('GET', sourceUrl(d, ev));
        if (request !== version) return;
        if (d.pairPin && !ev.repo) {
          const sha = ev.revision === 'base' ? d.pairPin.base : d.pairPin.head;
          if (s.sha !== sha || s.path !== ev.path || s.revision !== (ev.revision || 'reviewed') ||
              s.highlight?.[0] !== ev.start_line || s.highlight?.[1] !== ev.end_line) {
            throw Error('Source changed. Reload both reviews.');
          }
        }
        const match = compareQuote(ev, s);
        put(holder, h('div', { class: 'mono' }, where, ' · ', s.sha?.slice(0, 10), s.diff ? ' · Saved diff · cited lines only' : s.archived ? ' · Archived excerpt' : ''),
          match.message,
          h('pre', { class: 'code' }, s.lines.map((line, i) => {
            const n = s.from + i;
            return h('span', { class: 'src-line' + (n >= s.highlight[0] && n <= s.highlight[1] ? ' hl' : '') },
              h('span', { class: 'ln' }, n), match.line(n, line));
          })));
      } catch (err) {
        if (request === version) put(holder, h('div', { class: 'notice' }, err.message, ' · Saved quote'),
          h('pre', { class: 'code' }, ev.quote));
      }
    }
    const excerpt = String(ev.quote || '').split('\n')[0].trim().slice(0, 120);
    return h('li', {}, label, button, ' ', h('code', {}, excerpt, excerpt !== ev.quote?.trim() ? '…' : ''),
      compact || excerpt !== ev.quote?.trim() ? savedQuote(ev) : null, holder);
  }

  function regressionDraft(d, meta) {
    const f = meta.detail;
    if (!f?.trigger?.given || !f.trigger.when || !f.trigger.then || !f.asis || !f.tobe) return null;
    const refs = (f.evidence || []).flatMap((ev, index) =>
      ev.kind === 'code' ? [(roleAt(f, index) || 'Source') + ' · ' + locationOf(ev)] : []);
    const text = [
      'Regression test draft · ' + (f.title || meta.title || meta.id),
      [d.identity?.repo || d.id, d.identity?.pr && '#' + d.identity.pr, meta.id, meta.state || 'unknown'].filter(Boolean).join(' · '),
      'Context ' + (d.validation?.context_id || 'unknown') + ' · ' + methodOf(f),
      ...(d.identity?.head_sha ? ['Head ' + d.identity.head_sha] : []),
      '',
      'Given ' + f.trigger.given,
      'When ' + f.trigger.when,
      'Expected result to confirm (' + (f.authority?.kind || 'unknown') + ') · ' + f.tobe,
      '',
      'Review claims to check against the code',
      'Reported outcome · ' + f.trigger.then,
      'Current behavior · ' + f.asis,
      ...new Set(refs),
      ...(f.evidence_links?.limitations || []).map(note => 'Limit · ' + note),
      '',
      'Confirm the expected result independently before writing an assertion.',
      'Confirmed rule and source · ___',
      'Actual result before the fix · ___',
      'Actual result after the fix · ___',
    ].join('\n');
    return h('details', { class: 'fold mt8' },
      h('summary', {}, 'Draft regression test'),
      h('p', { class: 'small' }, 'Compare both claims. Review the text and file paths before sharing.'),
      h('pre', { class: 'log' }, text),
      h('button', { type: 'button', class: 'btn', onclick: () => copyText(text, 'Test draft copied') }, 'Copy test draft'));
  }

  function scenario(f) {
    const rows = [['Given', f.trigger?.given], ['When', f.trigger?.when], ['Then', f.trigger?.then], ['Impact', f.impact]];
    return h('div', { class: 'scenario' },
      h('h3', { class: 'row' }, 'Scenario & impact', h('span', { class: 'muted small' }, methodOf(f))),
      !f.trigger?.when ? h('p', { class: 'muted' }, 'Trigger unavailable.') : null,
      rows.map(([label, text]) => text ? h('p', {}, h('strong', {}, label, ' '), text) : null));
  }

  function roleAt(f, index) {
    return roles[f.evidence_links?.sources?.find(s => s.evidence_index === index)?.role] || '';
  }

  // Group only identical file identities. Keep every original source index,
  // including different roles on the same file and overlapping line ranges.
  function evidence(d, f, onRead) {
    const refs = f.evidence || [];
    if (!refs.length) return h('p', {}, 'No evidence attached.');
    const first = Math.max(0, refs.findIndex(ev => ev.kind === 'code'));
    const groups = new Map();
    refs.forEach((ev, i) => {
      const key = JSON.stringify([ev.kind, ev.repo, ev.source_ref_id, ev.revision || 'reviewed', ev.path]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(i);
    });
    const item = (i, compact) => citation(d, refs[i], { compact, role: roleAt(f, i), onRead: () => onRead?.(i) });
    return h('div', { class: 'finding-evidence' },
      h('ul', {}, item(first, true)),
      refs.length > 1 ? h('details', { class: 'fold small' },
        h('summary', {}, 'More evidence (' + (refs.length - 1) + ')'),
        [...groups.values()].map(indices => {
          const other = indices.filter(i => i !== first);
          if (!other.length) return null;
          return h('div', {}, indices.length > 1 ? h('strong', {}, indices.length + ' references to ', refs[indices[0]].path,
            indices.includes(first) ? ' · includes the one above' : '') : null,
          h('ul', {}, other.map(i => item(i, false))));
        })) : null);
  }

  function alternatives(f, meta, counters) {
    const choices = [];
    if (f.trigger?.given && f.trigger?.when && f.evidence?.length) {
      choices.push(['path', 'The trigger cannot occur', 'Can a real caller reach this step?',
        f.trigger.when, 'Trace the caller and its preconditions. If the path is unreachable, the reported effect needs another trigger.']);
    }
    if (counters.length || meta.rebuttal?.defense_attempted) {
      choices.push(['guard', 'A guard prevents the outcome', 'Does the protection cover this exact path?',
        counters.map(ev => locationOf(ev)).join(' · ') || meta.rebuttal.defense_attempted,
        'Check the order of the guard and the effect. A guard on a different path would leave this question open.']);
    }
    if (f.authority?.kind === 'inferred' && f.tobe) {
      choices.push(['intent', 'The behavior is intentional', 'Is this expectation part of the contract?',
        f.tobe, 'Look for a requirement or ask the author. A different contract could change the recommendation.']);
    }
    if (!choices.length) return null;
    const result = h('div', { role: 'status', class: 'hypothesis' });
    const picker = h('select', { 'aria-label': 'Challenge the finding', onchange: () => {
      const choice = choices.find(([key]) => key === picker.value);
      if (!choice) return put(result);
      const [, , question, source, check] = choice;
      put(result, h('strong', {}, question), h('p', {}, source), h('p', {}, check),
        h('div', { class: 'small muted' }, 'Hypothesis only. This does not run a test or change the decision.'));
    } }, h('option', { value: '' }, 'Choose a hypothesis…'),
    choices.map(([key, label]) => h('option', { value: key }, label)));
    return h('div', { class: 'challenge' }, h('label', { class: 'field' }, 'What could change the conclusion?', picker), result);
  }

  function checks(d, meta) {
    const f = meta.detail, v = f.verification, links = f.evidence_links, defense = meta.rebuttal;
    const limitations = [...new Set([...(links?.limitations || []),
      ...(d.validation?.evidence_gaps?.find(g => g.id === meta.id)?.limitations || [])])];
    const counters = (f.evidence || []).filter((_, i) => roleAt(f, i) === roles.counter);
    const graphCounters = links?.counter_evidence || [];
    const cited = (label, refs) => refs?.length ? h('details', { class: 'fold small' },
      h('summary', {}, label + ' (' + refs.length + ')'), h('ul', {}, refs.map(ev => citation(d, ev)))) : null;
    const withLimits = f.authority?.kind === 'inferred' || limitations.length || !links || links.graph_status === 'UNAVAILABLE';
    return h('div', { class: 'finding-checks' },
      h('div', { class: 'proof-columns' },
        h('div', {}, h('h3', {}, 'How it was checked'),
          h('p', {}, v?.detail || 'No verification details attached.'),
          cited('Verification sources', v?.evidence),
          h('p', { class: 'small muted' }, 'Reviewer confidence · ', f.confidence || 'Unknown')),
        h('div', {}, h('h3', {}, 'What remains uncertain'),
          f.authority?.kind === 'inferred' ? h('p', {}, 'Expected behavior is inferred. Confirm the contract with the author.') : null,
          v?.method !== 'executed' ? h('p', {}, 'Execution of this scenario is unconfirmed.') : null,
          !links ? h('p', {}, 'No evidence graph attached.') : h('p', { class: 'small muted' }, 'Static graph · ', links.graph_status || 'Unknown'),
          limitations.map(text => h('p', {}, text)),
          !withLimits && v?.method === 'executed' ? h('p', {}, 'Check that the execution covers the same input and path.') : null)),
      h('details', { class: 'fold challenge-panel' },
        h('summary', {}, 'Counter-evidence', counters.length ? ' · ' + counters.length + ' cited' : '',
          defense ? ' · ' + (defense.verdict || 'Defense recorded').replaceAll('_', ' ').toLowerCase() : ' · No rebuttal attached'),
        graphCounters.length ? h('p', { class: 'small' }, 'Counter-evidence in the static graph · ', graphCounters.join(', ')) : null,
        !counters.length && !defense && !graphCounters.length ? h('p', {}, 'No contrary sources were linked to this finding.') : null,
        counters.length ? h('ul', {}, counters.map(ev => citation(d, ev))) : null,
        defense ? h('div', { class: 'rebuttal-row' },
          h('h3', {}, 'Defense considered', meta.rebuttal_from && meta.rebuttal_from !== meta.id ? ' · from ' + meta.rebuttal_from : ''),
          h('p', {}, defense.defense_attempted), h('p', {}, defense.reason),
          gateComparison(meta), cited('Rebuttal sources', defense.evidence)) : null),
      alternatives(f, meta, counters));
  }

  return { locationOf, sourceUrl, citation, savedQuote, compareQuote, scenario, regressionDraft, roleAt, methodOf, evidence, checks };
})();
