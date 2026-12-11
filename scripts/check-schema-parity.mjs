#!/usr/bin/env node
// 双线数据库 Schema 一致性 + 公开版 Stub 签名一致性守卫（只读静态核对，绝不改动任何 SQL 迁移文件）：
// Check 1: 表级 + 列级 Schema 对齐（types.ts vs electron/sql/*.sql + selfhost/schema.sql，及 drizzle/migrations/*.sql vs electron/sql/*.sql）
// Check 2: src/cloud/* 与 selfhost/public-stubs/src/cloud/* 文件、导出符号、类型/可调用性（function 与 arrow 等价）及参数个数对齐
// Check 3: 核心 RPC 在 selfhost SQL 中的存在性对齐
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// -------------------- SQL DDL 解析（表 + 列） --------------------

function stripSqlComments(sql) {
  let out = '';
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let dollarTag = null;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) {
        out += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '"' && next === '"') {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '$') {
      const m = sql.slice(i).match(/^\$[a-zA-Z_0-9]*\$/);
      if (m) {
        dollarTag = m[0];
        out += dollarTag;
        i += dollarTag.length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function splitTopLevel(text, separator) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let dollarTag = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (dollarTag) {
      cur += ch;
      if (text.startsWith(dollarTag, i)) {
        cur += dollarTag.slice(1);
        i += dollarTag.length - 1;
        dollarTag = null;
      }
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'" && next === "'") {
        cur += next;
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === '"' && next === '"') {
        cur += next;
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      cur += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
      continue;
    }
    if (ch === '$') {
      const m = text.slice(i).match(/^\$[a-zA-Z_0-9]*\$/);
      if (m) {
        dollarTag = m[0];
        cur += dollarTag;
        i += dollarTag.length - 1;
        continue;
      }
    }
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    if (depth === 0 && ch === separator) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function normalizeIdent(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).replace(/""/g, '"');
  return s.toLowerCase();
}

function parseSqlTablesAndColumns(sqlText) {
  const cleaned = stripSqlComments(sqlText);
  const statements = splitTopLevel(cleaned, ';');
  /** @type {Map<string, Set<string>>} */
  const tables = new Map();

  const ensureTable = (name) => {
    const key = normalizeIdent(name);
    let cols = tables.get(key);
    if (!cols) {
      cols = new Set();
      tables.set(key, cols);
    }
    return cols;
  };

  for (const stmt of statements) {
    const createMatch = stmt.match(
      /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)\s*\.\s*)?("[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)\s*\(([\s\S]*)\)\s*$/i,
    );
    if (createMatch) {
      const tableName = normalizeIdent(createMatch[1]);
      if (!tableName.startsWith('workbench_')) continue;
      const cols = ensureTable(tableName);
      for (const item of splitTopLevel(createMatch[2], ',')) {
        if (/^\s*(CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK|EXCLUDE|LIKE)\b/i.test(item)) continue;
        const colMatch = item.match(/^\s*("[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)\s+/);
        if (colMatch) cols.add(normalizeIdent(colMatch[1]));
      }
      continue;
    }

    const alterMatch = stmt.match(
      /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:(?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)\s*\.\s*)?("[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)\s+([\s\S]+)$/i,
    );
    if (alterMatch) {
      const tableName = normalizeIdent(alterMatch[1]);
      if (!tableName.startsWith('workbench_')) continue;
      const cols = ensureTable(tableName);
      for (const clause of splitTopLevel(alterMatch[2], ',')) {
        const addCol = clause.match(
          /^\s*ADD\s+(COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?("[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)\s+/i,
        );
        if (addCol) {
          const hasColumnKw = Boolean(addCol[1]);
          const colName = normalizeIdent(addCol[2]);
          if (!hasColumnKw && /^(constraint|primary|unique|foreign|check|exclude)$/i.test(colName)) continue;
          cols.add(colName);
          continue;
        }
        const dropCol = clause.match(
          /^\s*DROP\s+(COLUMN\s+)?(?:IF\s+EXISTS\s+)?("[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)(?=\s|$)/i,
        );
        if (dropCol) {
          const hasColumnKw = Boolean(dropCol[1]);
          const colName = normalizeIdent(dropCol[2]);
          if (!hasColumnKw && /^(constraint|index|default|not|expression|identity)$/i.test(colName)) continue;
          cols.delete(colName);
          continue;
        }
        const renameCol = clause.match(
          /^\s*RENAME\s+(?:COLUMN\s+)?("[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)\s+TO\s+("[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)\b/i,
        );
        if (renameCol) {
          cols.delete(normalizeIdent(renameCol[1]));
          cols.add(normalizeIdent(renameCol[2]));
        }
      }
    }
  }
  return tables;
}

// -------------------- TypeScript types.ts 解析（表 + Row 列） --------------------

function parseTypesTsTables(typesText) {
  const sf = ts.createSourceFile('types.ts', typesText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  /** @type {Map<string, Set<string>>} */
  const tables = new Map();

  function propName(nameNode) {
    if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) return nameNode.text;
    return null;
  }

  function visitTypeLiteral(typeLit) {
    for (const member of typeLit.members) {
      if (!ts.isPropertySignature(member)) continue;
      const key = propName(member.name);
      if (key === 'Tables' && member.type && ts.isTypeLiteralNode(member.type)) {
        for (const tblMember of member.type.members) {
          if (!ts.isPropertySignature(tblMember)) continue;
          const tblName = propName(tblMember.name);
          if (!tblName || !tblName.startsWith('workbench_')) continue;
          if (!tblMember.type || !ts.isTypeLiteralNode(tblMember.type)) continue;
          const rowMember = tblMember.type.members.find(
            (m) => ts.isPropertySignature(m) && propName(m.name) === 'Row',
          );
          const cols = new Set();
          if (rowMember && ts.isPropertySignature(rowMember) && rowMember.type && ts.isTypeLiteralNode(rowMember.type)) {
            for (const colMember of rowMember.type.members) {
              if (!ts.isPropertySignature(colMember)) continue;
              const colName = propName(colMember.name);
              if (colName) cols.add(colName.toLowerCase());
            }
          }
          tables.set(tblName.toLowerCase(), cols);
        }
      } else if (member.type && ts.isTypeLiteralNode(member.type)) {
        visitTypeLiteral(member.type);
      }
    }
  }

  function visit(node) {
    if (ts.isTypeLiteralNode(node)) {
      visitTypeLiteral(node);
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return tables;
}

// -------------------- Cloud vs Public Stub 导出签名解析 --------------------

async function walkFiles(dir, base = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walkFiles(full, base)));
    else if (e.isFile()) out.push(relative(base, full));
  }
  return out.sort();
}

function unwrapExpr(expr) {
  let cur = expr;
  while (cur) {
    if (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isTypeAssertionExpression(cur) || ts.isSatisfiesExpression(cur)) {
      cur = cur.expression;
    } else {
      break;
    }
  }
  return cur;
}

function parseModuleExports(filePath, sourceText) {
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, kind);
  /** @type {Map<string, { kind: 'callable' | 'value' | 'type' | 'reexport'; arity?: number }>} */
  const exports = new Map();

  const hasExportModifier = (node) =>
    Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && hasExportModifier(stmt) && stmt.name) {
      exports.set(stmt.name.text, { kind: 'callable', arity: stmt.parameters.length });
      continue;
    }
    if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const init = decl.initializer ? unwrapExpr(decl.initializer) : undefined;
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          exports.set(decl.name.text, { kind: 'callable', arity: init.parameters.length });
        } else {
          exports.set(decl.name.text, { kind: 'value' });
        }
      }
      continue;
    }
    if ((ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) && hasExportModifier(stmt)) {
      exports.set(stmt.name.text, { kind: 'type' });
      continue;
    }
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      const isTypeOnly = stmt.isTypeOnly;
      for (const spec of stmt.exportClause.elements) {
        exports.set(spec.name.text, { kind: isTypeOnly || spec.isTypeOnly ? 'type' : 'reexport' });
      }
    }
  }
  return exports;
}

