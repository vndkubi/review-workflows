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
    ['http', /@(Get|Post|Put|Delete|Patch|Request)Mapping|@(?:Path|GET|POST|PUT|DELETE|PATCH)\b|RestTemplate|WebClient|@FeignClient|HttpClient/],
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
    if (!rawText || !target) return [];
    const shortName = target.name || (target.symbol ? String(target.symbol).split('.').pop() : null);
    const ownerName = target.owner || (target.symbol && String(target.symbol).includes('.') ? String(target.symbol).split('.')[0] : null);
    if (ownerName && shortName && shortName === ownerName) return [];

    const lines = String(rawText).replace(/\r\n/g, '\n').split('\n');
    let sigIdx = Math.max(0, (target.start || 1) - 1);
    const endIdx = Math.min(lines.length - 1, Math.max(sigIdx, (target.end || target.start || 1) - 1));
    if (shortName && !new RegExp(`\\b${shortName}\\s*\\(`).test(lines[sigIdx] || '')) {
      const scanLimit = Math.min(endIdx, sigIdx + 8);
      for (let k = sigIdx + 1; k <= scanLimit; k += 1) {
        if (new RegExp(`\\b${shortName}\\s*\\(`).test(lines[k] || '')) {
          sigIdx = k;
          break;
        }
      }
    }
    const sigLine = lines[sigIdx] || '';
    if (ownerName && new RegExp(`\\b${ownerName}\\s*\\(`).test(sigLine) && !/\b(?:class|interface)\b/.test(sigLine)) {
      return [];
    }

    // Collect annotations directly attached to the target method, stopping at the enclosing class header or prior statement.
    const aboveLines = [sigLine];
    for (let i = sigIdx - 1; i >= 0 && i >= sigIdx - 8; i -= 1) {
      const l = lines[i];
      if (/\b(?:class|interface|enum|record)\s+[A-Z]\w*/.test(l) || /[;{}]\s*$/.test(l.trim())) break;
      aboveLines.unshift(l);
    }
    const above = aboveLines.join('\n');

    const methodPaths = [];
    for (const m of above.matchAll(/@(?:Get|Post|Put|Delete|Patch|Request)Mapping\s*\(\s*(?:(?:value|path)\s*=\s*)?\{?\s*"([^"]*)"/g)) {
      methodPaths.push(m[1]);
    }
    for (const m of above.matchAll(/@Path\s*\(\s*(?:value\s*=\s*)?"([^"]*)"\s*\)/g)) {
      methodPaths.push(m[1]);
    }
    const hasMappingWithoutPath =
      /@(?:Get|Post|Put|Delete|Patch)Mapping(?:\s*\(\s*\))?(?!\s*\([^)]*")/.test(above) ||
      /@(?:GET|POST|PUT|DELETE|PATCH)\b/.test(above);

    if (!methodPaths.length && !hasMappingWithoutPath) return [];

    // Locate the enclosing class declaration and read annotations directly above it.
    let prefix = '';
    for (let i = sigIdx - 1; i >= 0; i -= 1) {
      if (/\b(?:class|interface|enum|record)\s+[A-Z]\w*/.test(lines[i])) {
        const clsAbove = [];
        for (let j = i - 1; j >= 0 && j >= i - 6; j -= 1) {
          const jl = lines[j];
          if (/^\s*(?:package|import)\b|[;{}]\s*$/.test(jl.trim())) break;
          clsAbove.unshift(jl);
        }
        const clsText = clsAbove.join('\n');
        const clsMatch =
          /@RequestMapping\s*\(\s*(?:(?:value|path)\s*=\s*)?\{?\s*"([^"]*)"/.exec(clsText) ||
          /@Path\s*\(\s*(?:value\s*=\s*)?"([^"]*)"\s*\)/.exec(clsText);
        if (clsMatch) prefix = clsMatch[1];
        break;
      }
    }

    const rawPaths = methodPaths.length ? methodPaths : [''];
    const normPrefix = prefix.replace(/\/$/, '');
    const joined = rawPaths.map((p) => {
      const cleanP = String(p || '');
      if (!cleanP) return normPrefix || '/';
      const seg = cleanP.startsWith('/') ? cleanP : `/${cleanP}`;
      return `${normPrefix}${seg}`.replace(/\/{2,}/g, '/') || '/';
    });
    return [...new Set(joined)];
  },
};
