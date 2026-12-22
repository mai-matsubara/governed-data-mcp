// The fleet event log, JSONL v1 (ADR 0014, "Event log"): one check per line.
// Works in Node and in the browser (no imports).

export const EVENTS = [
  "requested",
  "queued",
  "admitted",
  "started",
  "finished",
  "rejected",
  "timed_out",
  "slot_reclaimed",
];

export const FIELDS = [
  "v",
  "ts",
  "run_id",
  "server_id",
  "seq",
  "event",
  "request_id",
  "agent_id",
  "team",
  "priority",
  "aged",
  "reason_code",
  "queue_wait_ms",
  "exec_ms",
  "in_flight",
  "team_in_flight",
];

const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const BUSY = ["FLEET_BUSY", "TEAM_BUSY"];
const REASONS = {
  queued: [null, ...BUSY], // which cap made the call wait, when the server knows
  finished: ["ok", "error", "LEASE_LOST"],
  rejected: [...BUSY, "LEASE_LOST"],
  timed_out: BUSY,
  slot_reclaimed: ["LEASE_EXPIRED"],
};

const isInt = (x) => Number.isInteger(x) && x >= 0;
const isNum = (x) => typeof x === "number" && Number.isFinite(x) && x >= 0;
const isStr = (x) => typeof x === "string" && x.length > 0;

/**
 * Check one parsed line. Returns a list of problems; empty means valid.
 * Unknown fields are reported as problems too: v1 is a closed set, and a new field means a new version.
 * @param {unknown} e
 * @returns {string[]}
 */
export function validateEvent(e) {
  const errs = [];
  if (e === null || typeof e !== "object" || Array.isArray(e)) return ["not a JSON object"];
  for (const f of FIELDS) if (!(f in e)) errs.push(`missing field ${f}`);
  for (const f of Object.keys(e)) if (!FIELDS.includes(f)) errs.push(`unknown field ${f}`);
  if (e.v !== 1) errs.push("v must be 1");
  if (typeof e.ts !== "string" || !TS.test(e.ts) || Number.isNaN(Date.parse(e.ts)))
    errs.push("ts must be ISO 8601 UTC with milliseconds");
  if (!isStr(e.run_id)) errs.push("run_id must be a non-empty string");
  if (!isStr(e.server_id)) errs.push("server_id must be a non-empty string");
  if (!isInt(e.seq)) errs.push("seq must be a non-negative integer");
  if (!EVENTS.includes(e.event)) errs.push(`event must be one of ${EVENTS.join(", ")}`);
  if (!isStr(e.request_id)) errs.push("request_id must be a non-empty string");
  if (e.agent_id !== null && !isStr(e.agent_id)) errs.push("agent_id must be a string or null");
  if (e.team !== null && !isStr(e.team)) errs.push("team must be a string or null");
  if (e.priority !== "high" && e.priority !== "low") errs.push("priority must be high or low");
  if (typeof e.aged !== "boolean") errs.push("aged must be a boolean");
  if (e.aged === true && e.priority === "high") errs.push("aged applies to low-priority calls only");
  for (const f of ["queue_wait_ms", "exec_ms"]) {
    if (e[f] !== null && !isNum(e[f])) errs.push(`${f} must be a non-negative number or null`);
  }
  for (const f of ["in_flight", "team_in_flight"]) {
    if (e[f] !== null && !isInt(e[f])) errs.push(`${f} must be a non-negative integer or null`);
  }
  if (e.reason_code !== null && typeof e.reason_code !== "string") errs.push("reason_code must be a string or null");

  // Per-event requirements
  const allowed = REASONS[e.event];
  if (allowed) {
    if (!allowed.includes(e.reason_code)) errs.push(`reason_code on ${e.event} must be one of ${allowed.join(", ")}`);
  } else if (EVENTS.includes(e.event) && e.reason_code !== null) {
    errs.push(`reason_code must be null on ${e.event}`);
  }
  if (["admitted", "rejected", "timed_out"].includes(e.event) && e.queue_wait_ms === null)
    errs.push(`queue_wait_ms is required on ${e.event}`);
  if (e.event === "finished" && e.exec_ms === null) errs.push("exec_ms is required on finished");
  if (e.event === "admitted" && e.in_flight === null) errs.push("in_flight is required on admitted");
  if (e.event === "admitted" && e.team !== null && e.team_in_flight === null)
    errs.push("team_in_flight is required on admitted when the call has a team");
  if (
    typeof e.in_flight === "number" &&
    typeof e.team_in_flight === "number" &&
    e.team_in_flight > e.in_flight
  )
    errs.push("team_in_flight cannot exceed in_flight");
  return errs;
}

/**
 * Parse and check a JSONL text. Blank lines are skipped.
 * @param {string} text
 * @returns {{events: object[], errors: {line: number, errors: string[]}[]}}
 */
export function parseJsonl(text) {
  const events = [];
  const errors = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      errors.push({ line: i + 1, errors: ["not valid JSON"] });
      continue;
    }
    const errs = validateEvent(obj);
    if (errs.length) errors.push({ line: i + 1, errors: errs });
    else events.push(obj);
  }
  return { events, errors };
}

/**
 * Check ordering inside one server's file: seq strictly increases. ts may go back: `finished` is
 * written once its slot is freed, with ts = when the database work ended (ADR 0014), so a line can
 * carry an earlier ts than the one before it. Readers merge by (ts, server_id, seq).
 * @param {object[]} events in file order
 */
export function checkFileOrder(events) {
  const errs = [];
  for (let i = 1; i < events.length; i++) {
    const a = events[i - 1];
    const b = events[i];
    if (b.seq <= a.seq) errs.push(`seq does not increase at ${b.request_id} (${a.seq} then ${b.seq})`);
  }
  return errs;
}