// -------------------- 执行 3 项守卫校验 --------------------

const typesText = await readFile(join(root, 'src/integrations/supabase/types.ts'), 'utf8');
const expectedFromTypes = parseTypesTsTables(typesText);

const electronDir = join(root, 'electron/sql');
const electronFiles = (await readdir(electronDir)).filter((f) => f.endsWith('.sql')).sort();
let electronOnlySql = '';
for (const f of electronFiles) {
  electronOnlySql += '\n' + (await readFile(join(electronDir, f), 'utf8'));
}
const selfhostSchemaSql = await readFile(join(root, 'selfhost/schema.sql'), 'utf8');
const selfhostSql = selfhostSchemaSql + '\n' + electronOnlySql;

const drizzleDir = join(root, 'drizzle/migrations');
const drizzleFiles = (await readdir(drizzleDir)).filter((f) => f.endsWith('.sql')).sort();
let drizzleSql = '';
for (const f of drizzleFiles) {
  drizzleSql += '\n' + (await readFile(join(drizzleDir, f), 'utf8'));
}

const selfhostTables = parseSqlTablesAndColumns(selfhostSql);
const electronTables = parseSqlTablesAndColumns(electronOnlySql);
const drizzleTables = parseSqlTablesAndColumns(drizzleSql);

const errors = [];

