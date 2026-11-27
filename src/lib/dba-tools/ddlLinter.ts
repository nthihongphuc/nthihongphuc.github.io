/**
 * PostgreSQL Zero-Downtime DDL Migration Linter (ZD001-ZD006).
 *
 * Pure TypeScript browser-native implementation aligned with the production
 * linter in dataops-cdc-platform-blueprint/src/linter/zero_downtime_linter.py.
 */

export type DdlRuleId = 'ZD001' | 'ZD002' | 'ZD003' | 'ZD004' | 'ZD005' | 'ZD006';

export type DdlSeverity = 'ERROR' | 'WARNING';

export interface DdlFinding {
  ruleId: DdlRuleId;
  severity: DdlSeverity;
  lockLevel: string;
  lineNumber: number;
  message: string;
  remediation: string;
  statementExcerpt: string;
}

export interface DdlLintReport {
  passed: boolean;
  statementsChecked: number;
  hasActiveLockTimeout: boolean;
  errorCount: number;
  warningCount: number;
  findings: DdlFinding[];
}

export interface DdlPreset {
  id: string;
  label: string;
  badge: 'Unsafe' | 'Safe' | 'Pattern';
  description: string;
  sql: string;
}

interface SqlChunk {
  sql: string;
  lineNumber: number;
  ignoredRules: Set<string>;
}

const LINT_IGNORE_RE = /--\s*lint-ignore\s*:\s*([A-Za-z0-9_,\s]+)/gi;
const SET_LOCK_TIMEOUT_RE =
  /^\s*SET\s+(?:(?:LOCAL|SESSION)\s+)?lock_timeout\s*(?:=|TO)\s*(.+?)\s*$/i;
const RESET_LOCK_TIMEOUT_RE = /^\s*RESET\s+(?:lock_timeout|ALL)\b/i;
const ZERO_TIMEOUT_RE = /^(?:0+(?:\.0+)?\s*(?:us|ms|s|min|h|d)?|default)$/i;
const DDL_PREFIX_RE = /^\s*(CREATE|ALTER|DROP|TRUNCATE)\b/i;
const ALTER_TABLE_HEADER_RE =
  /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)\s+([\s\S]+)$/i;

function extractIgnoreRules(commentText: string): Set<string> {
  const rules = new Set<string>();
  LINT_IGNORE_RE.lastIndex = 0;
  let match: RegExpExecArray | null = LINT_IGNORE_RE.exec(commentText);
  while (match !== null) {
    const tokens = match[1].trim().split(/[\s,]+/);
    for (const token of tokens) {
      const cleaned = token.trim().toUpperCase();
      if (/^ZD\d{3}$/.test(cleaned)) {
        rules.add(cleaned);
      }
    }
    match = LINT_IGNORE_RE.exec(commentText);
  }
  return rules;
}

function normalizeIdentifier(raw: string): string {
  return raw.replaceAll('"', '').trim().toLowerCase();
}

function normalizeTableKey(rawTable: string): string {
  return rawTable
    .split('.')
    .map((part) => normalizeIdentifier(part))
    .join('.');
}

