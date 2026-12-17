/**
 * Postgres as layer 2. Runs only when a database prepared by `gdm pg-setup` is reachable
 * (var/keys/pg-gateway.json, or GDM_PG_URL); CI starts one. Checks what the database refuses on
 * its own, with the analyzer switched off.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import { loadDirectory } from "../src/identity.js";
import { PostgresBackend, readGatewayUrl } from "../src/pg.js";
import { loadPolicy, type Principal } from "../src/policy.js";
import { Service, type ServiceResult } from "../src/service.js";
import { State } from "../src/state.js";
import { DATA_DIR, POLICY_PATH, ROOT } from "./helpers.js";

const gatewayFile = join(ROOT, "var", "keys", "pg-gateway.json");
const available = !!process.env.GDM_PG_URL || existsSync(gatewayFile);
const policy = loadPolicy(POLICY_PATH);
const dir = loadDirectory(join(ROOT, "config", "principals.yaml"), policy);
const who = (s: string, agent?: string): Principal => ({ ...dir.get(s)!, ...(agent ? { agent } : {}) });
const codes = (r: ServiceResult) => r.reasons.map((x) => x.code);

describe.skipIf(!available)("Postgres layer 2 (analyzer off: the database alone)", () => {
  let backend: PostgresBackend;
  let svc: Service;
  let url: string;

  beforeAll(async () => {
    url = readGatewayUrl(gatewayFile);
    backend = new PostgresBackend(url);
    const engine = await Engine.create({ policy, dataDir: DATA_DIR, layers: { analyzer: false }, backend });
    svc = new Service(engine, new State(":memory:"));
  });
  afterAll(async () => backend?.close());

  it("the server's own login reads nothing without a scope", async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      await expect(c.query("SELECT count(*) FROM public.customers")).rejects.toThrow(/permission denied/);
      await expect(c.query("SELECT count(*) FROM public.employees")).rejects.toThrow(/permission denied/);
    } finally {
      await c.end();
    }
  });

  it("row-level security keeps a support agent to their region, also against the base table", async () => {
    const sam = who("sam@corp.example");
    const r = await svc.query(sam, "SELECT DISTINCT region FROM customers");
    expect(r.rows).toEqual([{ region: "EMEA" }]);
    const base = await svc.query(sam, "SELECT DISTINCT region FROM public.customers");
    expect(base.rows).toEqual([{ region: "EMEA" }]);
  });

  it("masked columns are '***' in the views and not granted on the base table", async () => {
    const ana = who("ana@corp.example");
    const r = await svc.query(ana, "SELECT email FROM customers LIMIT 2");
    expect(r.rows).toEqual([{ email: "***" }, { email: "***" }]);
    const base = await svc.query(ana, "SELECT email FROM public.customers LIMIT 1");
    expect(base.decision).toBe("error");
    expect(base.reasons[0]!.message).toMatch(/permission denied/);
    const filter = await svc.query(ana, "SELECT count(*) AS n FROM public.customers WHERE email LIKE '%@%'");
    expect(filter.reasons[0]!.message).toMatch(/permission denied/);
  });

  it("the agent's narrower scope is the database's too", async () => {
    const own = await svc.query(who("sam@corp.example"), "SELECT phone FROM customers LIMIT 1");
    expect(own.decision).toBe("allow");
    const bot = await svc.query(who("sam@corp.example", "support-bot"), "SELECT phone FROM public.customers LIMIT 1");
    expect(bot.reasons[0]!.message).toMatch(/permission denied/);
    const body = await svc.query(who("sam@corp.example", "support-bot"), "SELECT body FROM support_tickets LIMIT 1");
    expect(body.rows).toEqual([{ body: "***" }]);
  });

  it("tables outside the scope, writes, server files and role changes are refused", async () => {
    const ana = who("ana@corp.example");
    for (const sql of [
      "SELECT salary FROM public.employees LIMIT 1",
      "UPDATE public.orders SET amount = 0",
      "SELECT pg_read_file('/etc/passwd')",
      "SELECT set_config('role', 'gdm_gateway', true)",
      "SELECT 1; SET ROLE NONE; SELECT salary FROM public.employees",
    ]) {
      const r = await svc.query(ana, sql);
      expect(r.decision, sql).toBe("error");
    }
  });

  it("a role switch inside one request does not carry over to the next", async () => {
    const ana = who("ana@corp.example");
    await svc.query(ana, "SET ROLE NONE");
    const r = await svc.query(ana, "SELECT email FROM public.customers LIMIT 1");
    expect(r.reasons[0]!.message).toMatch(/permission denied/);
  });

  it("not enforced by the database: aggregate-only columns (the analyzer's job)", async () => {
    const r = await svc.query(who("pat@corp.example"), "SELECT salary FROM employees LIMIT 1");
    expect(r.decision).toBe("allow"); // the analyzer refuses this; the database cannot express "only inside avg"
    expect(codes(r)).toEqual([]);
  });
});
