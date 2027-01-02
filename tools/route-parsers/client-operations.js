'use strict';
// Optional syntax-only analysis. Never load a reviewed package or native Dart bindings.
const ts = require('./node_modules/typescript');
const path = require('node:path');
function parse(s) {
  const f = ts.createSourceFile('file.ts', s, ts.ScriptTarget.Latest, true);
  if (f.parseDiagnostics.length) throw Error();
  return f;
}
const line = (n) => n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1;
const only = (xs) => (xs.length === 1 ? xs[0] : null);
function imports(f, source) {
  const names = new Set();
  for (const n of f.statements)
    if (
      ts.isImportDeclaration(n) &&
      n.moduleSpecifier.text === source &&
      n.importClause &&
      !n.importClause.isTypeOnly
    ) {
      const b = n.importClause.namedBindings;
      if (b && ts.isNamedImports(b))
        for (const el of b.elements) if (!el.isTypeOnly && !el.propertyName) names.add(el.name.text);
    }

  const counts = new Map();
  function scan(n) {
    if (ts.isIdentifier(n) && ts.isDeclarationName(n) && names.has(n.text))
      counts.set(n.text, (counts.get(n.text) || 0) + 1);
    ts.forEachChild(n, scan);
  }
  scan(f);
  for (const id of names) if (counts.get(id) !== 1) names.delete(id);
  return names;
}
function web(s, moduleName, helperName) {
  const f = parse(s),
    sdk = imports(f, moduleName),
    uses = [];
  // Suppress even a possible shadow in another scope. Missing calls remain gaps.
  const shadowed = new Set();
  function mark(n) {
    if (
      (ts.isBindingElement(n) ||
        ts.isVariableDeclaration(n) ||
        ts.isParameter(n) ||
        ts.isFunctionDeclaration(n) ||
        ts.isClassDeclaration(n)) &&
      n.name &&
      ts.isIdentifier(n.name)
    )
      shadowed.add(n.name.text);
    ts.forEachChild(n, mark);
  }
  mark(f);
  for (const local of shadowed) sdk.delete(local);
  const helper = helperName && !shadowed.has('asMutation') && imports(f, helperName).has('asMutation');
  function walk(n) {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const id = n.expression.text;
      const fn = helper && id === 'asMutation' ? n.arguments[0] : n.expression;
      if (fn && ts.isIdentifier(fn) && sdk.has(fn.text)) uses.push({ id: fn.text, line: line(fn) });
    }
    ts.forEachChild(n, walk);
  }
  walk(f);
  return uses;
}
function routeKey(f, node, source, enumModule) {
  if (
    !source ||
    !ts.isPropertyAccessExpression(node) ||
    !ts.isIdentifier(node.expression) ||
    node.expression.text !== 'RouteKey'
  )
    return null;
  if (!imports(f, enumModule).has('RouteKey')) return null;
  const e = only(source.statements.filter((t) => ts.isEnumDeclaration(t) && t.name.text === 'RouteKey'));
  if (!e || !e.modifiers?.some((t) => t.kind === ts.SyntaxKind.ExportKeyword)) return null;
  const m = only(e.members.filter((t) => t.name.getText() === node.name.text));
  if (!m?.initializer || !ts.isStringLiteral(m.initializer) || !/^[a-z-]+$/.test(m.initializer.text))
    return null;
  return { route: m.initializer.text, line: line(m) };
}
function server(s, source, enumModule) {
  const f = parse(s),
    nest = imports(f, '@nestjs/common'),
    uses = [];
  const decorators = (n) =>
    (ts.getDecorators(n) || [])
      .map((z) => z.expression)
      .filter((z) => ts.isCallExpression(z) && ts.isIdentifier(z.expression) && nest.has(z.expression.text));
  function path(c) {
    if (!c.arguments.length) return '';
    if (c.arguments.length === 1 && ts.isStringLiteral(c.arguments[0])) return c.arguments[0].text;
    return null;
  }
  for (const cls of f.statements.filter(ts.isClassDeclaration)) {
    const base = only(decorators(cls).filter((z) => z.expression.text === 'Controller'));
    if (!base) continue;
    const en = base.arguments.length === 1 ? routeKey(f, base.arguments[0], source, enumModule) : null;
    const prefix = path(base) || en?.route;
    if (!prefix) continue;
    for (const m of cls.members.filter(ts.isMethodDeclaration)) {
      if (
        !m.body ||
        !ts.isIdentifier(m.name) ||
        m.modifiers?.some((t) => t.kind === ts.SyntaxKind.StaticKeyword)
      )
        continue;
      const verb = only(
        decorators(m).filter((z) => /^(Post|Patch|Put|Delete|Get|All|Head|Options)$/.test(z.expression.text)),
      );
      if (!verb || path(verb) == null) continue;
      const route =
        '/' +
        [prefix, path(verb)]
          .filter(Boolean)
          .join('/')
          .replace(/:(\w+)/g, '{$1}');
      uses.push({
        enumLine: en?.line,
        route,
        verb: verb.expression.text.toLowerCase(),
        id: m.name.getText(),
        line: line(m.name),
        decorator: line(verb),
      });
    }
  }
  return uses;
}
function mobile(parser, s, moduleName) {
  const tree = parser.parse(s),
    root = tree.rootNode;
  try {
    if (root.hasError || root.descendantsOfType('class_definition').length !== 1) return [];
    const imp = root.descendantsOfType('import_specification').filter((x) => {
      const spec = /^import '([^']+)'(?: hide [A-Za-z]\w*)?;$/.exec(x.text);
      return spec && spec[1] === moduleName;
    });
    if (imp.length !== 1) return [];
    const cls = root.descendantsOfType('class_definition')[0],
      body = cls.childForFieldName('body'),
      calls = [];
    const all = root.descendantsOfType(['identifier', 'type_identifier']);
    if (root.namedChildren.some((x) => /^part\b/.test(x.text))) return [];
    for (const decl of body.namedChildren.filter((n) => n.type === 'declaration')) {
      const m = /^final\s+([A-Za-z]\w*)Api\s+(_\w+)\s*;?$/.exec(decl.text);
      if (!m) continue;
      const [, tag, name] = m;
      if (imp[0].text.includes(' hide ' + tag + 'Api;')) continue;
      if (all.filter((x) => x.text === tag + 'Api').length !== 1) continue;
      const refs = all.filter((x) => x.text === name),
        local = [];
      let ctor = 0,
        fields = 0,
        invalid = false;
      for (const n of refs) {
        if (n.startIndex < decl.endIndex && n.startIndex >= decl.startIndex) {
          fields++;
          continue;
        }
        if (n.parent.type === 'constructor_param' && n.parent.text === 'this.' + name) {
          ctor++;
          continue;
        }
        const f = n.parent,
          call = f.parent;
        if (
          f.type !== 'unconditional_assignable_selector' ||
          call.type !== 'method_invocation' ||
          call.childForFieldName('function')?.id !== f.id ||
          f.namedChild(0)?.id !== n.id ||
          f.namedChild(2)?.type !== 'identifier' ||
          f.text !== name + '.' + f.namedChild(2).text ||
          n.startIndex < body.startIndex ||
          n.endIndex > body.endIndex
        ) {
          invalid = true;
          break;
        }
        const method = f.namedChild(2);
        local.push({ id: method.text, tag, line: method.startPosition.row + 1 });
      }
      if (fields === 1 && ctor === 1 && !invalid) calls.push(...local);
    }
    return calls;
  } finally {
    tree.delete();
  }
}