function makeExcerpt(sql: string, maxLen = 120): string {
  const collapsed = sql.replace(/\s+/g, ' ').trim();
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 3)}...` : collapsed;
}

/**
 * Splits a PostgreSQL script into statements while respecting quotes, dollar-quoted
 * blocks, nested block comments, and `-- lint-ignore: ZD00X` directives.
 */
export function splitSqlStatements(sqlText: string): SqlChunk[] {
  const chunks: SqlChunk[] = [];
  const n = sqlText.length;
  let i = 0;
  let line = 1;

  let buf = '';
  let stmtStartLine: number | null = null;
  let pendingIgnores = new Set<string>();
  let stmtIgnores = new Set<string>();
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let blockCommentDepth = 0;
  let dollarTag: string | null = null;

  const flush = () => {
    const rawSql = buf.trim();
    if (rawSql.length > 0) {
      chunks.push({
        sql: rawSql,
        lineNumber: stmtStartLine ?? 1,
        ignoredRules: new Set<string>([...pendingIgnores, ...stmtIgnores]),
      });
    }
    buf = '';
    stmtStartLine = null;
    pendingIgnores = new Set<string>();
    stmtIgnores = new Set<string>();
  };

  while (i < n) {
    const ch = sqlText[i];
    const nxt = i + 1 < n ? sqlText[i + 1] : '';

    if (blockCommentDepth > 0) {
      if (ch === '/' && nxt === '*') {
        blockCommentDepth += 1;
        i += 2;
        continue;
      }
      if (ch === '*' && nxt === '/') {
        blockCommentDepth -= 1;
        if (blockCommentDepth === 0 && stmtStartLine !== null) {
          buf += ' ';
        }
        i += 2;
        continue;
      }
      if (ch === '\n') line += 1;
      i += 1;
      continue;
    }

    if (dollarTag !== null) {
      if (sqlText.startsWith(dollarTag, i)) {
        buf += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      buf += ch;
      if (ch === '\n') line += 1;
      i += 1;
      continue;
    }

    if (inSingleQuote) {
      buf += ch;
      if (ch === "'" && nxt === "'") {
        buf += nxt;
        i += 2;
        continue;
      }
      if (ch === "'") inSingleQuote = false;
      else if (ch === '\n') line += 1;
      i += 1;
      continue;
    }

    if (inDoubleQuote) {
      buf += ch;
      if (ch === '"' && nxt === '"') {
        buf += nxt;
        i += 2;
        continue;
      }
      if (ch === '"') inDoubleQuote = false;
      else if (ch === '\n') line += 1;
      i += 1;
      continue;
    }

    // Line comment
    if (ch === '-' && nxt === '-') {
      const end = sqlText.indexOf('\n', i);
      const commentLine = end === -1 ? sqlText.slice(i) : sqlText.slice(i, end);
      const found = extractIgnoreRules(commentLine);
      if (stmtStartLine === null) {
        for (const r of found) pendingIgnores.add(r);
      } else {
        for (const r of found) stmtIgnores.add(r);
        buf += '\n';
      }
      if (end === -1) {
        i = n;
      } else {
        i = end + 1;
        line += 1;
      }
      continue;
    }

    // Nested block comment
    if (ch === '/' && nxt === '*') {
      blockCommentDepth = 1;
      i += 2;
      continue;
    }

    // Dollar quote start ($tag$ or $$)
    if (ch === '$') {
      const rest = sqlText.slice(i);
      const tagMatch = rest.match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        if (stmtStartLine === null) stmtStartLine = line;
        dollarTag = tagMatch[0];
        buf += dollarTag;
        i += dollarTag.length;
        continue;
      }
    }

    if (ch === "'") {
      if (stmtStartLine === null) stmtStartLine = line;
      inSingleQuote = true;
      buf += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      if (stmtStartLine === null) stmtStartLine = line;
      inDoubleQuote = true;
      buf += ch;
      i += 1;
      continue;
    }

    if (ch === ';') {
      flush();
      i += 1;
      continue;
    }

    if (!/\s/.test(ch) && stmtStartLine === null) {
      stmtStartLine = line;
    }
    if (ch === '\n') line += 1;
    buf += ch;
    i += 1;
  }

  flush();
  return chunks;
}

/**
 * Splits ALTER TABLE sub-clauses by top-level commas (outside parentheses and quotes).
 */
function splitAlterActions(actionsSql: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < actionsSql.length; i += 1) {
    const ch = actionsSql[i];
    const nxt = i + 1 < actionsSql.length ? actionsSql[i + 1] : '';

    if (inSingle) {
      current += ch;
      if (ch === "'" && nxt === "'") {
        current += nxt;
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === '"' && nxt === '"') {
        current += nxt;
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);

    if (ch === ',' && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function isPositiveLockTimeout(rawValue: string): boolean {
  const cleaned = rawValue.trim().replace(/^['"]|['"]$/g, '').trim();
  if (!cleaned) return false;
  if (ZERO_TIMEOUT_RE.test(cleaned)) return false;
  const numericMatch = cleaned.match(/^(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?$/i);
  if (!numericMatch) return false;
  return Number.parseFloat(numericMatch[1]) > 0;
}

export function lintPostgresDdl(sqlText: string): DdlLintReport {
  const chunks = splitSqlStatements(sqlText);
  const findings: DdlFinding[] = [];

  let lockTimeoutActive = false;
  let lockTimeoutMissingReported = false;

  // Map<"table::constraint", columnName> for pending NOT VALID IS NOT NULL checks
  const pendingNotNullChecks = new Map<string, string>();
  // Set<"table::column"> for validated NOT NULL check constraints
  const validatedNotNullColumns = new Set<string>();

  const pushFinding = (chunk: SqlChunk, finding: Omit<DdlFinding, 'lineNumber' | 'statementExcerpt'>) => {
    if (chunk.ignoredRules.has(finding.ruleId)) {
      return;
    }
    findings.push({
      ...finding,
      lineNumber: chunk.lineNumber,
      statementExcerpt: makeExcerpt(chunk.sql),
    });
  };

  for (const chunk of chunks) {
    const sql = chunk.sql.trim();
    if (!sql) continue;

    // Track lock_timeout state
    const setMatch = sql.match(SET_LOCK_TIMEOUT_RE);
    if (setMatch) {
      lockTimeoutActive = isPositiveLockTimeout(setMatch[1]);
      continue;
    }
    if (RESET_LOCK_TIMEOUT_RE.test(sql)) {
      lockTimeoutActive = false;
      continue;
    }

    // ZD006: DDL executed without active positive SET lock_timeout
    if (DDL_PREFIX_RE.test(sql) && !lockTimeoutActive && !lockTimeoutMissingReported) {
      pushFinding(chunk, {
        ruleId: 'ZD006',
        severity: 'ERROR',
        lockLevel: 'LOCK QUEUE AMPLIFICATION',
        message:
          'DDL statement executed without an active positive SET lock_timeout guardrail.',
        remediation:
          "Prepend `SET lock_timeout = '3s';` before DDL statements so blocked migrations fail fast instead of queueing every subsequent SELECT/DML behind an ACCESS EXCLUSIVE wait.",
      });
      if (!chunk.ignoredRules.has('ZD006')) {
        lockTimeoutMissingReported = true;
      }
    }

    // ZD001: CREATE [UNIQUE] INDEX / DROP INDEX without CONCURRENTLY
    if (/^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(sql)) {
      if (!/\bCONCURRENTLY\b/i.test(sql)) {
        pushFinding(chunk, {
          ruleId: 'ZD001',
          severity: 'ERROR',
          lockLevel: 'SHARE (blocks all writes)',
          message:
            'CREATE INDEX without CONCURRENTLY acquires a SHARE lock and blocks INSERT/UPDATE/DELETE for the entire index build.',
          remediation:
            'Use `CREATE INDEX CONCURRENTLY` (outside a transaction block, e.g. Liquibase `runInTransaction:false`).',
        });
      }
      continue;
    }

    if (/^\s*DROP\s+INDEX\b/i.test(sql)) {
      if (!/\bCONCURRENTLY\b/i.test(sql)) {
        pushFinding(chunk, {
          ruleId: 'ZD001',
          severity: 'ERROR',
          lockLevel: 'ACCESS EXCLUSIVE',
          message:
            'DROP INDEX without CONCURRENTLY acquires an ACCESS EXCLUSIVE lock on the parent table.',
          remediation: 'Use `DROP INDEX CONCURRENTLY IF EXISTS <index_name>;`.',
        });
      }
      continue;
    }

    // ZD004: DROP TABLE without explicit deprecation approval
    if (/^\s*DROP\s+TABLE\b/i.test(sql)) {
      pushFinding(chunk, {
        ruleId: 'ZD004',
        severity: 'ERROR',
        lockLevel: 'ACCESS EXCLUSIVE (destructive)',
        message:
          'DROP TABLE is a destructive breaking schema change without explicit deprecation approval.',
        remediation:
          'Stop application reads/writes first, verify zero active query references, and document `-- lint-ignore: ZD004` above the approved drop statement.',
      });
      continue;
    }

    // Inspect ALTER TABLE actions
    const alterMatch = sql.match(ALTER_TABLE_HEADER_RE);
    if (!alterMatch) {
      continue;
    }

    const tableKey = normalizeTableKey(alterMatch[1]);
    const actions = splitAlterActions(alterMatch[2]);

    for (const action of actions) {
      // Track VALIDATE CONSTRAINT for safe NOT NULL gate
      const validateMatch = action.match(
        /^\s*VALIDATE\s+CONSTRAINT\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s*$/i
      );
      if (validateMatch) {
        const constraintName = normalizeIdentifier(validateMatch[1]);
        const key = `${tableKey}::${constraintName}`;
        const guardedCol = pendingNotNullChecks.get(key);
        if (guardedCol) {
          validatedNotNullColumns.add(`${tableKey}::${guardedCol}`);
        }
        continue;
      }

      // ZD002: ALTER COLUMN ... TYPE
      if (
        /^\s*ALTER\s+(?:COLUMN\s+)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s+(?:SET\s+DATA\s+)?TYPE\b/i.test(
          action
        )
      ) {
        pushFinding(chunk, {
          ruleId: 'ZD002',
          severity: 'ERROR',
          lockLevel: 'ACCESS EXCLUSIVE (table rewrite)',
          message:
            'ALTER COLUMN ... TYPE can trigger a full table rewrite while holding an ACCESS EXCLUSIVE lock.',
          remediation:
            'Use the Expand-and-Contract pattern: add a new column, dual-write + backfill in batches, switch reads, then deprecate the old column.',
        });
        continue;
      }

      // ZD003: ADD CONSTRAINT ... CHECK / FOREIGN KEY without NOT VALID
      if (/^\s*ADD\s+(?:CONSTRAINT\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s+)?(?:CHECK|FOREIGN\s+KEY)\b/i.test(action)) {
        const hasNotValid = /\bNOT\s+VALID\b/i.test(action);
        const constraintNameMatch = action.match(
          /\bCONSTRAINT\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\b/i
        );
        const checkNotNullMatch = action.match(
          /\bCHECK\s*\(\s*("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s+IS\s+NOT\s+NULL\s*\)/i
        );

        if (hasNotValid && constraintNameMatch && checkNotNullMatch) {
          const cName = normalizeIdentifier(constraintNameMatch[1]);
          const colName = normalizeIdentifier(checkNotNullMatch[1]);
          pendingNotNullChecks.set(`${tableKey}::${cName}`, colName);
        }

        if (!hasNotValid) {
          const isFk = /\bFOREIGN\s+KEY\b/i.test(action);
          pushFinding(chunk, {
            ruleId: 'ZD003',
            severity: 'ERROR',
            lockLevel: isFk
              ? 'SHARE ROW EXCLUSIVE (full validation scan)'
              : 'ACCESS EXCLUSIVE (full validation scan)',
            message: `ADD ${isFk ? 'FOREIGN KEY' : 'CHECK'} constraint without NOT VALID scans the entire table under a blocking lock.`,
            remediation:
              'Add the constraint with `NOT VALID` (metadata-only brief lock), then execute `ALTER TABLE ... VALIDATE CONSTRAINT <name>;` using a non-blocking SHARE UPDATE EXCLUSIVE lock.',
          });
        }
        continue;
      }

      // ZD004: DROP COLUMN without lint-ignore
      if (
        /^\s*DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?(?!(?:CONSTRAINT|DEFAULT)\b)(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)/i.test(
          action
        )
      ) {
        pushFinding(chunk, {
          ruleId: 'ZD004',
          severity: 'ERROR',
          lockLevel: 'ACCESS EXCLUSIVE (breaking contract)',
          message:
            'ALTER TABLE ... DROP COLUMN breaks live application builds and logical replicas unless coordinated with a deprecation contract.',
          remediation:
            'Remove all application references first, deploy cleanly, then annotate `-- lint-ignore: ZD004` with change-ticket approval.',
        });
        continue;
      }

      // ZD005: ALTER COLUMN ... SET NOT NULL without validated CHECK NOT NULL gate
      const setNotNullMatch = action.match(
        /^\s*ALTER\s+(?:COLUMN\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s+SET\s+NOT\s+NULL\b/i
      );
      if (setNotNullMatch) {
        const colName = normalizeIdentifier(setNotNullMatch[1]);
        if (!validatedNotNullColumns.has(`${tableKey}::${colName}`)) {
          pushFinding(chunk, {
            ruleId: 'ZD005',
            severity: 'ERROR',
            lockLevel: 'ACCESS EXCLUSIVE (full table scan)',
            message: `SET NOT NULL on column "${colName}" performs a full table scan under ACCESS EXCLUSIVE unless backed by a validated CHECK (${colName} IS NOT NULL) constraint (PostgreSQL 12+).`,
            remediation: `1) ALTER TABLE ${alterMatch[1]} ADD CONSTRAINT chk_${colName}_nn CHECK (${colName} IS NOT NULL) NOT VALID; 2) ALTER TABLE ${alterMatch[1]} VALIDATE CONSTRAINT chk_${colName}_nn; 3) ALTER TABLE ${alterMatch[1]} ALTER COLUMN ${colName} SET NOT NULL;`,
          });
        }
      }
    }
  }

  const errorCount = findings.filter((f) => f.severity === 'ERROR').length;
  const warningCount = findings.filter((f) => f.severity === 'WARNING').length;

  return {
    passed: findings.length === 0,
    statementsChecked: chunks.length,
    hasActiveLockTimeout: lockTimeoutActive,
    errorCount,
    warningCount,
    findings,
  };
}

export const DDL_PRESETS: DdlPreset[] = [
  {
    id: 'unsafe-legacy',
    label: 'Unsafe Legacy Migration',
    badge: 'Unsafe',
    description: 'Missing lock_timeout, blocking CREATE INDEX, table-rewriting TYPE change, and unguarded SET NOT NULL.',
    sql: `-- Typical risky migration that causes OLTP lock queues in production
