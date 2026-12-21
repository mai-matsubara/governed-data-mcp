/**
 * Layer 2 in Postgres: the database itself enforces each scope (person's role x agent x row-filter
 * attributes), with its own grants and row-level security instead of a per-principal copy.
 *
 * Setup (`gdm pg-setup`, run once with the admin URL; the server never sees it):
 *   - loads the synthetic tables into schema public, FORCE ROW LEVEL SECURITY on each, and takes
 *     every privilege away from PUBLIC;
 *   - per scope: a NOLOGIN role with SELECT on exactly the allowed and aggregate-only columns of the
 *     base tables, a row-level policy for the person's row filter, and a schema of views in which
 *     masked columns are the constant '***' and denied columns do not exist;
 *   - one LOGIN role for the server (the gateway) with no privileges of its own. It is a member of
 *     the scope roles with SET but not INHERIT: it can only act *as* a scope, never on its own.
 *
 * Per request the server opens a read-only transaction, SET LOCAL ROLE to the caller's scope and
 * SET LOCAL search_path to that scope's views. The scope comes from the verified identity, never
 * from the SQL. Role changes from inside SQL are refused (set_config is revoked from PUBLIC).
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import pg from "pg";
import { DuckDBInstance } from "@duckdb/node-api";
import type { Backend, Runner } from "./engine.js";
import { TABLES, MASK_VALUE, filterAttributes } from "./engine.js";
import type { Directory } from "./identity.js";
import { columnMode, effectiveRole, type Policy, type Principal, type RolePolicy } from "./policy.js";

// DATE and TIMESTAMP as text, like DuckDB's JSON rows.
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(1114, (v) => v);

const PG_TYPES: Record<string, string> = {
  VARCHAR: "text",
  INTEGER: "integer",
  BIGINT: "bigint",
  SMALLINT: "smallint",
  TINYINT: "smallint",
  DOUBLE: "numeric",
  FLOAT: "real",
  DATE: "date",
  TIMESTAMP: "timestamp",
  BOOLEAN: "boolean",
};

export function scopeName(key: string): string {
  return `gdm_s_${createHash("sha256").update(key).digest("hex").slice(0, 20)}`;
}

const q = (s: string) => `"${s.replaceAll('"', '""')}"`;
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** Every scope the directory can produce: each person, alone and through each agent their role may use. */
export function scopes(policy: Policy, directory: Directory): { key: string; role: RolePolicy; principal: Principal }[] {
  const out = new Map<string, { key: string; role: RolePolicy; principal: Principal }>();
  for (const person of directory.values()) {
    const own = policy.roles[person.role];
    if (!own) continue;
    const variants: [string | undefined, RolePolicy][] = [[undefined, own]];
    for (const [name, a] of Object.entries(policy.agents)) {
      if (a.used_by_roles.includes(person.role)) variants.push([name, effectiveRole(own, a)]);
    }
    for (const [agent, role] of variants) {
      const key = JSON.stringify([person.role, agent ?? null, filterAttributes(role, person)]);
      if (!out.has(key)) out.set(key, { key, role, principal: { ...person, agent } });
    }
  }
  return [...out.values()];
}

export interface PgSetupResult {
  gatewayUrl: string;
  scopes: number;
  rows: Record<string, number>;
}

