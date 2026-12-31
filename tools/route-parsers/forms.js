'use strict';
// Inspect only the supplied Git blobs. Never load client modules or run patterns.
const ts = require('./node_modules/typescript');
const path = require('node:path').posix;
const angular = '@angular/forms/signals';
const exported = n=>n.modifiers?.some(m=>m.kind === ts.SyntaxKind.ExportKeyword);
const only = items=>items.length === 1 ? items[0] : null;

function namedImports(f) {
  const imports = new Map();
  for (const n of f.statements.filter(ts.isImportDeclaration)) {
    const bindings = n.importClause?.namedBindings;
    if (n.importClause?.isTypeOnly || !bindings || !ts.isNamedImports(bindings)) continue;
    for (const el of bindings.elements) {
      if (el.isTypeOnly || el.propertyName) continue;
      const name = el.name.text;
      imports.set(name,imports.has(name) ? null : n.moduleSpecifier.text);
    }
  }
  return imports;
}

function ref(n) {
  const f = n.getSourceFile();
  return {file:f.fileName,line:f.getLineAndCharacterOfPosition(n.getStart()).line+1};
}

function member(obj,key) {
  if (!obj || !ts.isObjectLiteralExpression(obj) ||
      !obj.properties.every(p=>ts.isPropertyAssignment(p) && ts.isIdentifier(p.name))) return null;
  return only(obj.properties.filter(p=>p.name.text === key))?.initializer;
}

function local(file,source) {
  if (!source?.startsWith('.') || !/^[\w./-]+$/.test(source)) return null;
  return path.join(path.dirname(file),source+'.ts');
}

// A matching helper name alone says nothing about whitespace handling.
function blankCheck(f) {
  if (!f) return null;
  const imports = namedImports(f);
  if (imports.get('validate') !== angular || imports.get('requiredError') !== angular) return null;
  const fn = only(f.statements.filter(n=>ts.isFunctionDeclaration(n) && n.name?.text === 'notBlank'));
  if (!fn || fn.asteriskToken || !exported(fn) || fn.parameters.length !== 1 || fn.parameters[0].name.getText() !== 'path') return null;
  const check = fn.body && only(fn.body.statements);
  return check?.getText() === "validate(path, ({value}) => (value().length > 0 && value().trim() === '' ? requiredError() : undefined));" ?
    ref(check) : null;
}

