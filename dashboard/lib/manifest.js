// Writing a simulated run to disk in the layout the dashboard reads: one JSONL file per server, a
// client map, and an entry for the manifest. Shared by the fixture generator and the live simulator.

export const MANIFEST_FORMAT = "gdm-fleet-dashboard/1";

export const CONDITION_LABELS = {
  A: "No fleet limit",
  B: "Fleet admission: global and team caps",
  C: "Fleet admission: caps and two priorities",
};

/** Manifest entry for one simulated run; paths are relative to the manifest. */
export function runEntry(sim, { id, dir, label }) {
  const kill = sim.marks.find((m) => m.kind === "server_killed");
  return {
    id,
    label: label ?? CONDITION_LABELS[sim.condition] + (kill ? `, ${kill.server_id} killed` : ""),
    condition: sim.condition,
    run_id: sim.runId,
    started_at: sim.startedAt,
    clients: sim.clients,
    servers: sim.servers,
    client_policy: {
      kind: "simulated",
      description: `${sim.callsPerClient} fixed read-only queries each, one after another; busy is retried up to ${sim.maxRetries} times`,
      calls_per_client: sim.callsPerClient,
      max_retries: sim.maxRetries,
    },
    backend: {
      kind: "model",
      description: `a model, ${sim.db.base_exec_ms} ms per query alone, slower above ${sim.db.capacity} at once, ${sim.db.query_timeout_ms / 1000} s statement timeout`,
      delay_ms: sim.db.base_exec_ms,
      query_timeout_ms: sim.db.query_timeout_ms,
    },
    fleet: sim.fleet,
    events: sim.servers.map((s) => `${dir}/events-${s}.jsonl`),
    client_map: `${dir}/clients.jsonl`,
    marks: sim.marks,
  };
}

/** Lines of each file of a run, in write order: {path, t, text}. */
export function runFiles(sim, dir) {
  const out = [];
  for (const e of sim.events) out.push({ path: `${dir}/events-${e.file}.jsonl`, t: e.t, text: JSON.stringify(e.line) });
  for (const c of sim.clientLines) out.push({ path: `${dir}/clients.jsonl`, t: c.t, text: JSON.stringify(c.line) });
  return out;
}
