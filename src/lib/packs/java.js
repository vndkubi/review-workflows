'use strict';
// Built-in Java language pack (trusted runtime; hashed in toolDigest).
// Produces triggers, signals, test patterns, and contract extractors — never findings.
const path = require('node:path');

const JAVA_RE = /\.(java|kt)$/;

module.exports = {
  id: 'java',
  extensions: ['.java'],
  globs: ['*.java'],
  detect: (files) => files.some((f) => /\.java$/i.test(f)),
  signals: [
    ['http', /@(Get|Post|Put|Delete|Patch|Request)Mapping|RestTemplate|WebClient|@FeignClient|HttpClient/],
    ['messaging', /@KafkaListener|KafkaTemplate|@RabbitListener|RabbitTemplate|JmsTemplate|@JmsListener|@SqsListener/],
    ['transaction', /@Transactional|TransactionTemplate/],
    ['resilience', /@Retryable|@CircuitBreaker|@TimeLimiter|\bRetry(Template)?\b/],
    ['persistence', /@Query|JdbcTemplate|EntityManager|\bexecute(Update|Query)?\(|<(select|insert|update|delete)\b/],
    ['concurrency', /synchronized|ReentrantLock|Atomic\w+|ConcurrentHashMap|@Async|CompletableFuture|ExecutorService/],
    ['security', /@PreAuthorize|@Secured|@RolesAllowed|SecurityContext|PasswordEncoder/],
  ],
  viewpointRules: [
    { id: 'CK-JV-1', lang: JAVA_RE, lines: [/\bequals\(|\bhashCode\(|@Entity\b|@Id\b|@EqualsAndHashCode|@Data\b/] },
    { id: 'CK-JV-2', lang: JAVA_RE, lines: [/BigDecimal/] },
    { id: 'CK-JV-3', paths: /mapper[^/]*\.xml$/i, lines: [/@Mapper\b|@(Select|Insert|Update|Delete)\(|resultMap|<(select|insert|update|delete)\b/] },
  ],
  testPatterns: {
    isTest: (f) => /(^|\/)src\/test\//.test(f) || /(Test|Tests|IT)\.java$/.test(f),
    matchByName: (src, tests) => {
      const name = path.posix.basename(src, '.java');
      const wants = new Set([`${name}Test.java`, `${name}Tests.java`, `${name}IT.java`, `Test${name}.java`]);
      return tests.filter((t) => wants.has(path.posix.basename(t)));
    },
    grepGlobs: ['*.java'],
  },
  endpoints: (rawText, target) => {
    const lines = String(rawText).split('\n');
    const above = lines.slice(Math.max(0, target.start - 6), target.start).join('\n');
    const paths = [];
    for (const m of above.matchAll(/@(?:Get|Post|Put|Delete|Patch|Request)Mapping\s*\(\s*(?:(?:value|path)\s*=\s*)?\{?\s*"([^"]+)"/g)) paths.push(m[1]);
    if (!paths.length) return [];
    const prefix = (/@RequestMapping\s*\(\s*(?:(?:value|path)\s*=\s*)?\{?\s*"([^"]+)"[^\n]*\n(?:[^\n]*\n){0,3}?[^\n]*\bclass\s/.exec(rawText) || [])[1] || '';
    return paths.map((p) => `${prefix.replace(/\/$/, '')}${p.startsWith('/') ? '' : '/'}${p}`.replace(/\/{2,}/g, '/'));
  },
};