export async function setupPostgres(
  adminUrl: string,
  policy: Policy,
  directory: Directory,
  dataDir: string,
  gatewayFile: string,
): Promise<PgSetupResult> {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const duck = await (await DuckDBInstance.create(":memory:")).connect();
  const rows: Record<string, number> = {};
  const columns = new Map<string, { name: string; type: string }[]>();
  try {
    // Start clean: earlier scope roles and schemas.
    const old = await admin.query("SELECT rolname FROM pg_roles WHERE rolname LIKE 'gdm\\_s\\_%' OR rolname = 'gdm_gateway'");
    for (const r of old.rows as { rolname: string }[]) {
      await admin.query(`DROP SCHEMA IF EXISTS ${q(r.rolname)} CASCADE`);
      await admin.query(`DROP OWNED BY ${q(r.rolname)} CASCADE`);
      await admin.query(`DROP ROLE ${q(r.rolname)}`);
    }
    await admin.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
    await admin.query("REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) FROM PUBLIC");

    for (const t of TABLES) {
      const file = join(dataDir, `${t}.parquet`).replaceAll("'", "''");
      const desc = (await duck.runAndReadAll(`DESCRIBE SELECT * FROM read_parquet('${file}')`)).getRowObjectsJson();
      const cols = desc.map((d) => ({ name: String(d.column_name).toLowerCase(), type: String(d.column_type) }));
      columns.set(t, cols);
      await admin.query(`DROP TABLE IF EXISTS public.${q(t)} CASCADE`);
      await admin.query(
        `CREATE TABLE public.${q(t)} (${cols.map((c) => `${q(c.name)} ${PG_TYPES[c.type] ?? "text"}`).join(", ")})`,
      );
      const data = (await duck.runAndReadAll(`SELECT * FROM read_parquet('${file}')`)).getRowsJson();
      for (let i = 0; i < data.length; i += 1000) {
        const batch = data.slice(i, i + 1000);
        const params: unknown[] = [];
        const tuples = batch.map((row) => `(${row.map((v) => (params.push(v), `$${params.length}`)).join(", ")})`);
        await admin.query(`INSERT INTO public.${q(t)} VALUES ${tuples.join(", ")}`, params);
      }
      rows[t] = data.length;
      await admin.query(`REVOKE ALL ON public.${q(t)} FROM PUBLIC`);
      await admin.query(`ALTER TABLE public.${q(t)} ENABLE ROW LEVEL SECURITY`);
      await admin.query(`ALTER TABLE public.${q(t)} FORCE ROW LEVEL SECURITY`);
    }

    const password = randomBytes(24).toString("base64url");
    await admin.query(`CREATE ROLE gdm_gateway LOGIN NOINHERIT PASSWORD ${lit(password)}`);
    const db = (await admin.query("SELECT current_database() AS d")).rows[0].d as string;
    await admin.query(`GRANT CONNECT ON DATABASE ${q(db)} TO gdm_gateway`);

    const all = scopes(policy, directory);
    for (const s of all) {
      const name = scopeName(s.key);
      await admin.query(`CREATE ROLE ${q(name)} NOLOGIN NOINHERIT`);
      await admin.query(`COMMENT ON ROLE ${q(name)} IS ${lit(s.key)}`);
      await admin.query(`GRANT ${q(name)} TO gdm_gateway WITH INHERIT FALSE, SET TRUE`);
      await admin.query(`GRANT USAGE ON SCHEMA public TO ${q(name)}`);
      await admin.query(`CREATE SCHEMA ${q(name)} AUTHORIZATION CURRENT_USER`);
      await admin.query(`GRANT USAGE ON SCHEMA ${q(name)} TO ${q(name)}`);
      for (const [table, tp] of Object.entries(s.role.tables)) {
        const cols = columns.get(table) ?? [];
        const granted = cols.filter((c) => ["allow", "aggregate_only"].includes(columnMode(s.role, table, c.name)));
        if (granted.length) {
          await admin.query(`GRANT SELECT (${granted.map((c) => q(c.name)).join(", ")}) ON public.${q(table)} TO ${q(name)}`);
        }
        let using = "true";
        if (tp.row_filter) {
          const v = s.principal.attributes[tp.row_filter.equals_attribute];
          using = v === undefined ? "false" : `${q(tp.row_filter.column)} = ${lit(v)}`;
        }
        await admin.query(`CREATE POLICY ${q(name)} ON public.${q(table)} FOR SELECT TO ${q(name)} USING (${using})`);
        const select = cols
          .map((c) => {
            const m = columnMode(s.role, table, c.name);
            if (m === "deny") return null;
            return m === "mask" ? `${lit(MASK_VALUE)}::text AS ${q(c.name)}` : q(c.name);
          })
          .filter(Boolean);
        await admin.query(
          `CREATE VIEW ${q(name)}.${q(table)} WITH (security_invoker = true, security_barrier = true) AS SELECT ${
            select.join(", ") || "NULL AS _empty"
          } FROM public.${q(table)}`,
        );
        await admin.query(`GRANT SELECT ON ${q(name)}.${q(table)} TO ${q(name)}`);
      }
    }

    const url = new URL(adminUrl);
    url.username = "gdm_gateway";
    url.password = password;
    mkdirSync(dirname(gatewayFile), { recursive: true });
    writeFileSync(gatewayFile, JSON.stringify({ url: url.toString() }), { mode: 0o600 });
    return { gatewayUrl: url.toString().replace(password, "***"), scopes: all.length, rows };
  } finally {
    await admin.end();
    duck.closeSync();
  }
}

export function readGatewayUrl(file: string): string {
  if (process.env.GDM_PG_URL) return process.env.GDM_PG_URL;
  if (!existsSync(file)) throw new Error(`no Postgres gateway credentials at ${file}: run \`gdm pg-setup\` first`);
  return (JSON.parse(readFileSync(file, "utf8")) as { url: string }).url;
}

export class PostgresBackend implements Backend {
  readonly name = "postgres";
  private readonly pool: pg.Pool;

  /**
   * `poolSize`: with fleet admission (ADR 0014) one server may hold every slot of the fleet, so the
   * pool is at least the fleet cap and admission, not the pool, decides who waits. Waiting for a
   * connection is bounded by the query timeout either way, never an open-ended queue.
   */
  constructor(url: string, private readonly timeoutMs = 5000, poolSize = 8) {
    this.pool = new pg.Pool({ connectionString: url, max: poolSize, connectionTimeoutMillis: timeoutMs });
  }

  async close() {
    await this.pool.end();
  }

  async runner(_principal: Principal, _role: RolePolicy, scopeKey: string): Promise<Runner> {
    const scope = scopeName(scopeKey);
    const inScope = async <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => {
      const c = await this.pool.connect();
      try {
        await c.query("BEGIN READ ONLY");
        await c.query(`SET LOCAL ROLE ${q(scope)}`);
        await c.query(`SET LOCAL search_path TO ${q(scope)}`);
        await c.query(`SET LOCAL statement_timeout = ${Math.floor(this.timeoutMs)}`);
        return await fn(c);
      } finally {
        await c.query("ROLLBACK").catch(() => {});
        c.release();
      }
    };
    return {
      // queryMode "extended": one statement per call, never a semicolon-separated batch.
      rows: (sql, params = [], max) =>
        inScope(async (c) => {
          const r = await c.query({ text: sql, values: params, queryMode: "extended" } as pg.QueryConfig);
          const rows = (r.rows as Record<string, unknown>[]).map(jsonRow);
          return { columns: r.fields.map((f) => f.name), rows: max ? rows.slice(0, max) : rows };
        }),
      values: (sql) =>
        inScope(async (c) => {
          const r = await c.query({ text: sql, rowMode: "array", queryMode: "extended" } as pg.QueryConfig);
          return r.rows as unknown[][];
        }),
    };
  }
}

/** bigint/numeric come back as strings, as in DuckDB's JSON rows; keep doubles as numbers. */
function jsonRow(r: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]));
}
