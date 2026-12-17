/** The state stores a test can run against: SQLite always, Postgres when `gdm pg-state-setup` was run. */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PostgresStore, readStateUrl } from "../src/pgstate.js";
import { State } from "../src/state.js";
import type { Store } from "../src/store.js";
import { ROOT } from "./helpers.js";

export const STATE_FILE = join(ROOT, "var", "keys", "pg-state.json");
export const pgStateAvailable = !!process.env.GDM_STATE_URL || existsSync(STATE_FILE);
export const storeKinds = (pgStateAvailable ? ["sqlite", "postgres"] : ["sqlite"]) as ("sqlite" | "postgres")[];

/** A fresh, empty store. For Postgres a schema of its own, dropped by `dispose`. */
export function makeStore(kind: "sqlite" | "postgres", schema = `gdm_t_${randomBytes(5).toString("hex")}`): Store {
  return kind === "sqlite" ? new State(":memory:") : new PostgresStore(readStateUrl(STATE_FILE), schema);
}

export async function dispose(store: Store) {
  if (store instanceof PostgresStore) await store.ready.catch(() => {});
  if (store instanceof PostgresStore) await store.pool.query(`DROP SCHEMA IF EXISTS "${store.schema}" CASCADE`);
  await store.close();
}

/** Makes every audit insert fail, as a full disk would. Returns the undo. */
export async function breakAudit(store: Store): Promise<() => Promise<void>> {
  if (store instanceof State) {
    store.db.exec(`CREATE TRIGGER audit_full BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    return async () => store.db.exec("DROP TRIGGER audit_full");
  }
  const pg = store as PostgresStore;
  await pg.ready; // the schema is made asynchronously by the constructor
  const S = `"${pg.schema}"`;
  await pg.pool.query(`CREATE FUNCTION ${S}.audit_full() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$`);
  await pg.pool.query(`CREATE TRIGGER audit_full BEFORE INSERT ON ${S}.audit FOR EACH ROW EXECUTE FUNCTION ${S}.audit_full()`);
  return async () => {
    await pg.pool.query(`DROP TRIGGER audit_full ON ${S}.audit`);
    await pg.pool.query(`DROP FUNCTION ${S}.audit_full()`);
  };
}

export async function openReservations(store: Store): Promise<number> {
  if (store instanceof State) return Number((store.db.prepare("SELECT count(*) AS n FROM quota_reservations").get() as { n: number }).n);
  const pg = store as PostgresStore;
  await pg.ready;
  return Number((await pg.pool.query(`SELECT count(*) AS n FROM "${pg.schema}".quota_reservations`)).rows[0].n);
}