CREATE INDEX idx_orders_customer_status
  ON retail.orders (customer_id, status);

ALTER TABLE retail.orders
  ALTER COLUMN total_amount TYPE NUMERIC(14, 2);

ALTER TABLE retail.orders
  ADD CONSTRAINT chk_orders_positive CHECK (total_amount >= 0);

ALTER TABLE retail.orders
  ALTER COLUMN customer_id SET NOT NULL;`,
  },
  {
    id: 'safe-zero-downtime',
    label: 'Safe Zero-Downtime Migration',
    badge: 'Safe',
    description: 'Uses SET lock_timeout, CONCURRENTLY index creation, NOT VALID + VALIDATE CONSTRAINT, and validated NOT NULL gate.',
    sql: `-- Production-safe PostgreSQL 16 zero-downtime migration
SET lock_timeout = '3s';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_customer_status
  ON retail.orders (customer_id, status);

ALTER TABLE retail.orders
  ADD CONSTRAINT chk_orders_positive
  CHECK (total_amount >= 0) NOT VALID;

ALTER TABLE retail.orders
  VALIDATE CONSTRAINT chk_orders_positive;

ALTER TABLE retail.orders
  ADD CONSTRAINT chk_orders_customer_nn
  CHECK (customer_id IS NOT NULL) NOT VALID;

ALTER TABLE retail.orders
  VALIDATE CONSTRAINT chk_orders_customer_nn;

ALTER TABLE retail.orders
  ALTER COLUMN customer_id SET NOT NULL;`,
  },
  {
    id: 'approved-drop',
    label: 'Approved Column Deprecation',
    badge: 'Pattern',
    description: 'Demonstrates explicit -- lint-ignore: ZD004 approval after removing application references.',
    sql: `SET lock_timeout = '2s';

-- Ticket DBRE-418: legacy_channel_code unused since release v4.12
-- lint-ignore: ZD004
ALTER TABLE retail.orders
  DROP COLUMN IF EXISTS legacy_channel_code;`,
  },
];
