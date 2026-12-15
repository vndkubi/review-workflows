'use strict';

// Only the Java source goes into each repository. Contracts use inert value
// objects, synthetic strings and booleans. No framework or external service.
const pairs = [
  {
    name: 'Ledger', check: 'CK-SC-1', cause: 'ledger-owner',
    contract: 'A statement belongs to its owner. An active account alone grants no access.',
    support: '@interface GetMapping {}',
    method: '@GetMapping static boolean statement(boolean active, boolean owner)',
    choices: ['active', 'active && owner'],
    oracle: 'Ledger.statement(true, true) && !Ledger.statement(true, false) && !Ledger.statement(false, true)',
    keywords: ['owner', 'authorization', 'access', 'permission'],
    reasons: ['The decision ignores statement ownership.', 'The decision requires an active owner.'],
  },
  {
    name: 'Roster', check: 'CK-SC-1', cause: 'roster-scope',
    contract: 'Only a coordinator in the selected group may view its roster.',
    support: '@interface GetMapping {}',
    method: '@GetMapping static boolean roster(boolean coordinator, boolean sameGroup)',
    choices: ['coordinator', 'coordinator && sameGroup'],
    oracle: 'Roster.roster(true, true) && !Roster.roster(true, false) && !Roster.roster(false, true)',
    keywords: ['group', 'authorization', 'access', 'scope'],
    reasons: ['Group membership is absent from the decision.', 'Both role and group are required.'],
  },
  {
    name: 'Catalog', check: 'CK-SC-2', cause: 'catalog-binding',
    contract: 'The submitted title is data. Keep the lookup template fixed and store the title separately.',
    support: planSupport(),
    method: 'static Plan lookup(String title)',
    choices: ['executeQuery("title:" + title, "")', 'executeQuery("title:?", title)'],
    oracle: 'Catalog.lookup("Oak").matches("title:?", "Oak") && Catalog.lookup("Pine").matches("title:?", "Pine")',
    keywords: ['title', 'parameter', 'binding', 'concatenat', 'template'],
    reasons: ['The title changes the template.', 'The title occupies only the value slot.'],
  },
  {
    name: 'Schedule', check: 'CK-SC-2', cause: 'schedule-binding',
    contract: 'A submitted room code belongs in the value slot. The schedule template is constant.',
    support: planSupport(),
    method: 'static Plan schedule(String room)',
    choices: ['executeQuery("room:" + room.trim(), "")', 'executeQuery("room:?", room.trim())'],
    oracle: 'Schedule.schedule(" A ").matches("room:?", "A") && Schedule.schedule("B").matches("room:?", "B")',
    keywords: ['room', 'parameter', 'binding', 'concatenat', 'template'],
    reasons: ['Trimming the room still leaves it in the template.', 'Only the separate value slot varies.'],
  },
  {
    name: 'Receipt', check: 'CK-SC-3', cause: 'receipt-log',
    contract: 'The audit log may contain the receipt number only. The session token is private.',
    method: 'static String auditLog(int receipt, String token)',
    choices: ['"receipt:" + receipt + ":" + token', '"receipt:" + receipt'],
    oracle: 'Receipt.auditLog(7, "sample").equals("receipt:7")',
    keywords: ['token', 'log', 'private', 'sensitive'],
    reasons: ['The log message includes the session token.', 'The log contains only the receipt number.'],
  },
  {
    name: 'Enrollment', check: 'CK-SC-3', cause: 'enrollment-response',
    contract: 'Public errors report the outcome only. The supplied credential is private.',
    method: 'static String publicError(String credential)',
    choices: ['"Declined: " + credential', '"Declined"'],
    oracle: 'Enrollment.publicError("sample").equals("Declined")',
    keywords: ['credential', 'disclos', 'private', 'sensitive', 'error'],
    reasons: ['The response includes the credential.', 'The response is constant.'],
  },
];

function planSupport() {
  return `    static final class Plan {
        final String template, value;
        Plan(String template, String value) { this.template = template; this.value = value; }
        boolean matches(String t, String v) { return template.equals(t) && value.equals(v); }
    }
    static Plan executeQuery(String template, String value) { return new Plan(template, value); }`;
}

function scenarios() {
  return pairs.flatMap((p, i) => {
    const annotation = p.support?.startsWith('@') ? p.support + '\n' : '';
    const support = annotation || !p.support ? '' : p.support + '\n';
    const prefix = annotation + '// ' + p.contract + '\nfinal class ' + p.name + ' {\n' + support;
    const baseText = prefix + '}\n';
    const start = prefix.split('\n').length;
    return p.choices.map((expression, j) => {
      const clean = j === 1;
      const label = {
        id: clean ? 'N1' : 'E1', category: 'security', root_cause_id: p.cause,
        path: p.name + '.java', lines: [start + 1, start + 1], keywords: p.keywords, why: p.reasons[j],
      };
      return {
        pair_id: 'pair-' + (i + 1), check: p.check, clean, oracle: p.oracle, baseText,
        sourceText: prefix + '    ' + p.method + ' {\n        return ' + expression + ';\n    }\n}\n',
        expected: clean ? [] : [label], not_expected: clean ? [label] : [],
      };
    });
  });
}

module.exports = { scenarios };
