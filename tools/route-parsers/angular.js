'use strict';
// Syntactic candidates only. No project resolution, type checking or generated code.
const ts = require('./node_modules/typescript');
const path = require('node:path').posix;

function parse({file,text}) {
  const f = ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);
  if (f.parseDiagnostics.length) throw Error();
  return f;
}

function collect(f,test) {
  const out = [];
  function visit(n) {
    if (test(n)) out.push(n);
    ts.forEachChild(n,visit);
  }
  visit(f);
  return out;
}

function only(rows) { return rows.length === 1 ? rows[0] : null; }

function hasImport(f,name,source) {
  return !!only(f.statements.filter(n=>ts.isImportDeclaration(n) && !n.importClause?.isTypeOnly &&
    n.importClause?.namedBindings && ts.isNamedImports(n.importClause.namedBindings) &&
    n.importClause.namedBindings.elements.some(e=>!e.isTypeOnly && !e.propertyName && e.name.text === name) &&
    (source.startsWith('@') ? n.moduleSpecifier.text === source :
      n.moduleSpecifier.text.startsWith('.') && path.join(path.dirname(f.fileName),n.moduleSpecifier.text) === source)));
}

function stable(f,allowed) {
  // Do not follow locally shadowed bindings, mutations or computed writes.
  return !collect(f,n=>{
    if (ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n) ||
        ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) {
      return n !== allowed && ['environment','HttpClient','inject'].includes(n.name?.text);
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      if (n.left.getText() === 'this.handlerError') return false;
      const fn = ts.findAncestor(n,ts.isMethodDeclaration);
      return !(ts.isIdentifier(n.left) && fn?.body?.statements.some(s=>ts.isVariableStatement(s) &&
        (s.declarationList.flags & ts.NodeFlags.Let) && s.declarationList.declarations.some(d=>d.name.getText() === n.left.text)));
    }
    return ts.isDeleteExpression(n) || ts.isPostfixUnaryExpression(n) ||
      (ts.isPrefixUnaryExpression(n) && [ts.SyntaxKind.PlusPlusToken,ts.SyntaxKind.MinusMinusToken].includes(n.operator)) ||
      (ts.isCallExpression(n) && ['Object.assign','Object.defineProperty','Reflect.set'].includes(n.expression.getText()));
  }).length;
}

function baseUrl(files) {
  const f = parse(only(files.filter(s=>s.file === 'src/environments/environment.ts')));
  const env = only(f.statements.filter(ts.isVariableStatement));
  const decl = env && only(env.declarationList.declarations);
  if (!stable(f,decl) || !env?.modifiers?.some(m=>m.kind === ts.SyntaxKind.ExportKeyword) ||
      !(env.declarationList.flags & ts.NodeFlags.Const) || decl?.name.text !== 'environment' ||
      !ts.isObjectLiteralExpression(decl.initializer)) throw Error();
  const props = decl.initializer.properties;
  if (props.some(p=>!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name))) throw Error();
  const v = only(props.filter(p=>p.name.text === 'REST_API_URL'))?.initializer;
  if (!v || !ts.isStringLiteral(v) || !v.text.endsWith('/')) throw Error();
  return v.text.slice(0,-1);
}

function suffix(expr) {
  if (expr && ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      expr.left.getText() === 'environment.REST_API_URL') return expr.right;
}

function endpoint(method,arg) {
  while (ts.isParenthesizedExpression(arg)) arg = arg.expression;
  if (ts.isIdentifier(arg)) {
    const decl = only(collect(method,n=>ts.isVariableDeclaration(n) && n.name.getText() === arg.text));
    if (!decl || !method.body.statements.includes(decl.parent.parent) || decl.end > arg.pos ||
        !(decl.parent.flags & ts.NodeFlags.Const) || method.parameters.some(p=>p.name.getText() === arg.text)) return null;
    const template = suffix(decl.initializer);
    if (!template || !ts.isTemplateExpression(template) || !/^[\w-]+\/$/.test(template.head.text)) return null;
    let route = '/'+template.head.text;
    for (const [i,span] of template.templateSpans.entries()) {
      const value = span.literal.text;
      if (!ts.isIdentifier(span.expression) || !/^\/[\w-]+\/?$/.test(value) ||
          value.endsWith('/') !== (i < template.templateSpans.length-1)) return null;
      route += '{}'+value;
    }
    return route;
  }
  const field = only(method.parent.members.filter(m=>ts.isPropertyDeclaration(m) && m.name.getText() === 'entityUrl'));
  const entity = suffix(field?.initializer);
  if (!entity || !ts.isStringLiteral(entity) || !/^[\w-]+$/.test(entity.text)) return null;
  if (arg.getText() === 'this.entityUrl') return '/'+entity.text;
  if (ts.isBinaryExpression(arg) && arg.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      arg.left.getText() === "this.entityUrl + '/'" && ts.isIdentifier(arg.right) &&
      method.parameters.some(p=>p.name.getText() === arg.right.text)) return '/'+entity.text+'/{}';
  return null;
}

module.exports = function angular(files,rootId,dates) {
  const root = rootId(baseUrl(files));
  return files.filter(s=>s.file.endsWith('.service.ts')).flatMap(source=>{
    const f = parse(source);
    const trusted = hasImport(f,'environment','src/environments/environment') &&
      hasImport(f,'HttpClient','@angular/common/http') && hasImport(f,'inject','@angular/core') && stable(f);
    const calls = collect(f,n=>ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
      n.expression.expression.getText() === 'this.http' && /^(post|put|patch|delete)$/.test(n.expression.name.text));
    if (calls.length > 500) throw Error();
    return calls.map(call=>{
      const method = ts.findAncestor(call,ts.isMethodDeclaration);
      const http = method && only(method.parent.members.filter(m=>ts.isPropertyDeclaration(m) && m.name.getText() === 'http'));
      const direct = method && ts.findAncestor(call,ts.isFunctionLike) === method &&
        method.body.statements.some(s=>ts.isReturnStatement(s) && s.pos <= call.pos && s.end >= call.end);
      const supported = trusted && direct && ts.isClassDeclaration(method.parent) &&
        !method.parent.heritageClauses && !method.modifiers?.some(m=>m.kind === ts.SyntaxKind.StaticKeyword) &&
        call.arguments.length && http?.initializer?.getText() === 'inject(HttpClient)';
      const serviceClass = supported && method.parent.modifiers?.some(m=>m.kind === ts.SyntaxKind.ExportKeyword) ?
        method.parent.name?.text : null;
      return {...(dates && serviceClass ? {dateBody:dates.service(call,method)} : {}),
        root,serviceClass,file:source.file,line:f.getLineAndCharacterOfPosition(call.expression.name.getStart()).line+1,
        verb:call.expression.name.text,method:method?.name.getText().slice(0,120) || 'Unknown',
        path:supported ? endpoint(method,call.arguments[0]) : null};
    });
  });
};
