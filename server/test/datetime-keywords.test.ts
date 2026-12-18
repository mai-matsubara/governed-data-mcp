/**
 * Bare date and time keywords. DuckDB parses `current_date` without parentheses as a column
 * reference and binds it as the date only when no column of that name exists; the analyzer must
 * do the same, neither denying a correct query nor letting a column hide behind the name.
 */
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { Engine } from "../src/engine.js";
import { loadDirectory, lookupPrincipal } from "../src/identity.js";
import { loadPolicy } from "../src/policy.js";
import { makeEngine, POLICY_PATH, requireData, ROOT } from "./helpers.js";

const dir = () => loadDirectory(join(ROOT, "config", "principals.yaml"), loadPolicy(POLICY_PATH));

describe("bare date and time keywords", () => {
  let engine: Engine;
  const cory = () => lookupPrincipal(dir(), "cory@vendor.example");
  beforeAll(async () => {
    requireData();
    engine = await makeEngine();
  });

  for (const kw of ["current_date", "CURRENT_DATE", "current_time", "current_timestamp", "localtime", "localtimestamp"]) {
    it(`${kw} is allowed and evaluated`, async () => {
      const r = await engine.query(cory(), `SELECT ${kw} AS t`);
      expect(r.decision).toBe("allow");
      expect(r.rows?.[0]?.t).toBeTruthy();
    });
  }

  it("the query that was denied before is allowed", async () => {
    const r = await engine.query(
      cory(),
      "SELECT COUNT(*) AS n FROM orders WHERE region = 'EMEA' AND order_date >= date_trunc('month', current_date - INTERVAL 1 MONTH) AND order_date < date_trunc('month', current_date)",
    );
    expect(r.decision).toBe("allow");
  });

  it("a column of that name wins, and its policy still applies", async () => {
    const r = await engine.query(cory(), "WITH t AS (SELECT amount AS current_date FROM orders) SELECT current_date FROM t");
    expect(r.decision).toBe("deny");
    expect(JSON.stringify(r.reasons)).toContain("amount");
  });

  it("other session names and unknown columns are still denied", async () => {
    for (const sql of ["SELECT current_user", "SELECT current_schema", "SELECT nosuch FROM orders", "SELECT orders.current_date FROM orders"]) {
      const r = await engine.query(cory(), sql);
      expect(r.decision, sql).toBe("deny");
    }
  });
});
