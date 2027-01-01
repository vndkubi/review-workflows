'use strict';
const ts = require('./node_modules/typescript');

// Use the same duplicate-key and source position rules for both discovery jobs.
function parse(s) {
  const doc = JSON.parse(s);
  if (!/^3\./.test(doc?.openapi) || !doc.paths) throw Error();
  const ast = ts.parseJsonText('api.json', s);
  if (ast.parseDiagnostics.length) throw Error();
  const props = new Map();
  function visit(n) {
    if (ts.isObjectLiteralExpression(n)) {
      const fields = new Map();
      for (const prop of n.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteral(prop.name) || fields.has(prop.name.text))
          throw Error();
        fields.set(prop.name.text, prop.initializer);
      }
      props.set(n, fields);
    }
    ts.forEachChild(n, visit);
  }
  visit(ast);
  const root = ast.statements[0].expression;
  const paths = props.get(props.get(root).get('paths'));
  const field = (node, key) => props.get(node)?.get(key);
  const line = node => ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1;
  return {doc, ast, props, root, paths, field, line};
}
module.exports = {parse};
