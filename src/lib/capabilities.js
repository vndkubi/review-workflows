'use strict';

// Runtime observations only. No findings, verification decisions or model input.
function observation(gaps, unavailable, disabled) {
  if (disabled) return { status: 'DISABLED', reason: disabled, gaps: [] };
  const codes = [...new Set([unavailable, ...gaps].filter(Boolean))].sort();
  return {
    status: unavailable ? 'UNAVAILABLE' : codes.length ? 'PARTIAL' : 'AVAILABLE',
    reason: unavailable || codes[0] || 'OK', gaps: codes,
  };
}

function reasons(gaps) {
  return (gaps || []).map(g => /^[A-Z][A-Z0-9_]{0,79}$/.test(g?.reason) ? g.reason : 'COVERAGE_LIMIT');
}

function build(pack, behavior, env = process.env) {
  const { impact: i, flows, java_evidence: java } = pack;
  const missing = !i || !!i.error;
  const attempts = i?.javac_attempts || [];
  const scoped = i?.javac_scope_mode === 'scoped';
  const javaGaps = attempts.map(a => a.reason).filter(r => r !== 'OK');
  if (scoped) javaGaps.push('SCOPED_ANALYSIS');
  if (i?.ast_notes?.length) javaGaps.push('UNRESOLVED_BINDING');
  if (java?.semantic?.gaps?.length || java?.gaps?.some(g => /^Java analysis unavailable/.test(g)))
    javaGaps.push('SEMANTIC_INCOMPLETE');
  const disabled = env.ARW_JAVA_AST === 'off' || env.ARW_IMPACT === 'off' ? 'CONFIG_OFF'
    : !missing && !i.javac_total ? 'NOT_APPLICABLE' : null;
  const failure = attempts.at(-1)?.reason;
  const javac = observation(javaGaps, missing ? 'IMPACT_UNAVAILABLE'
    : i.ast_error ? (failure && failure !== 'OK' ? failure : 'JAVAC_FAILED') : null, disabled);
  if (scoped && javac.status === 'PARTIAL') javac.reason = attempts.length > 1 ? 'SCOPED_FALLBACK' : 'SCOPED_ANALYSIS';
  Object.assign(javac, { requested: i?.javac_requested || null, effective: i?.javac_scope_mode || 'none',
    selected: i?.javac_scoped_files || 0, total: i?.javac_total ?? null, attempts });
  const impactGaps = reasons(i?.coverage?.gaps);
  if (i?.ast_error) impactGaps.push('STRUCTURAL_FALLBACK');
  if (scoped) impactGaps.push('INDEX_SCOPE_LIMIT');
  if (i?.frontier_capped) impactGaps.push('SEED_LIMIT');
  const impact = observation(impactGaps, missing && 'IMPACT_FAILED', env.ARW_IMPACT === 'off' && 'CONFIG_OFF');
  if (!missing) Object.assign(impact, { scanned:i.scanned, changed:i.changed.length, edges:i.edges.length });
  const flowGaps = reasons(flows?.coverage?.gaps);
  if (impact.status === 'PARTIAL') flowGaps.push('UPSTREAM_SCOPE_LIMIT');
  const flow = observation(flowGaps, missing ? 'IMPACT_UNAVAILABLE' : !flows && (pack.flow_error || 'FLOW_BUILD_FAILED'),
    env.ARW_FULL_FLOW === 'off' && 'CONFIG_OFF');
  const bg = reasons(behavior?.gaps);
  if (behavior && javac.status === 'PARTIAL') bg.push('UPSTREAM_SCOPE_LIMIT');
  const unavailable = bg.find(r => ['ANALYZER_UNAVAILABLE','SEMANTIC_UNAVAILABLE'].includes(r));
  const capabilities = { impact, javac_ast: javac, flow_graph: flow,
    behavior: observation(bg, unavailable, !behavior && (env.ARW_BEHAVIORAL_IMPACT === 'off' ? 'CONFIG_OFF' : 'NOT_APPLICABLE')) };
  const capability_gaps = Object.entries(capabilities).flatMap(([capability, entry]) =>
    entry.gaps.map(reason => ({ capability, reason })));
  return { capabilities, capability_gaps };
}

function fields(data) {
  return { capabilities: data?.capabilities ?? null, capability_gaps: data?.capability_gaps ?? null };
}

function markdown(data) {
  if (!data?.capabilities) return ['- Not recorded'];
  return Object.entries(data.capabilities).map(([name, c]) => {
    const scope = name === 'javac_ast' && c.total ? ' (' + c.effective + ' ' + c.selected + '/' + c.total + ')' : '';
    const warnings = (c.attempts || []).flatMap(a => a.warnings || []);
    const details = [...new Set([c.reason, ...c.gaps, ...warnings])];
    return '- ' + name + ' **' + c.status + '**' + scope + ' ' + details.join(', ');
  });
}

module.exports = { build, fields, markdown };