// Locate the actual property in paths, never a lookalike in an example or description.
function contract(s, prefix) {
  const {doc, ast, props, paths} = require('./openapi-json').parse(s);
  const rows = [],
    counts = new Map();
  for (const [route, item] of paths) {
    const fields = props.get(item);
    if (!fields || fields.has('$ref')) throw Error();
    for (const [verb, op] of fields) {
      if (!/^(get|post|put|patch|delete|head|options|trace)$/.test(verb)) continue;
      const key = props.get(op)?.get('operationId');
      const id = key && ts.isStringLiteral(key) && /^[a-zA-Z_]\w{0,150}$/.test(key.text) ? key.text : null;
      if (id) counts.set(id, (counts.get(id) || 0) + 1);
      if (
        !(route === prefix || route.startsWith(prefix + '/')) ||
        !['post', 'put', 'patch', 'delete'].includes(verb)
      )
        continue;
      if (route.length > 300 || /[\x00-\x1f\x7f]/.test(route) || rows.length >= 200) throw Error();
      const tags = doc.paths[route][verb]?.tags;
      const api = ast.getLineAndCharacterOfPosition((key || op).getStart(ast)).line + 1;
      rows.push({ route, verb, id, api, tags: Array.isArray(tags) ? tags : [] });
    }
  }
  return rows.map((row) => ({ ...row, unique: counts.get(row.id) === 1 }));
}

