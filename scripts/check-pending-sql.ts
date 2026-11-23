/**
 * Reports which `docs/sql/*.sql` scripts a database has NOT applied yet.
 *
 * Why this exists: `npm run db:migrate` only replays `backend/drizzle/`
 * (`migrate.ts` → `migrationsFolder: './drizzle'`). The numbered scripts in
 * `docs/sql/` are hand-run per environment, so a deployed database can silently
 * lag behind the code. This tool parses every `docs/sql` file for the objects it
 * creates (tables, columns, indexes, constraints, types) — and, for drop-only
 * files such as `048_drop_packet_text_ocr.sql`, the objects it removes — then
 * checks them against the live catalog of the connected database.
 *
 * Usage (from `backend/`):
 *   npm run db:check-sql                                  # DATABASE_URL from .env
 *   DATABASE_URL=postgres://… npm run db:check-sql        # against another DB
 *   npm run db:check-sql -- --verbose                     # also list applied files
 *   npm run db:check-sql -- --emit-sql scripts/pending-sql-probe.sql
 *                                                         # plain-SQL probe for psql-only hosts
 *
 * Exit code: 0 when nothing needs running, 1 when a pending script should be
 * applied (so it can gate a deploy). Baseline `001` drift alone does not fail.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import pg from 'pg';

/** `backend/scripts/` → repo root → `docs/sql/`. */
const SQL_DIR = fileURLToPath(new URL('../../docs/sql/', import.meta.url));

/** Never checked: greenfield bootstrap and destructive data-reset helpers. */
const SKIP_FILES = new Set(['000_full_schema.sql', 'reset_all_data.sql', 'reset_shop_data.sql']);

/**
 * Checked, but never recommended for re-running: `001` is the bootstrap script
 * (`CREATE TABLE` without `IF NOT EXISTS`), so on an existing database its
 * missing objects mean "bootstrapped by another path", not "run this file".
 */
const BASELINE_FILES = new Set(['001_initial_schema.sql']);

type CheckKind = 'table' | 'index' | 'column' | 'constraint' | 'type';

interface Check {
  /** File name inside `docs/sql/`, e.g. `047_product_scan_profiles.sql`. */
  file: string;
  kind: CheckKind;
  /** Table / index / column / constraint / type name. */
  object: string;
  /** Owning table for `column` and `constraint` checks. */
  table?: string;
  /** `true` = the script creates the object, `false` = the script drops it. */
  expectPresent: boolean;
}

interface Catalog {
  tables: Set<string>;
  indexes: Set<string>;
  /** `${table}.${column}` */
  columns: Set<string>;
  constraints: Set<string>;
  types: Set<string>;
}

interface FileStatus {
  file: string;
  checks: number;
  ok: number;
  problems: string[];
  /** Constraint-name checks: advisory, they differ when a DB was created by `db:push`. */
  advisories: string[];
  status: 'APPLIED' | 'PARTIAL' | 'MISSING';
}

function key(check: Pick<Check, 'kind' | 'object'>): string {
  return `${check.kind}:${check.object}`;
}

