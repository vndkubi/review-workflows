'use strict';
const path = require('node:path');

// Generic file basenames whose bare name appears in dozens of unrelated tests across modules.
const GENERIC_BASENAMES = new Set([
  'index', 'main', 'app', 'utils', 'util', 'helpers', 'helper', 'common', 'base', 'core',
  'types', 'models', 'model', 'views', 'view', 'urls', 'tasks', 'task', 'constants', 'defaults',
  'config', 'settings', 'schemas', 'schema', 'serializers', 'serializer', 'integration', 'integrations',
  'client', 'server', 'service', 'services', 'handler', 'handlers', 'manager', 'managers',
  'controller', 'controllers', 'processor', 'processors', 'worker', 'workers', 'factory',
  'router', 'routes', 'middleware', 'errors', 'exceptions', 'mixins', 'endpoints', 'api',
  'cli', 'db', 'store', 'state', 'hooks', 'context', 'actions', 'reducers', 'selectors',
  'components', 'test', 'tests', 'spec',
]);

const GENERIC_DIR_SEGMENTS = new Set(['', '.', 'src', 'lib', 'app', 'main', 'java', 'kotlin', 'python', 'js', 'ts', 'test', 'tests', '__tests__', 'spec']);

// Review keeps the historical bare-name fallback. Offline hints require a useful qualifier.
function referencePatterns(src, { conservative = false, ambiguous = false } = {}) {
  const name = path.posix.basename(src, path.posix.extname(src));
  const parent = path.posix.basename(path.posix.dirname(src));
  if (ambiguous || GENERIC_BASENAMES.has(name.toLowerCase())) {
    if (parent && !GENERIC_DIR_SEGMENTS.has(parent)) {
      return { word: false, patterns: [parent + '/' + name, parent + '.' + name] };
    }
    if (conservative) return { word: false, patterns: [] };
  }
  return { word: true, patterns: [name] };
}

module.exports = { GENERIC_BASENAMES, GENERIC_DIR_SEGMENTS, referencePatterns };
