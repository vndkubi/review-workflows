'use strict';
const ts = require('typescript');
const path = require('node:path').posix;
const single = list => list.length === 1 ? list[0] : null;
const line = n => 1 + n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line;
const decorated = n => (ts.getDecorators(n) || []).map(d => d.expression).filter(d => ts.isCallExpression(d) && ts.isIdentifier(d.expression));
function names(file, id) {
  const found = [];
  function visit(n) {
    if (!n)
      return;
    if (ts.isIdentifier(n)) {
      if (n.text === id)
        found.push(n.parent);
      return;
    }
    if (ts.isBindingPattern(n))
      for (const e of n.elements)
        visit(e.name);
  }
  for (const n of file.statements) {
    if (ts.isImportDeclaration(n)) {
      const c = n.importClause, b = c?.namedBindings;
      visit(c?.name);
      if (b && ts.isNamedImports(b))
        for (const k of b.elements)
          visit(k.name);
      else
        visit(b?.name);
    }
    else if (ts.isVariableStatement(n)) {
      for (const dec of n.declarationList.declarations)
        visit(dec.name);
    }
    else
      visit(n.name);
  }
  return found;
}
function imported(file, id) {
  const n = single(names(file, id));
  if (!n || !ts.isImportSpecifier(n) || n.propertyName || n.isTypeOnly || n.parent.parent.isTypeOnly)
    return null;
  return n.parent.parent.parent.moduleSpecifier.text;
}
function routeName(f, d) {
  const id = d.expression.text;
  const n = single(names(f, id));
  return n && ts.isImportSpecifier(n) && n.parent.parent.parent.moduleSpecifier.text === '@nestjs/common' ? n.propertyName?.text || id : id;
}
function overlap(x, y) {
  if (!x.path || !y.path || x.verb !== y.verb && x.verb !== 'All' && y.verb !== 'All')
    return false;
  const a = x.path.split('/'), b = y.path.split('/');
  return a.length === b.length && a.every((s, i) => s === b[i] || s.startsWith(':') || b[i].startsWith(':'));
}
// Resolve only the selected src convention and direct relative imports.
function dto(files, src, type, root) {
  const mod = imported(src, type);
  if (!mod || !/^(?:src\/dtos\/|\.\.?\/(?:\.\.\/)*dtos\/)[\w.-]+\.dto(?:\.js)?$/.test(mod))
    return null;
  const file = mod.startsWith('src/') ? root + mod.slice(3) : path.join(path.dirname(src.fileName), mod);
  if (!file.startsWith(root + '/dtos/'))
    return null;
  const f = files.get(file.replace(/\.js$/, '') + '.ts');
  if (!f)
    return null;
  const cls = single(f.statements.filter(n => ts.isClassDeclaration(n) && n.name?.text === type));
  if (!cls || cls.typeParameters || single(names(f, type)) !== cls || cls.modifiers?.some(n => n.kind !== ts.SyntaxKind.ExportKeyword) || !cls.modifiers?.some(n => n.kind === ts.SyntaxKind.ExportKeyword))
    return null;
  let nodes = cls.members;
  if (cls.heritageClauses) {
    const base = single(cls.heritageClauses);
    const call = base && single(base.types)?.expression;
    if (!call || base.token !== ts.SyntaxKind.ExtendsKeyword || cls.members.length || !ts.isCallExpression(call) || call.expression.getText() !== 'createZodDto' || imported(f, 'createZodDto') !== '@immich/nestjs-standard-schema/zod')
      return null;
    const arg = single(call.arguments);
    if (!arg || !ts.isObjectLiteralExpression(arg) || !arg.properties.every(ts.isPropertyAssignment))
      return null;
    nodes = arg.properties;
  }
  else if (!nodes.every(n => ts.isPropertyDeclaration(n) && !n.modifiers?.some(m => [ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.StaticKeyword].includes(m.kind))))
    return null;
  if (nodes.length > 256 || !nodes.length || nodes.some(n => !ts.isIdentifier(n.name)))
    return null;
  const fields = nodes.map(n => ({ name: n.name.text, line: line(n.name) }));
  if (fields.some(x => x.name.length > 120) || new Set(fields.map(t => t.name)).size !== fields.length)
    return null;
  return { file: f.fileName, line: line(cls.name), type, fields };
}
function route(dec) {
  if (!dec || dec.getWidth() > 256 || dec.arguments.length > 1)
    return null;
  if (!dec.arguments.length)
    return '';
  const arg = dec.arguments[0];
  return ts.isStringLiteral(arg) && /^[\w/:-]*$/.test(arg.text) ? arg.text : null;
}
function scan(sources, root) {
  const files = new Map();
  for (const [file, text] of sources) {
    const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    if (ast.parseDiagnostics.length)
      throw Error();
    files.set(file, ast);
  }
  const rows = [];
  for (const [path, f] of files) {
    if (!path.startsWith(root + '/controllers/') || !path.endsWith('.controller.ts'))
      continue;
    for (const c of f.statements.filter(ts.isClassDeclaration)) {
      const controller = single(decorated(c).filter(d => routeName(f,d) === 'Controller'));
      const base = controller?.expression.text === 'Controller' ? route(controller) : null;
      for (const m of c.members.filter(ts.isMethodDeclaration)) {
        const candidates = decorated(m).filter(d => /^(Post|Put|Patch|Delete|Get|All|Head|Options)$/.test(routeName(f, d)));
        if (!candidates.some(x => /^(Post|Put|Patch|Delete|All)$/.test(routeName(f, x))))
          continue;
        const r = { file: path, line: line(m.name), method: ts.isIdentifier(m.name) ? m.name.text : '(computed)' };
        if (rows.length >= 1000)
          throw Error();
        rows.push(r);
        const d = single(candidates), suffix = route(d);
        if (base === null || suffix === null) {
          r.gap = 'unresolved route';
          continue;
        }
        r.verb = routeName(f, d);
        r.path = '/' + [base, suffix].flatMap(x => x.split('/')).filter(Boolean).join('/');
        r.key = r.verb.toUpperCase() + ' ' + r.path;
        if (c.heritageClauses || c.typeParameters || m.typeParameters || !m.body || !ts.isIdentifier(m.name) ||
            m.modifiers?.some(k => k.kind === ts.SyntaxKind.StaticKeyword) ||
            decorated(m).length !== (ts.getDecorators(m) || []).length || r.verb === 'All' ||
            [d.expression.text, 'Controller'].some(n => imported(f, n) !== '@nestjs/common')) {
          r.gap = 'ambiguous declaration';
          continue;
        }
        const bindings = m.parameters.filter(x => decorated(x).some(v => routeName(f, v) === 'Body'));
        const body = single(bindings);
        if (!body) {
          r.gap = 'no unique body';
          continue;
        }
        if (!ts.isIdentifier(body.name) || ts.getDecorators(body)?.length !== 1 ||
            imported(f, 'Body') !== '@nestjs/common' || !body.type || !ts.isTypeReferenceNode(body.type) ||
            body.type.typeArguments || !ts.isIdentifier(body.type.typeName) ||
            single(decorated(body).filter(v => v.expression.text === 'Body'))?.arguments.length !== 0) {
          r.gap = 'unsupported body';
          continue;
        }
        r.dto = dto(files, f, body.type.typeName.text, root);
        if (!r.dto)
          r.gap = 'unresolved DTO';
      }
    }
  }
  for (const r of rows)
    if (r.key && rows.some(x => x !== r && overlap(x, r)))
      r.gap = 'overlapping routes';
  return rows;
}
function compare(baseline, current, root) {
  const before = scan(baseline, root), after = scan(current, root);
  const changes = [], gaps = [];
  let compared = 0;
  const gap = (side, r) => gaps.push({ side, key: r.key || r.method, file: r.file, line: r.line, reason: r.gap || 'no unique matching handler on the other revision' });
  const difference = (a, b) => {
    const names = new Set(b.dto.fields.map(x => x.name));
    return a.dto.fields.filter(f => !names.has(f.name));
  };
  const cite = r => ({ file: r.file, line: r.line, type: r.dto.type, dto: r.dto.file, dtoLine: r.dto.line });
  const matched = new Set();
  for (const b of before) {
    const h = !b.gap && after.find(x => !x.gap && x.key === b.key && x.method === b.method);
    if (!h) {
      gap('Baseline', b);
      continue;
    }
    matched.add(h);
    compared++;
    const added = difference(h, b), removed = difference(b, h);
    if (added.length || removed.length)
      changes.push({ key: b.key, method: b.method, before: cite(b), after: cite(h), added, removed });
  }
  for (const h of after)
    if (!matched.has(h))
      gap('Current', h);
  const report = { compared, changes, gaps };
  if (Buffer.byteLength(JSON.stringify(report)) > 2097152)
    throw Error();
  return report;
}
module.exports = { compare };
