'use strict';
// Diff-Aware Flow Spine SVG renderer for the ARW dashboard.
// Uses document.createElementNS + textContent/h() only (zero raw HTML string assignment).
(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function svgEl(tag, attrs, ...children) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      el.setAttribute(k, String(v));
    }
    for (const c of children) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  function shortSym(s, max = 23) {
    const str = String(s || '');
    return str.length > max ? `${str.slice(0, max - 1)}…` : str;
  }

  function shortFile(p, line) {
    const base = String(p || '').split('/').pop() || String(p || '');
    const out = line ? `${base}:${line}` : base;
    return out.length > 26 ? `…${out.slice(-(25))}` : out;
  }

  function findingsForPath(d, filePath) {
    if (!d || !Array.isArray(d.findings) || !filePath) return [];
    return d.findings.filter((m) => (
      m.state !== 'withdrawn'
      && !m.duplicate_of
      && m.canonical !== false
      && m.detail
      && Array.isArray(m.detail.evidence)
      && m.detail.evidence.some((ev) => ev && ev.kind === 'code' && ev.path === filePath)
    ));
  }

  function formatDeltaItems(delta) {
    if (!delta) return [];
    if (Array.isArray(delta)) return delta.map(String);
    const items = [];
    for (const h of delta.new_hops || []) items.push(`+ ${typeof h === 'string' ? h : `${h.symbol || ''} (${h.path || ''}:${h.line || ''})`}`);
    for (const h of delta.dropped_hops || []) items.push(`- ${typeof h === 'string' ? h : `${h.symbol || ''} (${h.path || ''}:${h.line || ''})`}`);
    return items;
  }

  function buildSpineNodes(fl, d) {
    const nodes = [];
    const chain = Array.isArray(fl.chain) ? fl.chain : [];
    chain.forEach((n, idx) => {
      const fHits = findingsForPath(d, n.path);
      nodes.push({
        kind: idx === 0 ? 'entrypoint' : (n.changed ? 'changed' : 'hop'),
        symbol: n.symbol || '(fn)',
        path: n.path || '',
        line: n.line || 1,
        end: n.end || n.line || 1,
        changed: Boolean(n.changed),
        via: n.via || null,
        tags: Array.isArray(n.tags) ? n.tags : [],
        summary: n.summary || null,
        findings: fHits,
      });
    });
    const sinks = Array.isArray(fl.sinks) ? fl.sinks : [];
    sinks.slice(0, 2).forEach((s) => {
      const fHits = findingsForPath(d, s.path);
      nodes.push({
        kind: 'sink',
        symbol: `${s.kind}: ${s.symbol || ''}`,
        path: s.path || '',
        line: s.line || 1,
        end: s.line || 1,
        changed: false,
        in_tx: Boolean(s.in_tx),
        outbox_guarded: Boolean(s.outbox_guarded),
        tags: [s.kind, ...(s.in_tx ? ['in-tx'] : [])],
        findings: fHits,
      });
    });
    return nodes;
  }

  function renderFlowSvg(nodes, d, detailBox, { h, put, onJumpFinding, inlineSourceToggle }) {
    const BOX_W = 196;
    const BOX_H = 68;
    const GAP_X = 36;
    const PAD_X = 12;
    const PAD_Y = 14;
    const totalW = Math.max(360, PAD_X * 2 + nodes.length * BOX_W + Math.max(0, nodes.length - 1) * GAP_X);
    const totalH = BOX_H + PAD_Y * 2;
    const svg = svgEl('svg', {
      class: 'flow-svg',
      viewBox: `0 0 ${totalW} ${totalH}`,
      width: totalW,
      height: totalH,
      role: 'img',
      'aria-label': 'Execution flow spine',
    });

    const nodeEls = [];
    const showDetail = (n, gEl) => {
      nodeEls.forEach((el) => el.classList.remove('active'));
      if (gEl) gEl.classList.add('active');
      const preview = d && d.id && n.path
        ? inlineSourceToggle(d.id, { path: n.path, start_line: n.line || 1, end_line: n.end || n.line || 1, label: `Inspect source (${n.path}:${n.line || 1})` })
        : null;
      const sum = n.summary;
      put(detailBox,
        h('div', { class: 'row' },
          h('span', { class: `badge ${n.changed ? 'bad' : n.kind === 'entrypoint' ? 'ok' : ''}` }, n.kind),
          h('strong', { class: 'mono' }, n.symbol),
          n.via ? h('span', { class: 'chip' }, `via ${n.via}`) : null,
          ...(n.tags || []).map((t) => h('span', { class: 'badge' }, t))),
        n.path ? h('div', { class: 'mono small muted mt8' }, `${n.path}:${n.line || 1}`) : null,
        sum ? h('div', { class: 'small mt8' },
          sum.guards ? h('div', {}, h('span', { class: 'label' }, 'Guards '), sum.guards) : null,
          sum.effects ? h('div', {}, h('span', { class: 'label' }, 'Effects '), sum.effects) : null,
          sum.exit ? h('div', {}, h('span', { class: 'label' }, 'Exit '), sum.exit) : null) : null,
        n.findings && n.findings.length ? h('div', { class: 'mt8' },
          h('div', { class: 'label' }, `Findings referencing this file (${n.findings.length})`),
          h('ul', { class: 'small' }, n.findings.map((m) => h('li', {},
            h('span', { class: `badge ${m.severity}` }, m.severity), ' ',
            m.ui_bucket === 'advisory_preexisting' ? [h('span', { class: 'badge warn' }, 'advisory'), ' '] : null,
            m.title, ' ',
            onJumpFinding ? h('button', { type: 'button', class: 'linkbtn small', onclick: () => onJumpFinding(m.id) }, 'Open in Findings →') : null)))) : null,
        preview ? h('div', { class: 'mt8' }, preview.btn, preview.holder) : null);
    };

    nodes.forEach((n, idx) => {
      const x = PAD_X + idx * (BOX_W + GAP_X);
      const y = PAD_Y;
      if (idx > 0 && d.flow_graph?.graph_v4) {
        const x1 = x - GAP_X;
        const x2 = x - 6;
        const cy = y + BOX_H / 2;
        svg.append(
          svgEl('line', { class: 'fsvg-edge', x1, y1: cy, x2, y2: cy }),
          svgEl('polygon', { class: 'fsvg-arrow', points: `${x},${cy} ${x - 8},${cy - 5} ${x - 8},${cy + 5}` }),
        );
      }

      const roleCls = n.changed ? 'changed' : n.kind === 'entrypoint' ? 'ep' : n.kind === 'sink' ? 'sink' : 'hop';
      const g = svgEl('g', {
        class: `fsvg-node fsvg-${roleCls}`,
        tabindex: '0',
        role: 'button',
        'aria-label': `${n.symbol} ${n.path}:${n.line || 1}`,
      },
      svgEl('title', {}, `${n.symbol}\n${n.path}:${n.line || 1}`),
      svgEl('rect', { class: 'fsvg-box', x, y, width: BOX_W, height: BOX_H, rx: 7 }),
      svgEl('text', { class: 'fsvg-title', x: x + 10, y: y + 23 }, shortSym(n.symbol)),
      svgEl('text', { class: 'fsvg-sub', x: x + 10, y: y + 41 }, shortFile(n.path, n.line)),
      svgEl('text', { class: 'fsvg-meta', x: x + 10, y: y + 57 },
        [n.changed ? 'CHANGED' : n.kind.toUpperCase(), ...(n.tags || []).slice(0, 2)].join(' · ')));

      if (n.findings && n.findings.length) {
        const badgeW = 24;
        g.append(
          svgEl('rect', { class: 'fsvg-fbadge', x: x + BOX_W - badgeW - 6, y: y + 6, width: badgeW, height: 18, rx: 9 }),
          svgEl('text', { class: 'fsvg-fbadge-txt', x: x + BOX_W - badgeW / 2 - 6, y: y + 18, 'text-anchor': 'middle' }, String(n.findings.length)),
        );
      }

      const activate = () => showDetail(n, g);
      g.addEventListener('click', activate);
      g.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activate();
        }
      });
      nodeEls.push(g);
      svg.append(g);
    });

    return svg;
  }

  window.renderFlowGraphView = function renderFlowGraphView(d, helpers) {
    const { h, put, onJumpFinding, inlineSourceToggle } = helpers;
    const fg = d && d.flow_graph;
    if (!fg) return [h('p', { class: 'muted' }, 'No flow graph for this run. Re-run with ARW_FULL_FLOW=auto to trace flows.')];
    const flows = Array.isArray(fg.flows) ? fg.flows : [];
    const witnessFlows = Array.isArray(fg.witness_flows) ? fg.witness_flows : [];
    const allFlows = [...flows, ...witnessFlows].flatMap(fl=>fl.paths?.length ? fl.paths.map((p,i)=>({
      ...fl,id:fl.id+' · path '+(i+1)+'/'+fl.paths.length,chain:p.nodes,sinks:p.sinks||[],impact:p.impact
    })):[fl]);
    const touchedFiles = Array.isArray(d.touched_flow_files) ? d.touched_flow_files : [];
    const graphV3 = fg.graph_v3 || null;

    const out = [
      h('div', { class: 'row small muted mt12' },
        h('span', { class: 'badge' }, `mode: ${fg.fanout_mode || 'full'}`),
        h('span', { class: 'badge' }, `${fg.entrypoints ?? allFlows.length} entrypoint(s)`),
        witnessFlows.length ? h('span', { class: 'badge warn' }, `${witnessFlows.length} witness flow(s)`) : null,
        touchedFiles.length ? h('span', { class: 'chip' }, `${touchedFiles.length} touched flow file(s)`) : null,
        graphV3 ? h('span', { class: 'chip' }, `v3 graph: ${(graphV3.nodes || []).length} nodes · ${(graphV3.edges || []).length} edges`) : null),
      fg.graph_v4 ? h('a',{class:'btn',href:'#/explore/'+encodeURIComponent(d.id)},'Explore frozen PR') :
        h('p',{class:'notice'},'Legacy snapshot · adjacent methods may belong to different paths. Refresh to trace individual calls.'),
      fg.coverage ? h('p',{class:'notice'},fg.coverage.status,' · ',fg.coverage.paths||0,' paths · execution unknown ',
        [...new Set(fg.coverage.gaps.map(g=>g.reason))].join(' · ')) : null,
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

    for (const fl of allFlows) {
      const ep = fl.entrypoint || {};
      const detailBox = h('div', { class: 'vp-detail flow-node-detail' });
      const spineNodes = buildSpineNodes({...fl,sinks:[]}, d);
      const svg = renderFlowSvg(spineNodes, d, detailBox, { h, put, onJumpFinding, inlineSourceToggle });
      const deltaItems = formatDeltaItems(fl.delta);
      const hopSummaries = (fl.chain || []).filter((n) => n.summary);
      const sinks = fl.sinks || [];
      const guards = fl.global_guards || [];

      const extraDetails = (title, bodyEl) => h('details', { class: 'small mt8' }, h('summary', {}, title), bodyEl);

      out.push(h('section', { class: 'panel flow-card mt12' },
        h('div', { class: 'row' },
          h('span', { class: `badge${fl.witness ? ' warn' : ''}` }, fl.id || 'FLOW'),
          fl.witness ? h('span', { class: 'badge warn' }, `witness${fl.witness_of ? ` (top of ${fl.witness_of})` : ''}`) : null,
          h('strong', {}, ep.label || ep.symbol || 'Entrypoint'),
          (ep.tags || []).map((t) => h('span', { class: 'badge ok' }, t)),
          guards.map((g) => h('span', { class: 'badge ok' }, `guard:${g.framework}`)),
          fl.crosses_outside_diff ? h('span', { class: 'badge warn' }, 'crosses diff boundary') : null),
        fl.impact ? h('div',{class:'notice'},fl.impact.relation,' · return value only · side effects unknown') : null,
        h('p', { class: 'small muted mt8' }, 'Click any node in the spine to inspect its hop summary, related findings, and frozen source.'),
        h('div', { class: 'flow-svg-wrap mt8' }, svg),
        detailBox,
        sinks.length ? h('div', { class: 'flow-sinks mt8' },
          h('span', { class: 'label' }, 'Sinks '),
          sinks.map((s) => h('span', { class: `chip${s.in_tx ? ' flow-sink-tx' : ''}` },
            `${s.kind}${s.in_tx ? ' [in-tx]' : ''}${s.kind === 'Event/Outbox' && s.in_tx && !s.outbox_guarded ? ' [no-outbox]' : ''}${s.depth ? ` @hop${s.depth}` : ''}: ${s.symbol} (${s.path || ''}:${s.line || ''})`))) : null,
        deltaItems.length ? extraDetails(`Base → Head ΔFlow (${deltaItems.length})`,
          h('ul', {}, deltaItems.map((x) => h('li', { class: 'mono' }, x)))) : null,
        (fl.entity_siblings || []).length ? extraDetails(`Entity siblings (${fl.entity_siblings.length})`,
          h('ul', {}, fl.entity_siblings.map((s) => h('li', {}, h('span', { class: 'chip' }, s.entity), ' ', s.label || s.symbol, ' ', h('span', { class: 'mono muted' }, `${s.path}:${s.line}`))))) : null,
        (fl.siblings || []).length ? extraDetails(`Controller / route siblings (${fl.siblings.length})`,
          h('ul', {}, fl.siblings.map((s) => h('li', {}, s.label || '', ' ', h('span', { class: 'mono' }, s.symbol), ' ', h('span', { class: 'mono muted' }, `${s.path}:${s.line}`))))) : null,
        (fl.async_consumers || []).length ? extraDetails(`Async consumers (${fl.async_consumers.length})`,
          h('ul', {}, fl.async_consumers.map((c) => h('li', {}, `${c.via}(${c.topic_or_event}) → `, h('span', { class: 'mono' }, c.symbol), ' ', h('span', { class: 'mono muted' }, `${c.path}:${c.line}`))))) : null,
        hopSummaries.length ? extraDetails(`Hop contracts (${hopSummaries.length})`,
          h('ul', {}, hopSummaries.map((n) => h('li', {},
            h('strong', { class: 'mono' }, n.symbol), ': ',
            [n.summary.guards && `guards[${n.summary.guards}]`, n.summary.effects && `effects[${n.summary.effects}]`, n.summary.exit && `exit[${n.summary.exit}]`].filter(Boolean).join(' · '))))) : null,
        (fl.downstream_repos || []).length ? extraDetails(`Downstream repos (${fl.downstream_repos.length})`,
          h('ul', {}, fl.downstream_repos.map((r) => h('li', {}, `${r.repo}: ${r.caller_symbol} → ${r.target_symbol}`)))) : null,
      ));
    }

    return out;
  };
})();
