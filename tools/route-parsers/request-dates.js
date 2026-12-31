'use strict';
// Optional Business discovery pass. Match syntax, never execute the project or
// infer the date a user entered from the format of the outgoing property.
const ts = require('./node_modules/typescript');

const {ref} = require('./forms');

function constant(statement) {
  if (statement && ts.isVariableStatement(statement)) {
    const list = statement.declarationList;
    if ((list.flags & ts.NodeFlags.Const) && list.declarations.length === 1) return list.declarations[0];
  }
}

// An argument evaluated before the body can mutate it. Reject calls, assignments,
// computed access and other expressions outside this small set.
function plain(n) {
  if (!n) return false;
  if (ts.isIdentifier(n) || ts.isStringLiteral(n) || n.kind === ts.SyntaxKind.ThisKeyword) return true;
  if (ts.isPropertyAccessExpression(n)) return !n.questionDotToken && plain(n.expression);
  if (ts.isBinaryExpression(n)) return n.operatorToken.kind === ts.SyntaxKind.PlusToken && plain(n.left) && plain(n.right);
  return ts.isTemplateExpression(n) && n.templateSpans.every(span=>plain(span.expression));
}

function service(call,method) {
  const params = method.parameters;
  if (call.arguments.length !== 2 || !plain(call.arguments[0]) || !ts.isIdentifier(call.arguments[1]) ||
      call.expression.name.text === 'delete' || call.questionDotToken || call.expression.questionDotToken ||
      params.some(p=>!ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken || p.name.text === 'this') ||
      new Set(params.map(p=>p.name.text)).size !== params.length ||
      method.parent.members.filter(m=>m.name?.getText() === method.name.getText()).length !== 1) return null;
  const index = params.findIndex(p=>p.name.text === call.arguments[1].text);
  if (index < 0) return null;
  const statements = method.body.statements;
  const result = statements.at(-1);
  if (!ts.isReturnStatement(result)) return null;
  const outer = result.expression;
  if (outer !== call && !(outer && ts.isCallExpression(outer) && ts.isPropertyAccessExpression(outer.expression) &&
      outer.expression.name.text === 'pipe' && outer.expression.expression === call)) return null;
  for (const st of statements.slice(0,-1)) {
    const decl = constant(st);
    if (!decl || !ts.isIdentifier(decl.name) || !plain(decl.initializer) ||
        params.some(p=>p.name.text === decl.name.text)) return null;
  }
  if (ref(call).line !== ref(call.arguments[1]).line || ref(method).line !== ref(params[index]).line) return null;
  return {index,count:params.length,refs:[ref(params[index]),ref(call)]};
}

function formattedDate(expr,field) {
  if (!ts.isCallExpression(expr) || expr.questionDotToken || expr.arguments.length !== 1 ||
      !ts.isStringLiteral(expr.arguments[0]) || expr.arguments[0].text !== 'YYYY-MM-DD') return false;
  const access = expr.expression;
  if (!ts.isPropertyAccessExpression(access) || access.questionDotToken || access.name.text !== 'format') return false;
  const wrap = access.expression;
  return ts.isCallExpression(wrap) && !wrap.questionDotToken && wrap.expression.getText() === 'moment' &&
    wrap.arguments.length === 1 && ts.isIdentifier(wrap.arguments[0]) && wrap.arguments[0].text === field;
}

function component(call,imports) {
  const action = ts.findAncestor(call,ts.isFunctionLike);
  if (!action || !ts.isArrowFunction(action) || action.parameters.length || !ts.isBlock(action.body) ||
      imports.get('firstValueFrom') !== 'rxjs' || !call.arguments.every(plain)) return null;
  const form = ts.findAncestor(action,ts.isCallExpression);
  const [read,build,attempt] = action.body.statements;
  const model = constant(read), payload = constant(build);
  if (!model || !model.initializer || ref(model).line !== ref(model.initializer).line || !ts.isObjectBindingPattern(model.name) ||
      !model.name.elements.every(e=>ts.isIdentifier(e.name) && !e.initializer && !e.dotDotDotToken && !e.propertyName) ||
      !/^this\.\w+$/.test(form?.arguments[0]?.getText()) ||
      model.initializer.getText() !== form.arguments[0].getText()+'()' ||
      !payload?.initializer || !ts.isIdentifier(payload.name) || !attempt || !ts.isTryStatement(attempt)) return null;
  const statement = attempt.tryBlock.statements[0];
  if (!statement || !ts.isExpressionStatement(statement) || !ts.isAwaitExpression(statement.expression)) return null;
  const awaited = statement.expression.expression;
  if (!ts.isCallExpression(awaited) || awaited.expression.getText() !== 'firstValueFrom' ||
      awaited.arguments.length !== 1 || awaited.arguments[0] !== call) return null;
  if (call.questionDotToken || call.expression.questionDotToken || awaited.questionDotToken) return null;
  const args = call.arguments.map(a=>a.getText());
  const index = args.indexOf(payload.name.text);
  if (index < 0 || args.lastIndexOf(payload.name.text) !== index || ref(call).line !== ref(call.arguments[index]).line) return null;
  const literal = ts.isAsExpression(payload.initializer) ? payload.initializer.expression : payload.initializer;
  if (!ts.isObjectLiteralExpression(literal)) return null;
  const names = new Set(), dates = [];
  for (const prop of literal.properties) {
    if (!prop.name || !ts.isIdentifier(prop.name) || names.has(prop.name.text)) return null;
    const field = prop.name.text;
    names.add(field);
    if (!ts.isPropertyAssignment(prop) || !/^[a-zA-Z_]\w{0,99}$/.test(field)) continue;
    const expr = prop.initializer;
    if (ref(prop).line !== ref(expr).line || expr.getSourceFile().getLineAndCharacterOfPosition(expr.end).line+1 !== ref(prop).line) continue;
    if (model.name.elements.filter(e=>e.name.text === field).length === 1 &&
        formattedDate(expr,field)) dates.push(prop);
  }
  if (dates.length !== 1) return null;
  const f = call.getSourceFile();
  const bindings = f.statements.filter(n=>ts.isImportDeclaration(n) && n.importClause?.name?.text === 'moment');
  if (bindings.length !== 1 || bindings[0].importClause.isTypeOnly || bindings[0].moduleSpecifier.text !== 'moment') return null;
  function shadow(n) {
    if ((ts.isVariableDeclaration(n) || ts.isBindingElement(n) || ts.isFunctionDeclaration(n) ||
        ts.isClassDeclaration(n) || ts.isParameter(n) || ts.isImportSpecifier(n)) && n.name?.text === 'moment') return true;
    return ts.forEachChild(n,shadow);
  }
  if (shadow(f)) return null;
  return {field:dates[0].name.text,index,count:args.length,refs:[ref(model),ref(dates[0]),ref(call)]};
}

function match(view,call) {
  const a = view?.dateInput, b = call?.dateBody;
  if (!a || !b || a.index !== b.index || a.count !== b.count || view.service !== call.file ||
      view.serviceClass !== call.serviceClass || view.method !== call.method) return null;
  return {field:a.field,refs:[...a.refs,...b.refs]};
}

module.exports = {component,service,match};
