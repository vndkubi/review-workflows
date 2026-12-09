'use strict';
// Zero-dependency Non-Code DB/Migration/Schema Reader (A7-Schema):
// Parses Liquibase XML, SQL DDL/Flyway/Alembic migrations, and Prisma schemas
// from git tree/blobs (0 model tokens) into structured table/column constraints
// (UNIQUE, NOT NULL, PRIMARY KEY, FOREIGN KEY ... ON DELETE, CHECK) with exact file:line.
const path = require('node:path');
const { sha256 } = require('./util');
const git = require('./git');
const indexCache = require('./index-cache');

const MAX_SCHEMA_FILES = 150;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_CONSTRAINTS = 120;

const LIQUIBASE_PATH_RE = /(?:^|\/)(?:liquibase|changelog|changelogs|migrations?|db)\/.*\.xml$/i;
const SQL_PATH_RE = /\.sql$/i;
const PRISMA_PATH_RE = /\.prisma$/i;
const TEST_SCHEMA_RE = /(?:^|\/)(?:test|tests|__tests__|spec|fixtures?|testdata|fake-data)\//i;

function enabled(env = process.env) {
  return String((env && env.ARW_SCHEMA_READER) || 'on').trim().toLowerCase() !== 'off';
}

function isSchemaFile(rel) {
  const p = String(rel || '').replace(/\\/g, '/');
  if (TEST_SCHEMA_RE.test(p)) return false;
  return LIQUIBASE_PATH_RE.test(p) || SQL_PATH_RE.test(p) || PRISMA_PATH_RE.test(p);
}

function toSnakeCase(name) {
  return String(name || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();
}

function attrOf(tag, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag || '');
  return m ? m[1] : null;
}