async function withDart(run) {
  const { Parser, Language } = require('./node_modules/web-tree-sitter/web-tree-sitter.cjs');
  await Parser.init();
  const language = await Language.load(
    path.join(__dirname, 'node_modules/tree-sitter-dart-orchard/tree-sitter-dart_orchard.wasm'),
  );
  const parser = new Parser();
  try {
    parser.setLanguage(language);
    return run(parser);
  } finally {
    parser.delete();
  }
}
function dartCalls(files, options) {
  return withDart(parser=>mobile(parser, files.mobile, options.dart));
}

// Suggestions only. The reviewer must check the helper module and select a file.
async function search({sources, api, o}) {
  const op = only(contract(api, o.prefix).filter(r => r.unique && r.id === o.id));
  if (!op) throw Error();
  const scan = parser => {
    const sites = [];
    let mentions = 0;
    for (const [file, text] of sources) {
      if (!text.includes(o.id)) continue;
      mentions++;
      let calls, helper = '';
      if (parser) {
        calls = mobile(parser, text, o.dart).filter(c => op.tags.includes(c.tag));
      } else {
        const modules = parse(text).statements.filter(n => {
          if (!ts.isImportDeclaration(n) || n.importClause?.isTypeOnly) return false;
          const b = n.importClause?.namedBindings;
          return b && ts.isNamedImports(b) &&
            b.elements.some(e => !e.isTypeOnly && !e.propertyName && e.name.text === 'asMutation');
        });
        const name = only(modules)?.moduleSpecifier.text;
        if (name && name.length <= 240 && /^[\w@#./-]+$/.test(name)) helper = name;
        calls = web(text, o.sdk, helper);
      }
      for (const {id,line} of calls) {
        if (id !== o.id) continue;
        if (sites.length >= 100) throw Error();
        sites.push({file,line,helper});
      }
    }
    return {files:sources.size,mentions,sites};
  };
  return o.role === 'mobile' ? withDart(scan) : scan(null);
}
async function analyze(files, options) {
  const ops = contract(files.api, options.prefix);
  const handlers = server(files.server, files.enums ? parse(files.enums) : null, options.enumModule);
  const clients = options.client === 'mobile' ? null : web(files.web, options.sdk, options.helper);
  const calls = options.client === 'web' ? null : await dartCalls(files, options);
  return ops.map(({ id, verb, route, api, unique, tags }) => {
    const handler = only(handlers.filter((v) => v.verb === verb && v.route === route));
    const linked = unique && handler && handler.id === id;
    const sites = (xs) => (unique ? xs.filter((v) => v.id === id).map((v) => v.line) : []);
    const web = clients && sites(clients),
      mobile = calls && sites(calls.filter((x) => tags.includes(x.tag)));
    if (web?.length > 100 || mobile?.length > 100) throw Error();
    return {
      id,
      verb,
      route,
      api,
      unique,
      web,
      mobile,
      server: linked ? handler.line : null,
      decorator: linked ? handler.decorator : null,
      enumLine: linked ? handler.enumLine : undefined,
    };
  });
}
module.exports = { analyze, search };