// Check 1: 表级 + 列级 Schema 对齐
if (expectedFromTypes.size < 10) {
  errors.push(`解析 types.ts 异常：只识别到 ${expectedFromTypes.size} 张 workbench_* 表`);
}

let verifiedColumnCount = 0;
for (const [table, expectedCols] of expectedFromTypes.entries()) {
  const actualCols = selfhostTables.get(table);
  if (!actualCols) {
    errors.push(`[Schema] electron/sql + selfhost/schema.sql 缺少表：${table}`);
    continue;
  }
  if (expectedCols.size === 0) {
    errors.push(`[Schema] types.ts 未解析到表 ${table} 的任何 Row 列`);
    continue;
  }
  const missingCols = [...expectedCols].filter((c) => !actualCols.has(c));
  if (missingCols.length) {
    errors.push(`[Schema] electron/sql 缺少 ${table} 列：${missingCols.join(', ')}`);
  }
  verifiedColumnCount += expectedCols.size;
}

// 反向核对：electron/sql 中的每张表与列都应在 types.ts 中声明，防止 types.ts 过期漏表/漏列
for (const [table, eCols] of electronTables.entries()) {
  const expectedCols = expectedFromTypes.get(table);
  if (!expectedCols) {
    errors.push(`[Schema] types.ts 缺少 electron/sql 中的表：${table}`);
    continue;
  }
  const extraCols = [...eCols].filter((c) => !expectedCols.has(c));
  if (extraCols.length) {
    errors.push(`[Schema] types.ts 缺少 electron/sql 中的 ${table} 列：${extraCols.join(', ')}`);
  }
}

// 额外核对 drizzle/migrations/*.sql vs electron/sql/*.sql 的 workbench_* 表与列一致性（互不漂移）
for (const [table, dCols] of drizzleTables.entries()) {
  const eCols = electronTables.get(table);
  if (!eCols) {
    errors.push(`[Schema] electron/sql 缺少 drizzle/migrations 中的表：${table}`);
    continue;
  }
  const missingInElectron = [...dCols].filter((c) => !eCols.has(c));
  if (missingInElectron.length) {
    errors.push(`[Schema] electron/sql 缺少 drizzle 中的 ${table} 列：${missingInElectron.join(', ')}`);
  }
  const extraInElectron = [...eCols].filter((c) => !dCols.has(c));
  if (extraInElectron.length) {
    errors.push(`[Schema] drizzle/migrations 缺少 electron/sql 中的 ${table} 列：${extraInElectron.join(', ')}`);
  }
}
for (const table of electronTables.keys()) {
  if (!drizzleTables.has(table)) {
    errors.push(`[Schema] drizzle/migrations 缺少 electron/sql 中的表：${table}`);
  }
}