function cleanIdent(id) {
  return String(id || '').replace(/[`"[\]]/g, '').split('.').pop().trim();
}

function parseLiquibaseXml(rel, content) {
  const out = [];
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  let curTable = null;
  let curCol = null;
  let tagBuf = '';
  let tagStartLine = 1;

  const emit = (c) => {
    if (c && c.table && c.kind) out.push(c);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];
    if (!tagBuf) {
      const idx = line.indexOf('<');
      if (idx < 0) continue;
      tagStartLine = lineNo;
      tagBuf = line.slice(idx);
    } else {
      tagBuf += ' ' + line.trim();
    }

    // Consume complete tags on this line buffer
    while (tagBuf.includes('>')) {
      const end = tagBuf.indexOf('>');
      const tag = tagBuf.slice(0, end + 1);
      const rest = tagBuf.slice(end + 1);
      if (/^<\/createTable\b/i.test(tag)) {
        curTable = null;
        curCol = null;
      } else if (/^<\/column\b/i.test(tag)) {
        curCol = null;
      } else if (/^<createTable\b/i.test(tag)) {
        curTable = cleanIdent(attrOf(tag, 'tableName') || '');
        if (/\/>$/.test(tag)) curTable = null;
      } else if (/^<column\b/i.test(tag)) {
        curCol = cleanIdent(attrOf(tag, 'name') || '');
        if (/\/>$/.test(tag)) curCol = null;
      } else if (/^<constraints\b/i.test(tag) && curTable && curCol) {
        const nullable = attrOf(tag, 'nullable');
        const unique = attrOf(tag, 'unique');
        const pk = attrOf(tag, 'primaryKey');
        if (nullable && nullable.toLowerCase() === 'false') {
          emit({ kind: 'not_null', table: curTable, columns: [curCol], path: rel, line: tagStartLine, raw: tag.trim().slice(0, 120) });
        }
        if (unique && unique.toLowerCase() === 'true') {
          emit({ kind: 'unique', table: curTable, columns: [curCol], path: rel, line: tagStartLine, raw: tag.trim().slice(0, 120) });
        }
        if (pk && pk.toLowerCase() === 'true') {
          emit({ kind: 'primary_key', table: curTable, columns: [curCol], path: rel, line: tagStartLine, raw: tag.trim().slice(0, 120) });
        }
      } else if (/^<addUniqueConstraint\b/i.test(tag)) {
        const tbl = cleanIdent(attrOf(tag, 'tableName') || '');
        const colsRaw = attrOf(tag, 'columnNames') || '';
        const cols = colsRaw.split(',').map(cleanIdent).filter(Boolean);
        if (tbl && cols.length) {
          emit({ kind: 'unique', table: tbl, columns: cols, path: rel, line: tagStartLine, raw: tag.trim().slice(0, 120) });
        }
      } else if (/^<addNotNullConstraint\b/i.test(tag)) {
        const tbl = cleanIdent(attrOf(tag, 'tableName') || '');
        const col = cleanIdent(attrOf(tag, 'columnName') || '');
        if (tbl && col) {
          emit({ kind: 'not_null', table: tbl, columns: [col], path: rel, line: tagStartLine, raw: tag.trim().slice(0, 120) });
        }
      } else if (/^<addForeignKeyConstraint\b/i.test(tag)) {
        const tbl = cleanIdent(attrOf(tag, 'baseTableName') || '');
        const cols = (attrOf(tag, 'baseColumnNames') || '').split(',').map(cleanIdent).filter(Boolean);
        const refTbl = cleanIdent(attrOf(tag, 'referencedTableName') || '');
        const onDelete = attrOf(tag, 'onDelete');
        if (tbl && cols.length) {
          emit({
            kind: 'foreign_key',
            table: tbl,
            columns: cols,
            ...(refTbl ? { ref_table: refTbl } : {}),
            ...(onDelete ? { on_delete: onDelete.toUpperCase() } : {}),
            path: rel,
            line: tagStartLine,
            raw: tag.trim().slice(0, 120),
          });
        }
      }

      const nextOpen = rest.indexOf('<');
      if (nextOpen >= 0) {
        tagBuf = rest.slice(nextOpen);
        tagStartLine = lineNo;
      } else {
        tagBuf = '';
        break;
      }
    }
  }
  return out;
}

function parseSqlDdl(rel, content) {
  const out = [];
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  let curTable = null;
  let parenDepth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('--') || trimmed.startsWith('/*')) continue;

    if (!curTable) {
      const ct = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`[\]]+)\s*\(/i.exec(trimmed);
      if (ct) {
        curTable = cleanIdent(ct[1]);
        parenDepth = (trimmed.match(/\(/g) || []).length - (trimmed.match(/\)/g) || []).length;
        if (parenDepth <= 0) curTable = null;
        continue;
      }
      const ui = /\bCREATE\s+UNIQUE\s+(?:INDEX|CONSTRAINT)\s+(?:\S+\s+)?ON\s+([A-Za-z0-9_."`[\]]+)\s*\(([^)]+)\)/i.exec(trimmed);
      if (ui) {
        const cols = ui[2].split(',').map(cleanIdent).filter(Boolean);
        out.push({ kind: 'unique', table: cleanIdent(ui[1]), columns: cols, path: rel, line: lineNo, raw: trimmed.slice(0, 120) });
        continue;
      }
      const altU = /\bALTER\s+TABLE\s+([A-Za-z0-9_."`[\]]+)\s+ADD\s+(?:CONSTRAINT\s+\S+\s+)?UNIQUE\s*\(([^)]+)\)/i.exec(trimmed);
      if (altU) {
        const cols = altU[2].split(',').map(cleanIdent).filter(Boolean);
        out.push({ kind: 'unique', table: cleanIdent(altU[1]), columns: cols, path: rel, line: lineNo, raw: trimmed.slice(0, 120) });
        continue;
      }
      const altFk = /\bALTER\s+TABLE\s+([A-Za-z0-9_."`[\]]+)\s+ADD\s+(?:CONSTRAINT\s+\S+\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+([A-Za-z0-9_."`[\]]+)(?:[^;]*?\bON\s+DELETE\s+(CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION))?/i.exec(trimmed);
      if (altFk) {
        const cols = altFk[2].split(',').map(cleanIdent).filter(Boolean);
        out.push({
          kind: 'foreign_key',
          table: cleanIdent(altFk[1]),
          columns: cols,
          ref_table: cleanIdent(altFk[3]),
          ...(altFk[4] ? { on_delete: altFk[4].toUpperCase().replace(/\s+/g, ' ') } : {}),
          path: rel,
          line: lineNo,
          raw: trimmed.slice(0, 120),
        });
      }
      continue;
    }

    // Inside CREATE TABLE (...)
    const openN = (trimmed.match(/\(/g) || []).length;
    const closeN = (trimmed.match(/\)/g) || []).length;

    const tblUnique = /^(?:CONSTRAINT\s+\S+\s+)?UNIQUE\s*\(([^)]+)\)/i.exec(trimmed);
    if (tblUnique) {
      out.push({ kind: 'unique', table: curTable, columns: tblUnique[1].split(',').map(cleanIdent).filter(Boolean), path: rel, line: lineNo, raw: trimmed.slice(0, 120) });
    } else if (/^(?:CONSTRAINT\s+\S+\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i.exec(trimmed)) {
      const pk = /^(?:CONSTRAINT\s+\S+\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i.exec(trimmed);
      out.push({ kind: 'primary_key', table: curTable, columns: pk[1].split(',').map(cleanIdent).filter(Boolean), path: rel, line: lineNo, raw: trimmed.slice(0, 120) });
    } else if (/^(?:CONSTRAINT\s+\S+\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+([A-Za-z0-9_."`[\]]+)/i.exec(trimmed)) {
      const fk = /^(?:CONSTRAINT\s+\S+\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+([A-Za-z0-9_."`[\]]+)(?:[^,]*?\bON\s+DELETE\s+(CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION))?/i.exec(trimmed);
      out.push({
        kind: 'foreign_key',
        table: curTable,
        columns: fk[1].split(',').map(cleanIdent).filter(Boolean),
        ref_table: cleanIdent(fk[2]),
        ...(fk[3] ? { on_delete: fk[3].toUpperCase().replace(/\s+/g, ' ') } : {}),
        path: rel,
        line: lineNo,
        raw: trimmed.slice(0, 120),
      });
    } else if (/^(?:CONSTRAINT\s+\S+\s+)?CHECK\s*\(/i.test(trimmed)) {
      out.push({ kind: 'check', table: curTable, columns: [], path: rel, line: lineNo, raw: trimmed.slice(0, 120) });
    } else if (!/^\)/.test(trimmed)) {
      const colMatch = /^([A-Za-z0-9_"`[\]]+)\s+[A-Za-z]+/.exec(trimmed);
      if (colMatch && !/^(?:CONSTRAINT|UNIQUE|PRIMARY|FOREIGN|CHECK|INDEX|KEY)\b/i.test(colMatch[1])) {
        const col = cleanIdent(colMatch[1]);
        if (/\bNOT\s+NULL\b/i.test(trimmed)) {
          out.push({ kind: 'not_null', table: curTable, columns: [col], path: rel, line: lineNo, raw: trimmed.slice(0, 120) });
        }
        if (/\bUNIQUE\b/i.test(trimmed)) {
          out.push({ kind: 'unique', table: curTable, columns: [col], path: rel, line: lineNo, raw: trimmed.slice(0, 120) });
        }
        if (/\bPRIMARY\s+KEY\b/i.test(trimmed)) {
          out.push({ kind: 'primary_key', table: curTable, columns: [col], path: rel, line: lineNo, raw: trimmed.slice(0, 120) });
        }
      }
    }

    parenDepth += openN - closeN;
    if (parenDepth <= 0) curTable = null;
  }
  return out;
}

function parsePrisma(rel, content) {
  const out = [];
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  let curModel = null;
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const t = lines[i].trim();
    if (!t || t.startsWith('//')) continue;
    if (!curModel) {
      const mm = /^model\s+([A-Za-z_]\w*)\s*\{/.exec(t);
      if (mm) curModel = toSnakeCase(mm[1]);
      continue;
    }
    if (t === '}') {
      curModel = null;
      continue;
    }
    const blockU = /^@@unique\s*\(\s*\[([^\]]+)\]/.exec(t);
    if (blockU) {
      const cols = blockU[1].split(',').map((s) => toSnakeCase(s.trim())).filter(Boolean);
      out.push({ kind: 'unique', table: curModel, columns: cols, path: rel, line: lineNo, raw: t.slice(0, 120) });
      continue;
    }
    const blockId = /^@@id\s*\(\s*\[([^\]]+)\]/.exec(t);
    if (blockId) {
      const cols = blockId[1].split(',').map((s) => toSnakeCase(s.trim())).filter(Boolean);
      out.push({ kind: 'primary_key', table: curModel, columns: cols, path: rel, line: lineNo, raw: t.slice(0, 120) });
      continue;
    }
    const fm = /^([A-Za-z_]\w*)\s+([A-Za-z_]\w*(\?)?(?:\[\])?)/.exec(t);
    if (fm && !t.startsWith('@@')) {
      const col = toSnakeCase(fm[1]);
      const optional = Boolean(fm[3]) || fm[2].includes('[]');
      if (/@unique\b/.test(t)) out.push({ kind: 'unique', table: curModel, columns: [col], path: rel, line: lineNo, raw: t.slice(0, 120) });
      if (/@id\b/.test(t)) out.push({ kind: 'primary_key', table: curModel, columns: [col], path: rel, line: lineNo, raw: t.slice(0, 120) });
      if (!optional && !/@relation\b/.test(t)) out.push({ kind: 'not_null', table: curModel, columns: [col], path: rel, line: lineNo, raw: t.slice(0, 120) });
      const relMatch = /@relation\s*\([^)]*onDelete:\s*(Cascade|SetNull|Restrict|NoAction)/i.exec(t);
      if (relMatch) {
        out.push({ kind: 'foreign_key', table: curModel, columns: [col], ref_table: toSnakeCase(fm[2].replace(/\?|\[\]/g, '')), on_delete: relMatch[1].toUpperCase(), path: rel, line: lineNo, raw: t.slice(0, 120) });
      }
    }
  }
  return out;
}

function parseSchemaFile(rel, content) {
  if (PRISMA_PATH_RE.test(rel)) return parsePrisma(rel, content);
  if (SQL_PATH_RE.test(rel)) return parseSqlDdl(rel, content);
  if (/\.xml$/i.test(rel)) return parseLiquibaseXml(rel, content);
  return [];
}

function extractDbSchema({ cwd, head = 'HEAD', reviewable = [], env = process.env } = {}) {
  if (!enabled(env)) return { skipped: true, reason: 'disabled (ARW_SCHEMA_READER=off)', tables: {}, constraints: [] };
  if (!cwd) return { skipped: true, reason: 'no checkout', tables: {}, constraints: [] };

  let tree;
  try {
    tree = git.treeEntries(cwd, head);
  } catch {
    return { skipped: true, reason: 'tree unreadable', tables: {}, constraints: [] };
  }
  if (!tree || !tree.size) return { skipped: true, reason: 'empty tree', tables: {}, constraints: [] };

  const schemaPaths = [...tree.keys()]
    .map((p) => p.replace(/\\/g, '/'))
    .filter((p) => isSchemaFile(p) && (tree.get(p).bytes || 0) <= MAX_FILE_BYTES);
  if (!schemaPaths.length) return { skipped: false, files_scanned: 0, tables: {}, constraints: [] };

  const revTokens = new Set(
    (reviewable || []).flatMap((p) => {
      const base = path.posix.basename(String(p || ''), path.posix.extname(String(p || '')));
      return [toSnakeCase(base), base.toLowerCase()];
    }).filter((t) => t.length >= 3),
  );
  const prio = (p) => {
    const low = p.toLowerCase();
    for (const tok of revTokens) if (low.includes(tok)) return 0;
    if (/liquibase|changelog|prisma/i.test(low)) return 1;
    return 2;
  };
  schemaPaths.sort((a, b) => prio(a) - prio(b) || a.localeCompare(b));
  const selected = schemaPaths.slice(0, MAX_SCHEMA_FILES);

  const blobs = git.readBlobs(cwd, head, selected);
  const allConstraints = [];
  const tables = {};
  for (const rel of selected) {
    const text = blobs.get(rel);
    if (!text) continue;
    const list = parseSchemaFile(rel, text);
    for (const c of list) {
      allConstraints.push(c);
      if (!tables[c.table]) tables[c.table] = { file: rel, line: c.line, constraints: [] };
      tables[c.table].constraints.push(c);
    }
  }

  // Prioritize unique/foreign_key/primary_key and PR-matched tables inside cap
  const KIND_RANK = { unique: 0, foreign_key: 1, check: 2, primary_key: 3, not_null: 4 };
  allConstraints.sort((a, b) => {
    const aRel = [...revTokens].some((t) => a.table.includes(t) || t.includes(a.table)) ? 0 : 1;
    const bRel = [...revTokens].some((t) => b.table.includes(t) || t.includes(b.table)) ? 0 : 1;
    return aRel - bRel || (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9) || a.table.localeCompare(b.table) || a.line - b.line;
  });

  return {
    skipped: false,
    files_scanned: selected.length,
    tables,
    constraints: allConstraints.slice(0, MAX_CONSTRAINTS),
    total_constraints: allConstraints.length,
    schema_hash: sha256(JSON.stringify(allConstraints.slice(0, MAX_CONSTRAINTS))).slice(0, 12),
    cache_enabled: indexCache.enabled(env),
  };
}

function renderDbSchemaSummary(schema, { reviewable = [], maxChars = 1500 } = {}) {
  if (!schema || schema.skipped || !Array.isArray(schema.constraints) || !schema.constraints.length) return '';
  const revTokens = new Set(
    (reviewable || []).flatMap((p) => {
      const b = path.posix.basename(String(p || ''), path.posix.extname(String(p || '')));
      return [toSnakeCase(b), b.toLowerCase()];
    }).filter((t) => t.length >= 3),
  );
  const relevant = schema.constraints.filter((c) => c.kind !== 'not_null' || [...revTokens].some((t) => c.table.includes(t) || t.includes(c.table)));
  const shown = (relevant.length ? relevant : schema.constraints).slice(0, 16);
  const lines = ['', `## Database & migration schema constraints (${schema.files_scanned} file(s), ${schema.total_constraints} constraint(s))`];
  for (const c of shown) {
    const cols = c.columns && c.columns.length ? `(${c.columns.join(', ')})` : '';
    const extra = c.kind === 'foreign_key' && c.ref_table ? ` -> ${c.ref_table}${c.on_delete ? ` ON DELETE ${c.on_delete}` : ''}` : '';
    lines.push(`- [${c.kind.toUpperCase()}] ${c.table}${cols}${extra} (${c.path}:${c.line})`);
  }
  const text = `${lines.join('\n')}\n`;
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 22))}\n... (truncated)\n`;
}

module.exports = {
  enabled,
  isSchemaFile,
  toSnakeCase,
  parseLiquibaseXml,
  parseSqlDdl,
  parsePrisma,
  parseSchemaFile,
  extractDbSchema,
  renderDbSchemaSummary,
};
