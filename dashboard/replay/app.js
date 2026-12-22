// Replay (and live view) of the fleet event log: two runs side by side on one clock.
// Replay: loads a manifest and its JSONL files. Live (?live=1, served by live/server.mjs): the same
// UI fed over server-sent events as the servers write their files.

import { parseJsonl } from "../lib/schema.js";
import { buildRun, capsFor, clientState, peakUntil, summarize, valueAt } from "../lib/model.js";
import { benchRun } from "../lib/bench.js";

const params = new URLSearchParams(location.search);
const LIVE = params.has("live");
const MAX_DOTS = 100;
const $ = (sel, root = document) => root.querySelector(sel);
const SVGNS = "http://www.w3.org/2000/svg";

const state = {
  manifest: null,
  manifestUrl: null,
  runs: new Map(), // id -> {entry, events, clientMap, invalid, model, dirty}
  sides: { left: null, right: null },
  t: 0,
  T: 1000,
  playing: false,
  speed: [0.25, 1, 4].includes(Number(params.get("speed"))) ? Number(params.get("speed")) : 1,
  following: LIVE, // live: the clock follows wall time
  live: null,
  lastFrame: 0,
  lastTiles: 0,
};

// ---------- formatting ----------
const fmtS = (ms) => (ms === null || ms === undefined ? "–" : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const pct = (x) => (x === null ? "–" : `${Math.round(x * 100)}%`);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// ---------- theme ----------
const theme = params.get("theme");
if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;
$("#theme").addEventListener("click", () => {
  const dark =
    document.documentElement.dataset.theme === "dark" ||
    (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "light" : "dark";
});

// ---------- loading (replay) ----------
async function fetchText(url) {
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

async function loadManifest() {
  const candidates = params.get("manifest")
    ? [params.get("manifest")]
    : [
        document.querySelector('meta[name="manifest"]')?.content ?? "../runs/manifest.json",
        "../fixtures/synthetic/manifest.json", // fallback only: synthetic, labelled as such on the page
      ];
  let lastErr;
  for (const c of candidates) {
    try {
      const url = new URL(c, location.href);
      const m = JSON.parse(await fetchText(url));
      state.manifestUrl = url;
      return m;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

async function loadRun(id) {
  if (state.runs.has(id)) return state.runs.get(id);
  const entry = state.manifest.runs.find((r) => r.id === id);
  if (!entry) throw new Error(`run ${id} is not in the manifest`);
  if (entry.source === "bench") return loadBenchRun(entry);
  const texts = await Promise.all(entry.events.map((p) => fetchText(new URL(p, state.manifestUrl))));
  const events = [];
  let invalid = 0;
  for (const t of texts) {
    const r = parseJsonl(t);
    events.push(...r.events);
    invalid += r.errors.length;
    for (const e of r.errors.slice(0, 3)) console.warn(`invalid line ${e.line} in run ${id}: ${e.errors.join("; ")}`);
  }
  let clientMap = [];
  if (entry.client_map) {
    const t = await fetchText(new URL(entry.client_map, state.manifestUrl));
    clientMap = t.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  }
  const run = { entry, events, clientMap, invalid, model: null, dirty: true };
  state.runs.set(id, run);
  return run;
}

async function loadBenchRun(entry) {
  const url = (p) => new URL(p, state.manifestUrl);
  const lines = (t) => t.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  const [runJson, calls, traces, texts] = await Promise.all([
    fetchText(url(entry.run_json)).then(JSON.parse),
    fetchText(url(entry.calls)).then(lines),
    Promise.all(entry.traces.map((p) => fetchText(url(p)).then(lines))),
    Promise.all(entry.events.map((p) => fetchText(url(p)))),
  ]);
  const events = [];
  let invalid = 0;
  for (const t of texts) {
    const r = parseJsonl(t);
    events.push(...r.events);
    invalid += r.errors.length;
    for (const e of r.errors.slice(0, 3)) console.warn(`invalid line ${e.line} in run ${entry.id}: ${e.errors.join("; ")}`);
  }
  const model = benchRun({ run: runJson, calls, traces, events, fleet: entry.fleet });
  const run = { entry, events, clientMap: [], invalid, model, dirty: false, bench: true };
  state.runs.set(entry.id, run);
  return run;
}

/** A run on real servers, seen while it goes: the model is rebuilt from the lines received so far. */
function liveBench(run) {
  const finished = run.traces.map((ts) => new Set(ts.map((x) => x.k)));
  return benchRun({
    run: { t0: run.entry.t0 ?? 0, c: run.entry.condition, killedAt: null },
    calls: run.calls,
    traces: run.traces,
    events: run.events,
    fleet: run.entry.fleet,
    open: { calls: [...run.openCalls.values()], db: run.starts.flatMap((ss, i) => ss.filter((x) => !finished[i].has(x.k))) },
  });
}

function modelOf(run) {
  if (run.traces) {
    if (run.dirty || !run.model) run.model = liveBench(run);
    run.dirty = false;
    return run.model;
  }
  if (run.bench) return run.model;
  if (run.dirty || !run.model) {
    run.model = buildRun({
      events: run.events,
      clientMap: run.clientMap,
      fleet: run.entry.fleet,
      marks: run.entry.marks ?? [],
      startedAt: run.entry.started_at,
    });
    run.dirty = false;
  }
  return run.model;
}

// ---------- side panels ----------
function makeSide(key) {
  const root = $(`#${key}`);
  root.replaceChildren($("#side-tpl").content.cloneNode(true));
  const side = {
    key,
    root,
    run: null,
    dots: [],
    title: $(".run-title", root),
    sub: $(".run-sub", root),
    select: $(".run-select", root),
    grid: $(".grid", root),
    chart: $(".chart", root),
    chartKey: $(".chart-key", root),
    tip: $(".tip", root),
    teams: $(".teams", root),
    details: $(".details", root),
    tiles: {
      ok: $(".v-ok", root), okSub: $(".s-ok", root),
      fail: $(".v-fail", root), failSub: $(".s-fail", root),
      peak: $(".v-peak", root), peakSub: $(".s-peak", root),
      lat: $(".v-lat", root), latSub: $(".s-lat", root),
    },
    chartParts: null,
  };
  side.select.hidden = LIVE;
  side.select.addEventListener("change", async () => {
    await setSideRun(side, side.select.value);
    const u = new URL(location.href);
    u.searchParams.set(key, side.select.value);
    history.replaceState(null, "", u);
  });
  side.chart.addEventListener("mousemove", (ev) => hoverChart(side, ev));
  side.chart.addEventListener("mouseleave", () => {
    side.tip.hidden = true;
    side.chartParts?.hover.setAttribute("visibility", "hidden");
  });
  return side;
}

function presetRuns() {
  const p = currentPreset();
  return p ? state.manifest.runs.filter((r) => p.runs.includes(r.id)) : state.manifest.runs;
}

function currentPreset() {
  const ps = state.manifest?.presets ?? [];
  return ps.find((p) => p.id === state.preset) ?? ps[0] ?? null;
}

function fillPresets() {
  const sel = $("#preset");
  const ps = state.manifest.presets ?? [];
  sel.hidden = LIVE || ps.length < 2;
  sel.replaceChildren(
    ...ps.map((p) => {
      const o = document.createElement("option");
      o.value = p.id;
      o.textContent = p.label;
      return o;
    }),
  );
  if (currentPreset()) sel.value = currentPreset().id;
}

$("#preset").addEventListener("change", async (e) => {
  state.preset = e.target.value;
  const p = currentPreset();
  fillSelect(state.sides.left);
  fillSelect(state.sides.right);
  await Promise.all([setSideRun(state.sides.left, p.pair[0]), setSideRun(state.sides.right, p.pair[1])]);
  state.t = 0;
  const u = new URL(location.href);
  u.searchParams.set("preset", p.id);
  u.searchParams.delete("left");
  u.searchParams.delete("right");
  history.replaceState(null, "", u);
  render(true);
});

function fillSelect(side) {
  side.select.replaceChildren(
    ...presetRuns().map((r) => {
      const o = document.createElement("option");
      o.value = r.id;
      o.textContent = r.id;
      o.title = r.label;
      return o;
    }),
  );
  side.select.hidden = LIVE || presetRuns().length < 2;
}

async function setSideRun(side, id) {
  side.run = id ? await loadRun(id) : null;
  if (side.run) side.select.value = id;
  layout();
}

function sideCaps(side) {
  if (!side.run) return capsFor({ fleet: null }, state.manifest ?? {});
  return capsFor(side.run.entry, state.manifest);
}

function teamCapText(teamCaps) {
  return Object.entries(teamCaps)
    .map(([t, c]) => `${t} ${c}`)
    .join(", ");
}

function describeSide(side) {
  if (!side.run) {
    side.title.textContent = LIVE ? "Waiting for a burst" : "No run";
    side.sub.textContent = LIVE ? "Press Start burst." : "";
    return;
  }
  const e = side.run.entry;
  const caps = sideCaps(side);
  side.title.textContent = e.label;
  const dur = e.window
    ? ` · ${windowText(e.window)}`
    : e.client_policy?.duration_ms
      ? ` · ${e.client_policy.duration_ms / 1000} s`
      : "";
  const who = `${e.clients} clients · ${e.servers.length} servers${dur}`;
  if (e.source === "bench-live" && !e.t0) {
    side.sub.textContent = `${who} · ${e.condition === "A" ? "starting" : "runs next"}`;
    return;
  }
  side.sub.textContent = caps.enforced
    ? `${who} · cap ${caps.cap} (${teamCapText(caps.teamCaps)})`
    : `${who} · no cap enforced; dashed lines: proposed caps`;
  side.grid.setAttribute("aria-label", `${e.clients} simulated clients, ${e.label}`);
}

function buildDots(side) {
  const m = side.run ? modelOf(side.run) : null;
  const ids = m ? [...m.clients.keys()].sort() : [];
  const shown = ids.slice(0, MAX_DOTS);
  side.grid.replaceChildren();
  // as many rows as the clients need (50 clients: 5 rows), so the panel does not hold empty space
  const rows = Math.max(1, Math.ceil(shown.length / 10));
  side.grid.setAttribute("viewBox", `0 0 200 ${rows * 20}`);
  side.grid.style.height = `${(rows * 20 * 160) / 200}px`;
  side.dots = shown.map((id, i) => {
    const col = i % 10;
    const row = Math.floor(i / 10);
    const cx = 10 + col * 20;
    const cy = 10 + row * 20;
    const g = document.createElementNS(SVGNS, "g");
    const shape = document.createElementNS(SVGNS, "rect");
    shape.classList.add("dot");
    g.append(shape);
    const client = m.clients.get(id);
    if (client.priority === "high") {
      const ring = document.createElementNS(SVGNS, "circle");
      ring.setAttribute("cx", cx);
      ring.setAttribute("cy", cy);
      ring.setAttribute("r", 9.2);
      ring.classList.add("hi-ring");
      g.append(ring);
    }
    const title = document.createElementNS(SVGNS, "title");
    g.append(title);
    side.grid.append(g);
    return { id, cx, cy, shape, title, state: null };
  });
  if (m && ids.length > MAX_DOTS) {
    const t = document.createElementNS(SVGNS, "text");
    t.textContent = `first ${MAX_DOTS} of ${ids.length}`;
    side.grid.append(t);
  }
}

function setDot(d, s, client) {
  if (d.state === s) return;
  d.state = s;
  const r = s === "failed" ? 6 : s === "waiting" ? 5.4 : 7;
  d.shape.setAttribute("x", d.cx - r);
  d.shape.setAttribute("y", d.cy - r);
  d.shape.setAttribute("width", 2 * r);
  d.shape.setAttribute("height", 2 * r);
  d.shape.setAttribute("rx", s === "failed" ? 1.5 : r);
  d.shape.setAttribute("class", `dot s-${s}`);
  d.title.textContent = `${d.id} · ${client.team ?? "no team"} · ${client.priority} priority · ${s}`;
}

// ---------- chart ----------
function scales() {
  let yMax = 1;
  for (const side of Object.values(state.sides)) {
    if (!side?.run) continue;
    const m = modelOf(side.run);
    yMax = Math.max(yMax, peakUntil(m.db), peakUntil(m.slots));
    const c = sideCaps(side).cap;
    if (c !== null) yMax = Math.max(yMax, c);
  }
  return { T: state.T, yMax: niceMax(yMax * 1.08) };
}

function niceMax(v) {
  const steps = [5, 10, 12, 15, 20, 25, 30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300, 400, 500, 1000];
  return steps.find((s) => s >= v) ?? Math.ceil(v / 100) * 100;
}

function stepPath(series, x, y, tEnd) {
  if (!series.length) return "";
  let d = `M${x(0).toFixed(1)},${y(series[0].n).toFixed(1)}`;
  for (let i = 1; i < series.length; i++) {
    d += `H${x(series[i].t).toFixed(1)}V${y(series[i].n).toFixed(1)}`;
  }
  d += `H${x(tEnd).toFixed(1)}`;
  return d;
}

function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.append(e);
  return e;
}

function drawChart(side, sc) {
  const svg = side.chart;
  const W = Math.max(200, svg.clientWidth || 560);
  const H = 104;
  const padL = 30;
  const padR = 8;
  const padT = 6;
  const padB = 18;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.replaceChildren();
  const x = (t) => padL + (Math.min(t, sc.T) / sc.T) * (W - padL - padR);
  const y = (n) => padT + (1 - n / sc.yMax) * (H - padT - padB);
  const caps = sideCaps(side);

  // grid and axes
  const ticksY = [0, sc.yMax];
  if (caps.cap !== null && caps.cap < sc.yMax * 0.85 && caps.cap > sc.yMax * 0.12) ticksY.push(caps.cap);
  else if (sc.yMax >= 20) ticksY.push(Math.round(sc.yMax / 2));
  for (const v of ticksY) {
    el("line", { x1: padL, x2: W - padR, y1: y(v), y2: y(v), class: v === 0 ? "baseline" : "gridline" }, svg);
    // the top label gives way to the cap label when the two would overlap
    if (v === sc.yMax && ticksY.length > 2 && Math.abs(y(v) - y(ticksY[2])) < 16) continue;
    el("text", { x: padL - 6, y: y(v) + 4, "text-anchor": "end" }, svg).textContent = v;
  }
  const stepS = sc.T > 40000 ? 10 : sc.T > 16000 ? 5 : sc.T > 6000 ? 2 : 1;
  for (let s = 0; s * 1000 <= sc.T; s += stepS) {
    el("text", { x: x(s * 1000), y: H - 3, "text-anchor": s === 0 ? "start" : "middle" }, svg).textContent = `${s} s`;
  }

  if (!side.run) {
    side.chartParts = null;
    return;
  }
  const m = modelOf(side.run);
  const clipId = `clip-${side.key}`;
  const defs = el("defs", {}, svg);
  const clip = el("clipPath", { id: clipId }, defs);
  const clipRect = el("rect", { x: 0, y: 0, width: x(0), height: H }, clip);

  const tEnd = Math.max(m.duration, 0);
  const path = stepPath(m.db, x, y, tEnd);
  el("path", { d: path, class: "series ghost" }, svg);
  const g = el("g", { "clip-path": `url(#${clipId})` }, svg);
  el("path", { d: `${path}V${y(0)}H${x(0)}Z`, class: "area" }, g);
  const showSlots = peakUntil(m.deadHeld) > 0;
  if (showSlots) el("path", { d: stepPath(m.slots, x, y, tEnd), class: "slots" }, g);
  el("path", { d: path, class: "series" }, g);

  // cap
  if (caps.cap !== null) {
    el("line", { x1: padL, x2: W - padR, y1: y(caps.cap), y2: y(caps.cap), class: "cap" }, svg);
    el("text", { x: W - padR, y: y(caps.cap) - 4, "text-anchor": "end" }, svg).textContent = caps.enforced
      ? `cap ${caps.cap}`
      : `proposed cap ${caps.cap} (not enforced)`;
  }
  // marks (a server killed)
  for (const mk of m.marks ?? []) {
    const t = Date.parse(mk.ts) - m.t0;
    el("line", { x1: x(t), x2: x(t), y1: padT, y2: H - padB, class: `mark ${mk.kind}` }, svg);
    // window marks label to their left (outside the window) when there is room
    const label = mk.label ?? mk.kind;
    const left = mk.kind.startsWith("window_") && x(t) - 4 - label.length * 6 > padL;
    el("text", { x: x(t) + (left ? -4 : 4), y: padT + 10, "text-anchor": left ? "end" : "start" }, svg).textContent = label;
  }
  side.chartKey.hidden = !showSlots;
  const cursor = el("line", { x1: x(0), x2: x(0), y1: padT, y2: H - padB, class: "cursor" }, svg);
  const hover = el("line", { x1: 0, x2: 0, y1: padT, y2: H - padB, class: "hover", visibility: "hidden" }, svg);
  side.chartParts = { x, y, clipRect, cursor, hover, W, padL, padR };
}

function hoverChart(side, ev) {
  const p = side.chartParts;
  if (!p || !side.run) return;
  const rect = side.chart.getBoundingClientRect();
  const px = ((ev.clientX - rect.left) / rect.width) * p.W;
  const t = ((px - p.padL) / (p.W - p.padL - p.padR)) * state.T;
  if (t < 0 || t > state.T) return;
  const m = modelOf(side.run);
  const n = valueAt(m.db, t);
  p.hover.setAttribute("x1", px);
  p.hover.setAttribute("x2", px);
  p.hover.setAttribute("visibility", "visible");
  side.tip.hidden = false;
  side.tip.textContent = `${fmtS(t)} · ${n} running`;
  const left = Math.min(rect.width - 120, Math.max(0, ev.clientX - rect.left + 8));
  side.tip.style.left = `${left}px`;
}

// ---------- teams ----------
function teamNames() {
  const names = new Set();
  for (const side of Object.values(state.sides)) {
    if (!side) continue;
    for (const t of Object.keys(sideCaps(side).teamCaps)) names.add(t);
  }
  if (!names.size) {
    for (const side of Object.values(state.sides)) {
      if (side?.run) for (const t of Object.keys(modelOf(side.run).teamSeries)) names.add(t);
    }
  }
  return [...names];
}

function buildTeams(side) {
  side.teams.replaceChildren();
  side.teamRows = {};
  const caps = sideCaps(side);
  for (const team of teamNames()) {
    let scale = caps.teamCaps[team] ?? 1;
    for (const s of Object.values(state.sides)) {
      if (s?.run) scale = Math.max(scale, peakUntil(modelOf(s.run).teamSeries[team] ?? []));
      const c = s ? sideCaps(s).teamCaps[team] : undefined;
      if (c !== undefined) scale = Math.max(scale, c);
    }
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = team;
    const track = document.createElement("div");
    track.className = "track";
    const fill = document.createElement("div");
    fill.className = "fill";
    const peakfill = document.createElement("div");
    peakfill.className = "peakfill";
    peakfill.title = "highest so far";
    track.append(peakfill, fill);
    const cap = caps.teamCaps[team];
    if (cap !== undefined) {
      const mark = document.createElement("div");
      mark.className = "capmark";
      mark.style.left = `calc(${(cap / scale) * 100}% - 1px)`;
      mark.title = caps.enforced ? `team cap ${cap}` : `proposed team cap ${cap}, not enforced`;
      track.append(mark);
    }
    const num = document.createElement("div");
    num.className = "num";
    side.teams.append(name, track, num);
    side.teamRows[team] = { fill, peakfill, num, scale, cap, value: -1, peak: -1 };
  }
}

// ---------- per-frame update ----------
function updateSide(side, t, withTiles) {
  const p = side.chartParts;
  if (p) {
    const xt = p.x(t);
    p.clipRect.setAttribute("width", xt);
    p.cursor.setAttribute("x1", xt);
    p.cursor.setAttribute("x2", xt);
  }
  if (!side.run) return;
  const m = modelOf(side.run);
  for (const d of side.dots) {
    const c = m.clients.get(d.id);
    setDot(d, clientState(c, t), c);
  }
  for (const [team, row] of Object.entries(side.teamRows ?? {})) {
    const series = m.teamSeries[team] ?? [];
    const pk = peakUntil(series, t);
    if (pk !== row.peak) {
      row.peak = pk;
      row.peakfill.style.width = `${Math.min(100, (pk / row.scale) * 100)}%`;
      row.peakfill.classList.toggle("over", row.cap !== undefined && pk > row.cap);
    }
    const v = valueAt(series, t);
    if (v === row.value) continue;
    row.value = v;
    row.fill.style.width = `${Math.min(100, (v / row.scale) * 100)}%`;
    row.fill.classList.toggle("over", row.cap !== undefined && v > row.cap);
    row.num.innerHTML = `<b>${v}</b> / ${row.cap ?? "–"}${sideCaps(side).enforced ? "" : "*"}`;
    row.num.title = `running now ${v}, highest so far ${pk}, cap ${row.cap ?? "none"}`;
  }
  if (withTiles) updateTiles(side, t);
}

function updateTiles(side, t) {
  const m = modelOf(side.run);
  const caps = sideCaps(side);
  const s = summarize(m, t, caps);
  const T = side.tiles;
  T.ok.innerHTML = `${s.ok} <small>of ${s.issued} started</small>`;
  T.okSub.textContent =
    s.successRate === null ? "no call finished yet" : `${(s.ok / Math.max(0.001, (Math.min(t, m.duration) - (side.run.entry?.window?.start_ms ?? 0)) / 1000)).toFixed(0)}/s · ${pct(s.successRate)} succeeded`;
  T.fail.textContent = s.failed;
  const parts = [];
  if (s.failedBy.error) parts.push(`${s.failedBy.error} query timeout or error`);
  if (s.failedBy.busy) parts.push(`${s.failedBy.busy} busy after retries`);
  if (s.failedBy.lost) parts.push(`${s.failedBy.lost} lost with a server`);
  if (!parts.length && s.busyRetried) parts.push(`${s.busyRetried} busy answers retried`);
  T.failSub.textContent = parts.length ? parts.join(" · ") : "none so far";
  T.peak.innerHTML = `${s.peak} <small>${caps.cap !== null ? `/ cap ${caps.cap}` : ""}</small>`;
  if (caps.cap === null) T.peakSub.textContent = "no cap configured";
  else if (!s.issued) T.peakSub.textContent = "not started";
  else if (s.overCap)
    T.peakSub.innerHTML = `<span class="bad">▲ ${(s.peak / caps.cap).toFixed(1)}× the ${caps.enforced ? "" : "proposed "}cap</span>`;
  else T.peakSub.innerHTML = `<span class="good">✓ never above the cap</span>`;
  T.lat.textContent = fmtS(s.execP95);
  T.latSub.textContent = s.execP50 === null ? "time inside the database" : `p50 ${fmtS(s.execP50)} · DB time only`;

  // "Urgent" clients are the ones registered high priority; priority only applies in condition C.
  const prio = side.run.entry.condition === "C" || (!side.run.bench && s.high.calls > 0);
  let hi =
    s.high.calls > 0
      ? `${prio ? "High priority" : "Urgent clients (no priority here)"} p95 <b>${fmtS(s.high.latencyP95)}</b>, others ${fmtS(s.others.latencyP95)}`
      : "No high-priority calls";
  const e = side.run.entry;
  const b =
    e.condition === "C" &&
    (state.manifest.runs ?? []).find(
      (r) => r.condition === "B" && !/kill/.test(r.id) && r.clients === e.clients && r.preset === e.preset && r.metrics,
    );
  if (b && s.high.calls > 0 && e.metrics)
    hi += `; whole runs: ${fmtS(e.metrics.high_completion_p95)} here vs ${fmtS(b.metrics.high_completion_p95)} for the same clients in ${esc(b.id)} (no priority)`;
  const qw = s.queueWaitP50 === null ? "no admission queue" : `<b>${fmtS(s.queueWaitP50)} / ${fmtS(s.queueWaitP95)}</b>`;
  const inv = side.run.invalid ? ` · <span class="warn">${side.run.invalid} invalid lines skipped</span>` : "";
  const teamNote = caps.enforced ? "" : " · *proposed caps, not enforced; pale bar = peak";
  side.details.innerHTML =
    `Call latency p95 <b>${fmtS(s.latencyP95)}</b> (incl. waits, retries) · queue wait p50/p95 ${qw} · ${hi}${teamNote}${inv}`;
}

function layout() {
  for (const side of Object.values(state.sides)) if (side) describeSide(side);
  let T = 1000;
  for (const side of Object.values(state.sides)) if (side?.run) T = Math.max(T, modelOf(side.run).duration);
  if (LIVE) T = Math.max(15000, T, state.t * 1.15);
  state.T = Math.ceil(T / 500) * 500;
  $("#scrub").max = String(state.T);
  const sc = scales();
  for (const side of Object.values(state.sides)) {
    if (!side) continue;
    buildDots(side);
    drawChart(side, sc);
    buildTeams(side);
  }
  captions();
  render(true);
}

/** "first 3 s of 8 s" or "4–11.5 s of 15 s", from run.json's sample_window. */
function windowText(w) {
  const s = (ms) => `${ms / 1000}`;
  return w.start_ms > 0 ? `${s(w.start_ms)}–${s(w.end_ms)} s of ${s(w.run_ms)} s` : `first ${s(w.end_ms)} s of ${s(w.run_ms)} s`;
}

function captions() {
  const m = state.manifest;
  if (!m) return;
  if (m.title) $("#title").textContent = m.title;
  const entries = Object.values(state.sides)
    .filter((s) => s?.run)
    .map((s) => s.run.entry);
  const backends = [...new Set(entries.map((e) => e.backend?.description).filter(Boolean))];
  const policies = [...new Set(entries.map((e) => e.client_policy?.description).filter(Boolean))];
  const same = entries.length === 2 && entries[0].clients === entries[1].clients;
  const setups = [...new Set(entries.map((e) => e.setup).filter(Boolean))];
  const measured = entries.length > 0 && entries.every((e) => e.measured);
  let text = "";
  if (same) text += measured ? "Two separate runs, same setup and N" : "Both sides replay the same burst";
  text += setups.length ? `: ${setups.join("; ")}. ` : ". ";
  if (policies.length) text += `Clients: ${policies.join("; ")}. `;
  if (backends.length) text += `Database: ${backends.join("; ")}. `;
  const windows = [...new Set(entries.filter((e) => e.window).map((e) => windowText(e.window)))];
  $("#lede").textContent =
    "Each dot is a simulated client, not an LLM agent." +
    (windows.length ? ` The replay shows the calls started in the ${windows.join("; ")}.` : "");
  if (windows.length) text += "The tiles count only the replayed calls; the line at the top is the whole run (run.json). ";
  const preset = currentPreset();
  if (measured && preset?.note) text += preset.note;
  $("#caption").textContent = text;
  $("#about").hidden = false;
  headline(entries);
  const badge = $("#badge");
  badge.hidden = !m.synthetic && !LIVE && !m.badge;
  badge.classList.toggle("measured", !m.synthetic);
  badge.textContent = m.synthetic
    ? LIVE ? "Live simulation, not measured" : "Synthetic fixture, not measured"
    : (m.badge ?? (LIVE ? "Live" : "Measured"));
  badge.title = m.note ?? "";
  const f = $("#findings");
  const findings = m.findings ?? [];
  const pf = (m.preset_findings ?? []).filter((x) => x.preset === preset?.id);
  f.hidden = !findings.length && !pf.length;
  $("#about-summary").textContent =
    "How this was measured" +
    (findings.length ? `, and the ${findings.length} benchmark target${findings.length > 1 ? "s" : ""} it missed` : "");
  f.innerHTML =
    (findings.length
      ? `<b>Not met in the benchmark</b> (${esc(m.findings_source ?? "results")}): ` +
        findings.map((x) => `${esc(x.criterion)}: measured ${esc(x.measured)}`).join("; ") + ". "
      : "") +
    pf.map((x) => `<b>These runs:</b> ${esc(x.criterion)}: ${esc(x.measured)}, ${x.met ? "met" : "not met"}.`).join(" ");
}

function liveStatus({ phase, run, error }) {
  const what = run === "A" ? "without a limit" : "with fleet admission";
  if (phase === "failed") return `The run stopped: ${error}`;
  if (phase === "starting") return `Starting three real servers, ${what}…`;
  if (phase === "running")
    return `Running now on three real servers, ${what}.${run === "A" ? "" : " Left: the run that just finished, on the same clock."}`;
  if (phase === "finished") return `Finished ${what}.`;
  return "Press Start burst: three real servers on this machine, first without a limit, then with one.";
}

/** The whole-run numbers of the two runs on screen, from their run.json (not the trimmed sample). */
function headline(entries) {
  const h = $("#headline");
  const [a, b] = entries;
  if (state.live?.source === "real" && state.live.phase !== "done") {
    h.hidden = false;
    h.textContent = liveStatus(state.live);
    return;
  }
  if (entries.length !== 2 || !a.metrics || !b.metrics || a.clients !== b.clients) {
    h.hidden = true;
    return;
  }
  const same = a.condition !== "A" && b.condition !== "A";
  const name = (e) => (e.condition === "A" ? "Without a limit" : same ? e.id : "With fleet admission");
  const n = (x) => Number(x).toLocaleString("en-US");
  const one = (e) => {
    const m = e.metrics;
    const failed = (m.errors ?? 0) + (m.gave_up_busy ?? 0);
    const cap = e.fleet?.max_concurrent_queries;
    return (
      `${name(e)}: <b>${n(m.calls)} calls</b>, database p95 <b>${fmtS(m.exec_p95)}</b>, ` +
      `peak <b>${m.peak_global}</b> at once${cap ? ` (cap ${cap})` : ""}${failed ? `, ${failed} failed` : ""}`
    );
  };
  const secs = [...new Set(entries.map((e) => e.client_policy?.duration_ms / 1000))].join(" / ");
  h.hidden = false;
  h.innerHTML = `<span>${a.clients} clients, ${secs} s.</span> <span>${one(a)}.</span> <span>${one(b)}.</span>`;
}

function render(force = false) {
  const now = performance.now();
  const withTiles = force || now - state.lastTiles > 100;
  if (withTiles) state.lastTiles = now;
  for (const side of Object.values(state.sides)) if (side) updateSide(side, state.t, withTiles);
  $("#clock").textContent = `${(state.t / 1000).toFixed(1)} s / ${(state.T / 1000).toFixed(1)} s`;
  $("#scrub").value = String(Math.round(state.t));
  $("#play").textContent = state.playing ? "❚❚" : "▶";
  $("#play").setAttribute("aria-label", state.playing ? "Pause" : "Play");
}

function frame(now) {
  const dt = state.lastFrame ? now - state.lastFrame : 0;
  state.lastFrame = now;
  if (LIVE && state.following && state.live?.started_at) {
    state.t = Math.max(0, Date.now() - Date.parse(state.live.started_at));
    if (state.live.phase === "done") {
      // both runs are over: stop at the end, from here on the page is a replay of them
      const end = Math.max(...Object.values(state.sides).map((s) => (s?.run ? modelOf(s.run).duration : 0)));
      if (state.t >= end) {
        state.t = end;
        state.following = false;
        layout();
      }
    }
    if (state.t > state.T * 0.92) layout();
  } else if (state.playing) {
    state.t = Math.min(state.T, state.t + dt * state.speed);
    if (state.t >= state.T) state.playing = false;
  }
  if (LIVE) rebuildDirty();
  render();
  requestAnimationFrame(frame);
}

// ---------- controls ----------
$("#play").addEventListener("click", () => {
  if (LIVE && state.following) {
    state.following = false;
    state.playing = false;
    $("#golive").hidden = false;
  } else {
    if (state.t >= state.T) state.t = 0;
    state.playing = !state.playing;
  }
  render(true);
});
$("#restart").addEventListener("click", () => {
  state.following = false;
  if (LIVE) $("#golive").hidden = false;
  state.t = 0;
  state.playing = true;
  render(true);
});
$("#scrub").addEventListener("input", (e) => {
  state.following = false;
  if (LIVE) $("#golive").hidden = false;
  state.t = Number(e.target.value);
  render(true);
});
for (const b of document.querySelectorAll(".seg button")) {
  b.classList.toggle("on", Number(b.dataset.speed) === state.speed);
  b.addEventListener("click", () => {
    state.speed = Number(b.dataset.speed);
    for (const o of document.querySelectorAll(".seg button")) o.classList.toggle("on", o === b);
  });
}
document.addEventListener("keydown", (e) => {
  if (e.target instanceof HTMLInputElement && e.target.type !== "range") return;
  if (e.key === " ") {
    e.preventDefault();
    $("#play").click();
  } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
    if (e.target === $("#scrub")) return;
    state.following = false;
    state.t = Math.max(0, Math.min(state.T, state.t + (e.key === "ArrowRight" ? 500 : -500)));
    render(true);
  }
});
let resizeTimer;
addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(layout, 150);
});

// ---------- live ----------
let rebuildAt = 0;
function rebuildDirty() {
  const now = performance.now();
  if (now - rebuildAt < 250) return;
  let any = false;
  for (const side of Object.values(state.sides)) if (side?.run?.dirty) any = true;
  if (!any) return;
  rebuildAt = now;
  layout();
}

function startLive() {
  $("#live-controls").hidden = false;
  const n = $("#n");
  n.addEventListener("input", () => ($("#n-out").textContent = n.value));
  $("#burst").addEventListener("click", async () => {
    await post("/api/burst", { clients: Number(n.value) });
  });
  $("#kill").addEventListener("click", async () => {
    await post("/api/kill", {});
  });
  $("#golive").addEventListener("click", () => {
    state.following = true;
    $("#golive").hidden = true;
  });
  const es = new EventSource("/api/stream");
  es.addEventListener("manifest", (ev) => {
    const { manifest, live } = JSON.parse(ev.data);
    state.manifest = manifest;
    state.live = live;
    state.runs.clear();
    for (const entry of manifest.runs) {
      const run = { entry, events: [], clientMap: [], invalid: 0, model: null, dirty: true };
      if (entry.source === "bench-live")
        Object.assign(run, { bench: true, calls: [], openCalls: new Map(), traces: entry.servers.map(() => []), starts: entry.servers.map(() => []) });
      state.runs.set(entry.id, run);
    }
    const [l, r] = manifest.default_pair ?? [];
    state.sides.left.run = state.runs.get(l) ?? null;
    state.sides.right.run = state.runs.get(r) ?? null;
    state.following = true;
    $("#golive").hidden = true;
    $("#burst").disabled = !live.can_burst;
    $("#kill").hidden = live.source === "real"; // only the simulation and configured sources can kill a server
    $("#kill").disabled = !live.can_kill || !manifest.runs.length;
    $("#burst").title = live.can_burst ? "" : "No burst command is configured for this source";
    layout();
  });
  es.addEventListener("live", (ev) => {
    const { live, run } = JSON.parse(ev.data);
    if (live.started_at !== state.live.started_at) state.following = true; // the next run starts the clock again
    state.live = live;
    if (run) {
      Object.assign(state.runs.get(run.id).entry, run);
      state.runs.get(run.id).dirty = true;
    }
    $("#burst").disabled = !live.can_burst;
    layout();
  });
  es.addEventListener("line", (ev) => {
    const { run, kind, line } = JSON.parse(ev.data);
    const r = state.runs.get(run);
    if (!r) return;
    if (kind === "client") {
      r.clientMap.push(JSON.parse(line));
    } else if (kind === "call") {
      const c = JSON.parse(line); // without `e`: the call was just sent
      if (c.e === undefined) r.openCalls.set(c.c, c);
      else {
        r.openCalls.delete(c.c);
        r.calls.push(c);
      }
    } else if (/^(trace|start)-/.test(kind)) {
      const [what, i] = kind.split("-");
      (what === "trace" ? r.traces : r.starts)[i].push(JSON.parse(line));
    } else {
      const res = parseJsonl(line);
      r.events.push(...res.events);
      r.invalid += res.errors.length;
    }
    r.dirty = true;
  });
  es.addEventListener("error", () => {
    $("#badge").hidden = false;
    $("#badge").textContent = "Live stream disconnected, retrying";
  });
}

async function post(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) console.warn(`${path}: HTTP ${res.status} ${await res.text()}`);
}

// ---------- start ----------
async function main() {
  state.sides.left = makeSide("left");
  state.sides.right = makeSide("right");
  if (LIVE) {
    startLive();
    requestAnimationFrame(frame);
    return;
  }
  try {
    state.manifest = await loadManifest();
  } catch (e) {
    $("#left").innerHTML = `<p class="error">Could not load a manifest: ${esc(e.message)}. Serve the dashboard folder over HTTP (see dashboard/README.md).</p>`;
    console.error(e);
    return;
  }
  state.preset = params.get("preset") ?? state.manifest.presets?.[0]?.id ?? null;
  const [dl, dr] = currentPreset()?.pair ?? state.manifest.default_pair ?? [state.manifest.runs[0]?.id, state.manifest.runs[1]?.id];
  fillPresets();
  fillSelect(state.sides.left);
  fillSelect(state.sides.right);
  await Promise.all([
    setSideRun(state.sides.left, params.get("left") ?? dl),
    setSideRun(state.sides.right, params.get("right") ?? dr),
  ]);
  if (params.has("t")) state.t = Math.min(state.T, Number(params.get("t")) * 1000);
  state.playing = params.get("play") === "1";
  render(true);
  requestAnimationFrame(frame);
}

main();
