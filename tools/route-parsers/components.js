'use strict';
// Trace a direct component call through its injected receiver and relative
// service import. A matching method name by itself is not a binding.
const ts = require('./node_modules/typescript');
const path = require('node:path').posix;

// The call node is the anchor. Only describe straight-line source statements,
// never infer which HTTP status or user action reaches them.
function continuations(call,cls,imports,f) {
  const line = pos=>f.getLineAndCharacterOfPosition(pos).line+1;
  function direct(n) {
    return ts.isCallExpression(n) && !n.questionDotToken &&
      /^this\.\w+(?:\.\w+)?$/.test(n.expression.getText()) && line(n.getStart()) === line(n.end);
  }
  function actions(body) {
    if (!ts.isBlock(body)) return direct(body) ? [body] : [];
    return statements(body.statements);
  }
  function statements(list) {
    return list.length <= 6 && list.every(s=>ts.isExpressionStatement(s) && direct(s.expression)) ?
      list.map(s=>s.expression) : [];
  }
  function locations(calls) {
    const lines = [];
    for (const c of calls) {
      lines.push(line(c.getStart()));
      const helpers = cls.members.filter(m=>ts.isMethodDeclaration(m) && 'this.'+m.name.getText() === c.expression.getText());
      const body = helpers.length === 1 && helpers[0].body;
      if (!body || body.statements.length !== 1) continue;
      const [nav] = actions(body);
      if (nav?.expression.getText() === 'this.router.navigate') lines.push(line(nav.getStart()));
    }
    return lines;
  }
  let next, error, kind;
  const parent = call.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name.text === 'subscribe' && !parent.questionDotToken) {
    const sub = parent.parent;
    if (!ts.isCallExpression(sub) || sub.questionDotToken || sub.arguments.length !== 1 ||
        !ts.isObjectLiteralExpression(sub.arguments[0])) return null;
    const props = sub.arguments[0].properties;
    if (props.length !== 2 || !props.every(p=>ts.isPropertyAssignment(p) && ts.isArrowFunction(p.initializer))) return null;
    const callback = name=>props.find(p=>p.name.getText() === name)?.initializer.body;
    if (!callback('next') || !callback('error')) return null;
    next = actions(callback('next'));
    error = actions(callback('error'));
    kind = 'subscribe';
  } else {
    if (!ts.isCallExpression(parent) || parent.arguments.length !== 1 || parent.arguments[0] !== call ||
        parent.expression.getText() !== 'firstValueFrom' || imports.get('firstValueFrom') !== 'rxjs' ||
        !ts.isAwaitExpression(parent.parent)) return null;
    let statement = parent.parent.parent;
    if (ts.isVariableDeclaration(statement) && ts.isVariableDeclarationList(statement.parent) &&
        statement.parent.declarations.length === 1) statement = statement.parent.parent;
    if (!ts.isExpressionStatement(statement) && !ts.isVariableStatement(statement)) return null;
    const block = statement.parent;
    if (!ts.isBlock(block) || block.statements[0] !== statement) return null;
    const attempt = block.parent;
    if (!ts.isTryStatement(attempt) || attempt.tryBlock !== block || !attempt.catchClause || attempt.finallyBlock) return null;
    next = statements(block.statements.slice(1));
    error = actions(attempt.catchClause.block);
    kind = 'await';
  }
  if (!next.length || !error.length) return null;
  const result = {kind,next:locations(next),error:locations(error)};
  const all = [line(call.getStart()),...result.next,...result.error];
  return new Set(all).size === all.length ? result : null;
}

module.exports = function callers(files) {
  const edges = [];
  for (const {file,text} of files) {
    const f = ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);
    if (f.parseDiagnostics.length) throw Error();
    const imports = new Map();
    for (const n of f.statements.filter(ts.isImportDeclaration)) {
      const bindings = n.importClause?.namedBindings;
      if (!bindings || n.importClause.isTypeOnly || !ts.isNamedImports(bindings)) continue;
      for (const el of bindings.elements) {
        if (el.isTypeOnly || el.propertyName) continue;
        const name = el.name.text;
        imports.set(name,imports.has(name) ? null : n.moduleSpecifier.text);
      }
    }
    if (imports.get('inject') !== '@angular/core') continue;
    for (const cls of f.statements.filter(ts.isClassDeclaration)) {
      const fields = new Map(), calls = [], changed = new Set();
      for (const field of cls.members.filter(ts.isPropertyDeclaration)) {
        const init = field.initializer;
        if (!init || !ts.isCallExpression(init) || init.expression.getText() !== 'inject' || init.arguments.length !== 1) continue;
        const source = imports.get(init.arguments[0].getText());
        if (!source?.startsWith('.') || !source.endsWith('.service')) continue;
        const name = field.name.getText();
        fields.set(name,fields.has(name) ? null : {
          service:path.join(path.dirname(file),source+'.ts'),serviceClass:init.arguments[0].getText()});
      }
      function visit(n) {
        if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) changed.add(n.left.getText());
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
          const receiver = n.expression.expression;
          if (ts.isPropertyAccessExpression(receiver) && receiver.expression.kind === ts.SyntaxKind.ThisKeyword &&
              ts.findAncestor(n,ts.isClassDeclaration) === cls) {
            calls.push({branches:fields.has(receiver.name.text) ? continuations(n,cls,imports,f) : null,
              receiver:receiver.getText(),...fields.get(receiver.name.text),file,
              method:n.expression.name.text,line:f.getLineAndCharacterOfPosition(n.expression.name.getStart()).line+1});
          }
        }
        ts.forEachChild(n,visit);
      }
      visit(cls);
      for (const row of calls) if (row.service && !changed.has(row.receiver)) edges.push(row);
    }
  }
  return edges;
};
