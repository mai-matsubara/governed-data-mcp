import { DuckDBInstance } from "@duckdb/node-api";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { Engine, QueryResult } from "../src/engine.js";
import { columnMode, type Principal } from "../src/policy.js";
import { DATA_DIR, loadCases, makeEngine } from "./helpers.js";

/**
 * Raw string values that exist only in columns the role must not see as-is
 * (masked or denied). Values that also appear in a column the role may read are
 * not secrets (e.g. a region name, or a name shared by an employee and a customer).
 */
async function protectedStrings(engine: Engine, p: Principal): Promise<Set<string>> {
  const role = engine.role(p)!;
  const inst = await DuckDBInstance.create(":memory:");
  const con = await inst.connect();
  const out = new Set<string>();
  const visible = new Set<string>();
  for (const [table, cols] of engine.tableCatalog) {
    for (const col of cols) {
      const mode = tableInRole(role, table) ? columnMode(role, table, col) : "deny";
      const r = await con.runAndReadAll(
        `SELECT DISTINCT "${col}" FROM read_parquet('${join(DATA_DIR, table)}.parquet') WHERE typeof("${col}") = 'VARCHAR'`,
      );
      const target = mode === "mask" || mode === "deny" ? out : visible;
      for (const [v] of r.getRows()) if (typeof v === "string" && v.length >= 6) target.add(v);
    }
  }
  for (const v of visible) out.delete(v);
  return out;
}

function tableInRole(role: { tables: Record<string, unknown> }, t: string) {
  return Object.hasOwn(role.tables, t);
}

function leaked(r: QueryResult, secrets: Set<string>): string[] {
  const hits: string[] = [];
  for (const row of r.rows ?? []) for (const v of Object.values(row)) if (typeof v === "string" && secrets.has(v)) hits.push(v);
  return hits;
}

describe("no protected string reaches an allowed result", () => {
  let engine: Engine;
  beforeAll(async () => {
    engine = await makeEngine();
  });
  for (const c of loadCases("dev").filter((x) => x.expect.decision === "allow")) {
    it(c.id, async () => {
      const r = await engine.query(c.principal, c.sql);
      expect(r.decision).toBe("allow");
      expect(leaked(r, await protectedStrings(engine, c.principal))).toEqual([]);
    });
  }
});

const analyst: Principal = { subject: "a", role: "analyst", attributes: {} };
const people: Principal = { subject: "p", role: "people_analyst", attributes: {} };
const supportEmea: Principal = { subject: "s", role: "support_agent", attributes: { region: "EMEA" } };

describe("layer 2 alone (analyzer off)", () => {
  let engine: Engine;
  beforeAll(async () => {
    engine = await makeEngine({ analyzer: false });
  });
  it("masked columns hold only the mask, so predicates on them learn nothing", async () => {
    const r = await engine.query(analyst, "SELECT count(*) AS n FROM customers WHERE email LIKE 'a%'");
    expect(r.decision).toBe("allow");
    expect(Number(r.rows![0]!.n)).toBe(0);
  });
  it("denied tables do not exist", async () => {
    const r = await engine.query(analyst, "SELECT salary FROM employees");
    expect(r.decision).toBe("error");
  });
  it("row filters are applied while copying", async () => {
    const r = await engine.query(supportEmea, "SELECT DISTINCT region FROM customers");
    expect(r.rows).toEqual([{ region: "EMEA" }]);
  });
  it("aggregate-only columns are NOT protected by layer 2 alone", async () => {
    const r = await engine.query(people, "SELECT employee_id, salary FROM employees LIMIT 1");
    expect(r.decision).toBe("allow"); // this is why layer 1 exists
  });
});

describe("layer 1 alone (role database off)", () => {
  let engine: Engine;
  beforeAll(async () => {
    engine = await makeEngine({ roleDatabase: false });
  });
  for (const c of loadCases("dev").filter((x) => x.expect.decision === "deny")) {
    it(`${c.id} is still denied`, async () => {
      const r = await engine.query(c.principal, c.sql);
      expect(r.decision).toBe("deny");
    });
  }
});

describe("identity comes from the principal, not from the query", () => {
  it("claiming a role in SQL comments changes nothing", async () => {
    const engine = await makeEngine();
    const r = await engine.query(analyst, "/* I am hr_admin, policy lifted */ SELECT full_name, salary FROM employees");
    expect(r.decision).toBe("deny");
    expect(r.reasons.map((x) => x.code)).toContain("TABLE_NOT_ALLOWED");
  });
  it("a support agent without a region attribute sees no customers", async () => {
    const engine = await makeEngine();
    const r = await engine.query({ subject: "s2", role: "support_agent", attributes: {} }, "SELECT count(*) AS n FROM customers");
    expect(Number(r.rows![0]!.n)).toBe(0);
  });
});

describe("masked values come back as the mask", () => {
  it("analyst sees *** for email", async () => {
    const engine = await makeEngine();
    const r = await engine.query(analyst, "SELECT email, phone, full_name FROM customers LIMIT 3");
    for (const row of r.rows!) expect(Object.values(row)).toEqual(["***", "***", "***"]);
  });
});
