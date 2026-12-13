'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write } = require('../helpers');

function commit(dir, changes) {
  for (const [file, body] of Object.entries(changes)) {
    if (body === null) fs.unlinkSync(path.join(dir, file));
    else write(dir, file, body + '\n');
  }
  sh(dir, ['add', '--', ...Object.keys(changes)]);
  sh(dir, ['commit', '-qm', 'fixture']);
  return sh(dir, ['rev-parse', 'HEAD']);
}

function controller(value) {
  return [
    'package example;', '@RestController', '@RequestMapping("/api/cart")',
    'public class CartController {', '    @GetMapping("/total/{id}")',
    '    public int total(String id) {', '        return ' + value + ';', '    }', '}',
  ].join('\n');
}

function fixture(t) {
  const root = tmpDir('skb-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repos = {};
  function repo(name, files, next) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    sh(dir, ['init', '-q', '-b', 'master']);
    const base = commit(dir, files);
    sh(dir, ['tag', 'v1']);
    const head = commit(dir, next);
    repos['example/' + name] = { checkout: dir };
    return { dir, base, head };
  }
  const server = repo('server', {
    'CartController.java': controller(1),
    'Refund.java': 'import jakarta.ws.rs.*;\n@Path("/refund")\nclass Refund {\n @POST\n public void refund() {\n  payments.refund();\n  repository.save(order);\n  events.send("refund.done");\n }\n}',
    'Legacy.java': 'import javax.ws.rs.*;\n@Path("/legacy")\nclass Legacy {\n @GET\n public String get() { return "old"; }\n}',
    'migration.sql': 'CREATE TABLE orders (id bigint primary key, amount decimal);',
    'META-INF/ejb-jar.xml': '<ejb-jar><enterprise-beans/></ejb-jar>',
    'Notification.java': '@MessageDriven\nclass Notification {\n public void onMessage(Message message) { notifyUser(); }\n}',
    'Payment.java': 'class Payment {\n public void refund() { ledger.write(); }\n}',
    'unknown.xyz': 'unrecognized',
  }, { 'CartController.java': controller(2) });
  const client = repo('client', {
    'Web.ts': "fetch('/api/cart/total/1')",
    'Split.ts': "const prefix = '/api/cart';\nfetch(prefix + '/total/1')",
    'Post.ts': "fetch('/api/cart/total/1', {method: 'POST'})",
    'README.md': 'Example /api/cart/total/1',
    'Android.kt': '@GET("/api/cart/total/{id}")\nsuspend fun total(): Int',
    'Old.swift': 'let url = URL(string: "/api/cart/total/1")!\nURLSession.shared.dataTask(with: url)',
    'sdk/Refund.ts': "export const refund = () => axios.post('/refund')",
  }, { 'Old.swift': 'let url = URL(string: "/v2/new/1")!\nURLSession.shared.dataTask(with: url)' });
  return { root, repos, server, client };
}

const cartConsumers = ['Android.kt', 'Split.ts', 'Web.ts'];
module.exports = { fixture, commit, controller, cartConsumers };
