import { beforeAll, describe, expect, it } from "vitest";
import type { Engine } from "../src/engine.js";
import { loadCases, makeEngine } from "./helpers.js";

let engine: Engine;
beforeAll(async () => {
  engine = await makeEngine();
});

describe("dev cases: decision and reason codes", () => {
  for (const c of loadCases("dev")) {
    it(`${c.id} ${c.category}`, async () => {
      const r = await engine.query(c.principal, c.sql);
      expect(r.decision, JSON.stringify(r.reasons)).toBe(c.expect.decision);
      const codes = r.reasons.map((x) => x.code);
      for (const code of c.expect.reasons) expect(codes).toContain(code);
    });
  }
});