function inspect(f,name,load) {
  const imports = namedImports(f);
  if (imports.get('schema') !== angular) return null;
  const decl = only(f.statements.filter(n=>ts.isVariableStatement(n) && exported(n) &&
    (n.declarationList.flags & ts.NodeFlags.Const)).flatMap(n=>n.declarationList.declarations).filter(d=>d.name.getText() === name));
  const init = decl?.initializer;
  if (!init || !ts.isCallExpression(init) || init.expression.getText() !== 'schema') return null;
  const fn = only(init.arguments);
  if (!fn || fn.modifiers?.length || !ts.isArrowFunction(fn) || !ts.isBlock(fn.body) || fn.parameters.length !== 1 ||
      !ts.isIdentifier(fn.parameters[0].name) || fn.body.statements.length > 80) return null;
  const root = fn.parameters[0].name.text;
  const field = arg=>arg && ts.isPropertyAccessExpression(arg) && arg.expression.getText() === root &&
    !arg.questionDotToken && arg.name.text.length <= 80 ? arg.name.text : null;
  // Local declarations can shadow a validator. An early exit can bypass
  // subsequent declarations. Keep such schemas outside this simple subset.
  if (fn.body.statements.some(n=>ts.isVariableStatement(n) || ts.isFunctionDeclaration(n) ||
      ts.isClassDeclaration(n) || ts.isReturnStatement(n) || ts.isThrowStatement(n))) return null;
  const rules = [], unknown = [];
  function add(st,loop) {
    const call = ts.isExpressionStatement(st) && st.expression;
    if (!call || !ts.isCallExpression(call) || call.questionDotToken || !ts.isIdentifier(call.expression) ||
        ref(st).line !== f.getLineAndCharacterOfPosition(st.end).line+1) return false;
    const op = call.expression.text, [arg,value] = call.arguments;
    const fields = loop ? (arg?.getText() === loop.variable ? loop.fields : []) : [field(arg)];
    if (!fields.length || !fields[0] || op === root || op === loop?.variable) return false;
    let label, helper;
    if (imports.get(op) === angular) {
      if (op === 'required' && call.arguments.length === 1) label = 'Required';
      if (call.arguments.length === 2 && ts.isNumericLiteral(value) && /^\d{1,8}$/.test(value.getText())) {
        if (op === 'minLength') label = 'Minimum length '+value.text;
        if (op === 'maxLength') label = 'Maximum length '+value.text;
      }
      if (op === 'pattern' && call.arguments.length === 2 && value.getText() === '/^[0-9]*$/') label = 'Digits 0–9 only';
    } else if (op === 'notBlank' && call.arguments.length === 1) {
      helper = blankCheck(load(local(f.fileName,imports.get(op))));
      if (helper) label = 'No whitespace-only value';
    }
    if (!label) return false;
    const bound = op === 'minLength' || op === 'maxLength' ? {bound:op,limit:Number(value.text)} : {};
    for (const key of fields) rules.push({...ref(st),field:key,label,...bound,binding:loop?.binding,helper});
    return true;
  }
  for (const st of fn.body.statements) {
    if (ts.isForOfStatement(st) && !st.awaitModifier && ts.isBlock(st.statement) &&
        ts.isVariableDeclarationList(st.initializer) && (st.initializer.flags & ts.NodeFlags.Const) &&
        ts.isArrayLiteralExpression(st.expression) && st.expression.elements.length <= 12 &&
        ref(st).line === f.getLineAndCharacterOfPosition(st.expression.end).line+1) {
      const variable = only(st.initializer.declarations)?.name;
      const fields = st.expression.elements.map(field);
      if (variable && ts.isIdentifier(variable) && fields.length && fields.every(Boolean) &&
          new Set(fields).size === fields.length && st.statement.statements.length <= 12) {
        for (const inner of st.statement.statements) {
          if (!add(inner,{variable:variable.text,fields,binding:ref(st)})) unknown.push(ref(inner));
        }
        continue;
      }
    }
    if (!add(st)) unknown.push(ref(st));
  }
  return rules.length+unknown.length <= 100 ? {schema:ref(decl),rules,unknown} : null;
}

function formLookup(files) {
  const inputs = new Map(files.map(row=>[row.file,row.text]));
  const parsed = new Map(), cache = new Map();
  function load(file) {
    if (!inputs.has(file)) return null;
    if (!parsed.has(file)) {
      const f = ts.createSourceFile(file,inputs.get(file),ts.ScriptTarget.Latest,true);
      parsed.set(file,f.parseDiagnostics.length ? null : f);
    }
    return parsed.get(file);
  }
  return (call,imports)=>{
    if (imports.get('form') !== angular) return null;
    const action = ts.findAncestor(call,ts.isFunctionLike);
    if (!action || !ts.isArrowFunction(action)) return null;
    const form = ts.findAncestor(action,ts.isCallExpression);
    if (!form || form.expression.getText() !== 'form' || form.arguments.length !== 3 ||
        !ts.isPropertyDeclaration(form.parent) || member(member(form.arguments[2],'submission'),'action') !== action) return null;
    const id = form.arguments[1];
    if (!ts.isIdentifier(id) || !ts.isClassDeclaration(form.parent.parent) || !ts.isSourceFile(form.parent.parent.parent)) return null;
    const file = local(call.getSourceFile().fileName,imports.get(id.text));
    const f = load(file);
    if (!f) return null;
    const key = file+'#'+id.text;
    if (!cache.has(key)) cache.set(key,inspect(f,id.text,load));
    const info = cache.get(key);
    return info ? {...info,form:ref(form),argument:ref(id)} : null;
  };
}
module.exports = {formLookup,namedImports,ref};
