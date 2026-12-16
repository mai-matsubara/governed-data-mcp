import { describe, expect, it } from "vitest";
import { checkPolicyAgainstCatalog, columnMode, loadPolicy, PolicySchema } from "../src/policy.js";
import { POLICY_PATH } from "./helpers.js";

describe("policy file", () => {
  const policy = loadPolicy(POLICY_PATH);

  it("unlisted tables and columns are denied", () => {
    const analyst = policy.roles.analyst!;
    expect(columnMode(analyst, "employees", "salary")).toBe("deny");
    expect(columnMode(policy.roles.contractor!, "orders", "amount")).toBe("deny");
    expect(columnMode(analyst, "customers", "email")).toBe("mask");
    expect(columnMode(analyst, "customers", "segment")).toBe("allow");
  });

  it("rejects unknown keys and modes", () => {
    expect(() => PolicySchema.parse({ version: 1, defaults: { min_group_size: 5, max_rows: 10, queries_per_day: 10, rows_per_day: 100 }, roles: { r: { tables: { t: { columns: { a: "maybe" } } } } } })).toThrow();
    expect(() => PolicySchema.parse({ version: 1, defaults: { min_group_size: 5, max_rows: 10, queries_per_day: 10, rows_per_day: 100 }, roles: { r: { tabels: {} } } })).toThrow();
  });

  it("a typo in a table or column name is reported, not ignored", () => {
    const bad = PolicySchema.parse({
      version: 1,
      defaults: { min_group_size: 5, max_rows: 10, queries_per_day: 10, rows_per_day: 100 },
      roles: { r: { tables: { order: { columns: { "*": "allow" } }, customers: { columns: { emial: "mask" } } } } },
    });
    const catalog = new Map([["customers", ["customer_id", "email"]]]);
    expect(checkPolicyAgainstCatalog(bad, catalog)).toEqual(["role r: unknown table order", "role r: unknown column customers.emial"]);
  });
});
