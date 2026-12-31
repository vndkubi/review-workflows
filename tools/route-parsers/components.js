'use strict';
// Trace a direct component call through its injected receiver and relative
// service import. A matching method name by itself is not a binding.
const ts = require('./node_modules/typescript');
const path = require('node:path').posix;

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
            calls.push({receiver:receiver.getText(),...fields.get(receiver.name.text),file,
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