// Check 2: src/cloud/* 与 selfhost/public-stubs/src/cloud/* 文件与导出签名对齐
const cloudDir = join(root, 'src/cloud');
const stubDir = join(root, 'selfhost/public-stubs/src/cloud');
const cloudFiles = await walkFiles(cloudDir);
const stubFiles = await walkFiles(stubDir);
const stubFileSet = new Set(stubFiles);
let verifiedExportCount = 0;

for (const rel of cloudFiles) {
  if (!stubFileSet.has(rel)) {
    errors.push(`[Stub] selfhost/public-stubs/src/cloud 缺少对应文件：${rel}`);
    continue;
  }
  const srcPath = join(cloudDir, rel);
  const dstPath = join(stubDir, rel);
  const [srcExports, dstExports] = await Promise.all([
    readFile(srcPath, 'utf8').then((t) => parseModuleExports(srcPath, t)),
    readFile(dstPath, 'utf8').then((t) => parseModuleExports(dstPath, t)),
  ]);

  for (const [name, srcSig] of srcExports.entries()) {
    const dstSig = dstExports.get(name);
    if (!dstSig) {
      errors.push(`[Stub] ${rel} 的 stub 缺少导出符号：${name}`);
      continue;
    }
    verifiedExportCount++;
    if (srcSig.kind !== dstSig.kind) {
      const compatibleReexport =
        (srcSig.kind === 'reexport' && (dstSig.kind === 'callable' || dstSig.kind === 'value')) ||
        (dstSig.kind === 'reexport' && (srcSig.kind === 'callable' || srcSig.kind === 'value'));
      if (!compatibleReexport) {
        errors.push(`[Stub] ${rel} 导出符号 ${name} 类型不一致：cloud=${srcSig.kind} vs stub=${dstSig.kind}`);
        continue;
      }
    }
    if (srcSig.kind === 'callable' && dstSig.kind === 'callable' && srcSig.arity !== dstSig.arity) {
      errors.push(
        `[Stub] ${rel} 可调用导出 ${name} 参数个数不一致：cloud=${srcSig.arity} vs stub=${dstSig.arity}`,
      );
    }
  }
  for (const name of dstExports.keys()) {
    if (!srcExports.has(name)) {
      errors.push(`[Stub] ${rel} 的 stub 多出未在 src/cloud 声明的导出符号：${name}`);
    }
  }
}

const cloudFileSet = new Set(cloudFiles);
for (const rel of stubFiles) {
  if (!cloudFileSet.has(rel)) {
    errors.push(`[Stub] selfhost/public-stubs/src/cloud 存在孤儿 stub 文件（src/cloud 无对应文件）：${rel}`);
  }
}

// Check 3: 核心 RPC 校验（selfhost SQL 与 drizzle/migrations 双线均需包含）
const expectedRpcs = [
  'apply_workbench_task',
  'delete_workbench_tasks',
  'delete_workbench_result',
  'publish_workbench_version',
  'wipe_workbench_data',
];
const rpcDefined = (sql, fn) =>
  new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+(?:public\\.)?${fn}\\b`, 'i').test(sql);
const missingRpcs = expectedRpcs.filter((fn) => !rpcDefined(selfhostSql, fn));
if (missingRpcs.length) {
  errors.push(`[RPC] electron/sql + selfhost/schema.sql 缺少 RPC：${missingRpcs.join(', ')}`);
}
const missingDrizzleRpcs = expectedRpcs.filter((fn) => !rpcDefined(drizzleSql, fn));
if (missingDrizzleRpcs.length) {
  errors.push(`[RPC] drizzle/migrations 缺少 RPC：${missingDrizzleRpcs.join(', ')}`);
}

if (errors.length) {
  for (const err of errors) console.error(err);
  process.exit(1);
}

console.log(
  `Schema & stub parity OK: ${expectedFromTypes.size} tables (${verifiedColumnCount} columns) + ${expectedRpcs.length} RPCs across ${electronFiles.length} selfhost SQL files & ${drizzleFiles.length} drizzle SQL files; ${cloudFiles.length} cloud files (${verifiedExportCount} exports) matched stubs.`,
);