function unquote(identifier: string): string {
  return identifier.replace(/"/g, '').split('.').pop() ?? identifier;
}

function quote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Drops `--` line comments and block comments. */
function stripComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

/** Drops `DO $$ … $$` / `$tag$ … $tag$` bodies — procedural blocks can't be checked statically. */
function stripDollarBodies(sql: string): string {
  return sql.replace(/\$[A-Za-z_]*\$[\s\S]*?\$[A-Za-z_]*\$/g, " '' ");
}

/**
 * Extracts every object a script creates or drops. Text is lower-cased, so
 * identifiers are compared in their normalised (PostgreSQL-folded) form.
 */
function parseChecks(file: string, raw: string): Check[] {
  const found: Check[] = [];
  const text = stripDollarBodies(stripComments(raw)).toLowerCase();

  for (const part of text.split(';')) {
    // Double quotes are stripped so `ALTER TABLE "warranty_claims"` parses like the
    // unquoted form; every quoted identifier in `docs/sql` is plain snake_case.
    const statement = part.replace(/\s+/g, ' ').replace(/"/g, '').trim();
    if (!statement) continue;

    const createTable =
      /^create (?:unlogged )?table (?:if not exists )?([a-z_][a-z0-9_.]*)/.exec(statement);
    if (createTable) {
      found.push({ file, kind: 'table', object: unquote(createTable[1]), expectPresent: true });
    }

    const createType = /^create type ([a-z_][a-z0-9_.]*)/.exec(statement);
    if (createType) {
      found.push({ file, kind: 'type', object: unquote(createType[1]), expectPresent: true });
    }

    const createIndex =
      /^create (?:unique )?index (?:concurrently )?(?:if not exists )?([a-z_][a-z0-9_]*)/.exec(
        statement,
      );
    if (createIndex) {
      found.push({ file, kind: 'index', object: createIndex[1], expectPresent: true });
    }

    const dropIndex =
      /^drop index (?:concurrently )?(?:if exists )?([a-z_][a-z0-9_]*)/.exec(statement);
    if (dropIndex) {
      found.push({ file, kind: 'index', object: dropIndex[1], expectPresent: false });
    }

    const dropTable = /^drop table (?:if exists )?([a-z_][a-z0-9_.]*)/.exec(statement);
    if (dropTable) {
      found.push({ file, kind: 'table', object: unquote(dropTable[1]), expectPresent: false });
    }

    const alter = /^alter table (?:if exists )?(?:only )?([a-z_][a-z0-9_.]*)/.exec(statement);
    if (!alter) continue;
    const table = unquote(alter[1]);

    for (const match of statement.matchAll(/\badd column (?:if not exists )?([a-z_][a-z0-9_]*)/g)) {
      found.push({ file, kind: 'column', object: match[1], table, expectPresent: true });
    }
    for (const match of statement.matchAll(/\bdrop column (?:if exists )?([a-z_][a-z0-9_]*)/g)) {
      found.push({ file, kind: 'column', object: match[1], table, expectPresent: false });
    }
    for (const match of statement.matchAll(/\badd constraint ([a-z_][a-z0-9_]*)/g)) {
      found.push({ file, kind: 'constraint', object: match[1], table, expectPresent: true });
    }
    for (const match of statement.matchAll(/\bdrop constraint (?:if exists )?([a-z_][a-z0-9_]*)/g)) {
      found.push({ file, kind: 'constraint', object: match[1], table, expectPresent: false });
    }
  }

  // Collapse duplicates (e.g. `014` drops and re-adds the same constraint):
  // the last occurrence in a file wins, which is the script's end state.
  return [...new Map(found.map((check) => [key(check), check])).values()];
}

/**
 * A "drop" is only meaningful until something re-creates the object. `003` drops a
 * constraint that `004` restores, so `003`'s drop check is superseded and ignored.
 */
function dropSuperseded(checks: Check[]): Check[] {
  const lastCreate = new Map<string, string>();
  for (const check of checks) {
    if (!check.expectPresent) continue;
    const seen = lastCreate.get(key(check));
    if (!seen || seen < check.file) lastCreate.set(key(check), check.file);
  }
  return checks.filter((check) => {
    if (check.expectPresent) return true;
    const created = lastCreate.get(key(check));
    return !created || created < check.file;
  });
}

function collectChecks(): { checks: Check[]; files: string[] } {
  const files = readdirSync(SQL_DIR)
    .filter((file) => file.endsWith('.sql') && !SKIP_FILES.has(file))
    .sort();

  const all: Check[] = [];
  for (const file of files) {
    all.push(...parseChecks(file, readFileSync(resolve(SQL_DIR, file), 'utf8')));
  }
  return { checks: dropSuperseded(all), files };
}

async function loadCatalog(client: pg.PoolClient): Promise<Catalog> {
  const relations = await client.query<{ relname: string; relkind: string }>(
    `SELECT r.relname, r.relkind
       FROM pg_class r
       JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = current_schema()`,
  );
  const columns = await client.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = current_schema()`,
  );
  const constraints = await client.query<{ conname: string }>(
    `SELECT k.conname
       FROM pg_constraint k
       JOIN pg_namespace n ON n.oid = k.connamespace
      WHERE n.nspname = current_schema()`,
  );
  const types = await client.query<{ typname: string }>(
    `SELECT t.typname
       FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = current_schema()`,
  );

  return {
    tables: new Set(
      relations.rows
        .filter((row) => ['r', 'p', 'v', 'm', 'f'].includes(row.relkind))
        .map((row) => row.relname),
    ),
    indexes: new Set(relations.rows.filter((row) => row.relkind === 'i').map((row) => row.relname)),
    columns: new Set(columns.rows.map((row) => `${row.table_name}.${row.column_name}`)),
    constraints: new Set(constraints.rows.map((row) => row.conname)),
    types: new Set(types.rows.map((row) => row.typname)),
  };
}

function isPresent(check: Check, catalog: Catalog): boolean {
  switch (check.kind) {
    case 'table':
      return catalog.tables.has(check.object);
    case 'index':
      return catalog.indexes.has(check.object);
    case 'column':
      return catalog.columns.has(`${check.table}.${check.object}`);
    case 'constraint':
      return catalog.constraints.has(check.object);
    case 'type':
      return catalog.types.has(check.object);
  }
}

function describe(check: Check): string {
  const owner = check.table ? `${check.table}.` : '';
  return `${check.kind} ${owner}${check.object}`;
}

function buildStatuses(checks: Check[], catalog: Catalog): FileStatus[] {
  const byFile = new Map<string, FileStatus>();
  for (const check of checks) {
    const entry = byFile.get(check.file) ?? {
      file: check.file,
      checks: 0,
      ok: 0,
      problems: [],
      advisories: [],
      status: 'APPLIED' as const,
    };
    const present = isPresent(check, catalog);
    if (check.kind === 'constraint') {
      // A DB created by `drizzle-kit push` has the same constraints under different
      // names, so a missing name is a hint, not proof the script was never applied.
      if (present !== check.expectPresent) {
        entry.advisories.push(`${describe(check)} ${check.expectPresent ? 'not found (name?)' : 'still exists'}`);
      }
    } else {
      entry.checks += 1;
      if (present === check.expectPresent) {
        entry.ok += 1;
      } else {
        entry.problems.push(`${describe(check)} ${check.expectPresent ? 'is missing' : 'still exists'}`);
      }
    }
    byFile.set(check.file, entry);
  }
  return [...byFile.values()].map((entry) => {
    if (entry.problems.length === 0) return { ...entry, status: 'APPLIED' };
    return { ...entry, status: entry.ok === 0 ? 'MISSING' : 'PARTIAL' };
  });
}

function emitProbeSql(checks: Check[]): string {
  // Constraint names are excluded: they differ on DBs created by `drizzle-kit push`
  // (the TS reporter keeps them as advisories instead of pass/fail signals).
  const rows = checks
    .filter((check) => check.kind !== 'constraint')
    .map(
      (check) =>
        `  (${quote(check.file)}, ${quote(check.kind)}, ${quote(check.object)}, ${quote(
          check.table ?? '',
        )}, ${check.expectPresent})`,
    )
    .join(',\n');

  return `-- Generated by backend/scripts/check-pending-sql.ts — do not edit by hand.
-- Read-only: reports, per docs/sql script, whether its objects exist in this database.
-- Run with:  psql "$DATABASE_URL" -f backend/scripts/pending-sql-probe.sql
WITH checks(file, kind, obj, tbl, expect) AS (
  VALUES
${rows}
),
evaluated AS (
  SELECT c.*,
    CASE c.kind
      WHEN 'table' THEN EXISTS (
        SELECT 1 FROM pg_class r JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = current_schema() AND r.relname = c.obj
          AND r.relkind IN ('r', 'p', 'v', 'm', 'f'))
      WHEN 'index' THEN EXISTS (
        SELECT 1 FROM pg_class r JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = current_schema() AND r.relname = c.obj AND r.relkind = 'i')
      WHEN 'column' THEN EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = c.tbl AND column_name = c.obj)
      WHEN 'constraint' THEN EXISTS (
        SELECT 1 FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace
        WHERE n.nspname = current_schema() AND k.conname = c.obj)
      WHEN 'type' THEN EXISTS (
        SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = current_schema() AND t.typname = c.obj)
      ELSE false
    END AS present
  FROM checks c
)
SELECT file,
       count(*) AS checks,
       count(*) FILTER (WHERE present = expect) AS ok,
       CASE
         WHEN count(*) FILTER (WHERE present = expect) = count(*) THEN 'APPLIED'
         WHEN count(*) FILTER (WHERE present) = 0 THEN 'MISSING'
         ELSE 'PARTIAL'
       END AS status
FROM evaluated
GROUP BY file
ORDER BY file;
`;
}
async function main(): Promise<void> {
  config({ path: resolve(process.cwd(), '.env') });

  const args = process.argv.slice(2);
  const verbose = args.includes('--verbose');
  const emitAt = args.indexOf('--emit-sql');
  const emitPath = emitAt >= 0 ? args[emitAt + 1] : undefined;

  const { checks, files } = collectChecks();

  if (emitPath) {
    const target = resolve(process.cwd(), emitPath);
    writeFileSync(target, emitProbeSql(checks), 'utf8');
    console.log(`Wrote plain-SQL probe (${checks.length} checks) → ${target}`);
    return;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set. Add it to backend/.env or pass it inline.');
  }

  const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 10_000 });
  try {
    const client = await pool.connect();
    try {
      const identity = await client.query<{ db: string; schema: string; host: string }>(
        `SELECT current_database() AS db, current_schema() AS schema,
                COALESCE(inet_server_addr()::text, 'local') AS host`,
      );
      const { db, schema, host } = identity.rows[0];
      const catalog = await loadCatalog(client);
      const statuses = buildStatuses(checks, catalog);
      const pending = statuses.filter((row) => row.status !== 'APPLIED');
      const runnable = pending.filter((row) => !BASELINE_FILES.has(row.file));
      const baselineDrift = pending.filter((row) => BASELINE_FILES.has(row.file));
      const manual = files.filter((file) => {
        const row = statuses.find((candidate) => candidate.file === file);
        return !row || row.checks === 0;
      });

      console.log(`Database : ${db} (schema ${schema}, server ${host})`);
      console.log(`Scripts  : ${files.length} in docs/sql, ${statuses.length} with checkable objects`);
      console.log(`${'SCRIPT'.padEnd(48)} ${'STATUS'.padEnd(8)} OK`);
      console.log('-'.repeat(70));

      for (const row of statuses) {
        if (row.checks === 0) {
          for (const advisory of row.advisories) console.log(`advisory ${row.file}: ${advisory}`);
          continue;
        }
        if (!verbose && row.status === 'APPLIED') continue;
        console.log(`${row.file.padEnd(48)} ${row.status.padEnd(8)} ${row.ok}/${row.checks}`);
        for (const problem of row.problems) console.log(`    ↳ ${problem}`);
        for (const advisory of row.advisories) console.log(`    ↳ advisory: ${advisory}`);
      }

      if (manual.length > 0) {
        console.log(
          `\nNot auto-checkable (constraints/DML only — verify by hand): ${manual.join(', ')}`,
        );
      }

      if (pending.length === 0) {
        console.log('\nAll docs/sql scripts are applied. Nothing to run.');
      } else {
        if (baselineDrift.length > 0) {
          console.log(
            `\nBASELINE DRIFT — do NOT re-run these on a live DB (not idempotent): ${baselineDrift
              .map((row) => row.file)
              .join(', ')}`,
          );
          console.log('  Objects listed above are missing because the DB was bootstrapped another way.');
        }
        if (runnable.length > 0) {
          console.log('\nPENDING — run in this order from the repo root:');
          for (const row of runnable) {
            console.log(`  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/sql/${row.file}`);
          }
          console.log('\nThen re-check: npm run db:check-sql');
        }
      }

      process.exitCode = runnable.length === 0 ? 0 : 1;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

