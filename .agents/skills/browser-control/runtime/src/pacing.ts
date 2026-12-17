/**
 * Per-site pacing: `natural` (default), `fast`, or `careful` after a captcha or rate-limit wall.
 * State lives in `<config>/browser-control/pacing.json` (dir 0700, file 0600, atomic writes).
 *
 * The agent may only slow a site down (`careful`) or return a fast site to natural. Raising a site
 * to `fast` and clearing a wall are user decisions that arrive from the extension only.
 *
 * Payment fields use the same route: typing in one files a request, and only the user's Approve on the
 * page card (or Allow in the popup) opens payment fields on that site, for 10 minutes.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { configFilePath } from "./backends/router";
import { escapeControls } from "./safety";

export type PaceLevel = "careful" | "fast" | "natural";
export type SiteEntry = { level: "fast" | "careful"; setAt: string; until?: string };
export type WallRecord = { kind: string; at: string };
export type FastRequest = { at: string; reason?: string };
/** `until` is set once the user allowed it; without it the entry is a pending request. */
export type PaymentEntry = { at: string; until?: string };
export type PacingState = {
  version: 1;
  sites: Record<string, SiteEntry>;
  walls: Record<string, WallRecord[]>;
  requests: Record<string, FastRequest>;
  payments: Record<string, PaymentEntry>;
};
export type CarefulInfo = { until: number; kind: string };

const HOUR_MS = 60 * 60 * 1000;
export const WALL_WINDOW_MS = 24 * HOUR_MS;
export const REPEAT_WALL_WINDOW_MS = 72 * HOUR_MS;
export const WALL_HISTORY_MS = 7 * 24 * HOUR_MS;
export const REQUEST_TTL_MS = 24 * HOUR_MS;
export const PAYMENT_REQUEST_TTL_MS = HOUR_MS;
export const PAYMENT_WINDOW_MS = 10 * 60 * 1000;
export const WALL_DEDUP_MS = 10 * 60 * 1000;
const MAX_CAREFUL_HOURS = 24 * 30;
const MAX_REASON_CHARS = 200;

export const emptyPacing = (): PacingState => ({ version: 1, sites: {}, walls: {}, requests: {}, payments: {} });

const ms = (iso: string | undefined): number => {
  const t = iso === undefined ? NaN : Date.parse(iso);
  return Number.isFinite(t) ? t : NaN;
};
const iso = (t: number): string => new Date(t).toISOString();
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Keep only well-formed entries; anything else in the file is dropped. */
export function parsePacing(raw: unknown): PacingState {
  const out = emptyPacing();
  if (!isObj(raw)) return out;
  for (const [host, e] of Object.entries(isObj(raw["sites"]) ? raw["sites"] : {})) {
    if (!isObj(e) || (e["level"] !== "fast" && e["level"] !== "careful") || !Number.isFinite(ms(e["setAt"] as string))) continue;
    const until = typeof e["until"] === "string" && Number.isFinite(ms(e["until"])) ? e["until"] : undefined;
    if (e["level"] === "careful" && until === undefined) continue;
    out.sites[host] = { level: e["level"], setAt: e["setAt"] as string, ...(until ? { until } : {}) };
  }
  for (const [host, list] of Object.entries(isObj(raw["walls"]) ? raw["walls"] : {})) {
    if (!Array.isArray(list)) continue;
    const walls = list.filter((w): w is WallRecord => isObj(w) && typeof w["kind"] === "string" && Number.isFinite(ms(w["at"] as string)));
    if (walls.length) out.walls[host] = walls.map((w) => ({ kind: w.kind, at: w.at }));
  }
  for (const [host, r] of Object.entries(isObj(raw["requests"]) ? raw["requests"] : {})) {
    if (!isObj(r) || !Number.isFinite(ms(r["at"] as string))) continue;
    out.requests[host] = { at: r["at"] as string, ...(typeof r["reason"] === "string" ? { reason: r["reason"] } : {}) };
  }
  for (const [host, p] of Object.entries(isObj(raw["payments"]) ? raw["payments"] : {})) {
    if (!isObj(p) || !Number.isFinite(ms(p["at"] as string))) continue;
    // A malformed `until` drops the entry: it must never read as a pending request or an approval.
    if (p["until"] !== undefined && !Number.isFinite(ms(p["until"] as string))) continue;
    out.payments[host] = { at: p["at"] as string, ...(p["until"] !== undefined ? { until: p["until"] as string } : {}) };
  }
  return out;
}

/** True while the user's Allow for payment fields on this host is still running. */
export function paymentAllowed(state: PacingState, host: string, now: number): boolean {
  const until = ms(state.payments[host]?.until);
  return host !== "" && until > now && until <= now + PAYMENT_WINDOW_MS;
}

/** Record that the agent wants to fill payment fields on this host. Opens nothing. */
export function requestPayment(state: PacingState, host: string, now: number): PacingState {
  if (host === "" || paymentAllowed(state, host, now)) return state;
  return { ...state, payments: { ...state.payments, [host]: { at: iso(now) } } };
}

const paymentPending = (p: PaymentEntry, now: number): boolean => p.until === undefined && now - ms(p.at) <= PAYMENT_REQUEST_TTL_MS;

/** The newest wall's window: 24 h, or 72 h when the host hit 2 or more walls in the last 7 days. */
function wallWindow(state: PacingState, host: string, now: number): CarefulInfo | undefined {
  const recent = (state.walls[host] ?? []).filter((w) => now - ms(w.at) <= WALL_HISTORY_MS);
  if (recent.length === 0) return undefined;
  const newest = recent.reduce((a, b) => (ms(b.at) > ms(a.at) ? b : a));
  const until = ms(newest.at) + (recent.length >= 2 ? REPEAT_WALL_WINDOW_MS : WALL_WINDOW_MS);
  return until > now ? { until, kind: newest.kind } : undefined;
}

/** Why and until when the host is careful, or undefined. A manual `pace careful` counts as kind "manual". */
export function carefulInfo(state: PacingState, host: string, now: number): CarefulInfo | undefined {
  const wall = wallWindow(state, host, now);
  const site = state.sites[host];
  const manualUntil = site?.level === "careful" ? ms(site.until) : NaN;
  const manual = manualUntil > now ? { until: manualUntil, kind: "manual" } : undefined;
  if (wall && manual) return manual.until > wall.until ? manual : wall;
  return wall ?? manual;
}

export function carefulUntil(state: PacingState, host: string, now: number): number | undefined {
  return carefulInfo(state, host, now)?.until;
}

/** Careful always wins; then the stored level; otherwise natural. */
export function effectiveLevel(state: PacingState, host: string, now: number): PaceLevel {
  if (host === "") return "natural";
  if (carefulInfo(state, host, now)) return "careful";
  return state.sites[host]?.level === "fast" ? "fast" : "natural";
}

/** Drop walls older than 7 days, fast requests older than 24 h, stale payment entries, and expired manual careful levels. */
export function prunePacing(state: PacingState, now: number): PacingState {
  const out = emptyPacing();
  for (const [host, e] of Object.entries(state.sites)) {
    if (e.level === "careful" && !(ms(e.until) > now)) continue;
    out.sites[host] = e;
  }
  for (const [host, list] of Object.entries(state.walls)) {
    const kept = list.filter((w) => now - ms(w.at) <= WALL_HISTORY_MS);
    if (kept.length) out.walls[host] = kept;
  }
  for (const [host, r] of Object.entries(state.requests)) {
    if (now - ms(r.at) <= REQUEST_TTL_MS) out.requests[host] = r;
  }
  for (const [host, p] of Object.entries(state.payments)) {
    if (paymentPending(p, now) || paymentAllowed(state, host, now)) out.payments[host] = p;
  }
  return out;
}

/** Add one wall, unless the host already has one from the last 10 minutes (one wall seen by several commands). */
export function recordWall(state: PacingState, host: string, kind: string, now: number): { state: PacingState; recorded: boolean } {
  const list = state.walls[host] ?? [];
  if (host === "" || list.some((w) => now - ms(w.at) < WALL_DEDUP_MS)) return { state, recorded: false };
  return { state: { ...state, walls: { ...state.walls, [host]: [...list, { kind, at: iso(now) }] } }, recorded: true };
}

/** Agent may slow a site down. A stored fast level is replaced; an active wall stays as it is. */
export function setCareful(state: PacingState, host: string, hours: number, now: number): PacingState {
  const h = Number.isFinite(hours) && hours > 0 ? Math.min(hours, MAX_CAREFUL_HOURS) : 24;
  const prev = state.sites[host];
  const prevUntil = prev?.level === "careful" ? ms(prev.until) : NaN;
  const until = Math.max(now + h * HOUR_MS, prevUntil > now ? prevUntil : 0);
  return { ...state, sites: { ...state.sites, [host]: { level: "careful", setAt: iso(now), until: iso(until) } } };
}

/** Agent may return a fast site to natural. A careful site (wall or manual) stays careful. */
export function agentSetNatural(state: PacingState, host: string): PacingState {
  if (state.sites[host]?.level !== "fast") return state;
  const { [host]: _gone, ...sites } = state.sites;
  return { ...state, sites };
}

/** Record that the agent asks for fast mode. Changes no level. */
export function requestFast(state: PacingState, host: string, reason: string | undefined, now: number): PacingState {
  const clean = reason ? escapeControls(reason).trim().slice(0, MAX_REASON_CHARS) : "";
  return { ...state, requests: { ...state.requests, [host]: { at: iso(now), ...(clean ? { reason: clean } : {}) } } };
}

export function pacingFilePath(): string {
  return configFilePath("pacing.json");
}

let cache: { file: string; stamp: string; state: PacingState } | undefined;

const stampOf = (file: string): string => {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "missing";
  }
};

/** Parsed state, re-read only when the file's mtime or size changes. A missing or bad file is empty. */
export function loadPacing(file: string): PacingState {
  const stamp = stampOf(file);
  if (cache && cache.file === file && cache.stamp === stamp) return cache.state;
  let state = emptyPacing();
  if (stamp !== "missing") {
    try {
      state = parsePacing(JSON.parse(readFileSync(file, "utf8")));
    } catch {}
  }
  cache = { file, stamp, state };
  return state;
}

// The daemon runs this module twice: bundled into runtime/cli.js for commands, and from source for the
// extension relay. A process-wide key gives both copies one listener set.
const CHANGE_KEY = Symbol.for("browser-control.pacing-change");
const changeListeners = ((globalThis as Record<symbol, unknown>)[CHANGE_KEY] ??= new Set()) as Set<(file: string) => void>;

/** Runs `fn(file)` after every write in this process; returns the unsubscribe. */
export function onPacingChange(fn: (file: string) => void): () => void {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

/** Read fresh, apply `fn`, prune, and write atomically with private modes. Sync, so updates never interleave. */
export function updatePacing(file: string, fn: (s: PacingState) => PacingState, now = Date.now()): PacingState {
  cache = undefined;
  const next = prunePacing(fn(loadPacing(file)), now);
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {}
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {}
  renameSync(tmp, file);
  cache = { file, stamp: stampOf(file), state: next };
  for (const fn of changeListeners) {
    try {
      fn(file);
    } catch {}
  }
  return next;
}

/** The `# careful:` line every command on a careful host carries. */
export function carefulLine(host: string, info: CarefulInfo, fastIgnored: boolean): string {
  const why = info.kind === "manual" ? `slowed by pace careful on ${host}` : `${info.kind} wall seen on ${host}`;
  return `# careful: ${why}; slowed until ${iso(info.until)}${fastIgnored ? " (--fast ignored)" : ""}`;
}

/** `pace status [site]`: levels, careful-until times and pending requests. */
export function formatPaceStatus(state: PacingState, now: number, site?: string): string {
  const describe = (host: string): string => {
    const info = carefulInfo(state, host, now);
    if (info) return `${host}  careful until ${iso(info.until)} (${info.kind === "manual" ? "pace careful" : `${info.kind} wall`})`;
    return `${host}  ${effectiveLevel(state, host, now)}`;
  };
  const pending = (host: string): string => {
    const r = state.requests[host]!;
    return `${host}  fast requested ${r.at}${r.reason ? `: ${r.reason}` : ""}`;
  };
  if (site) {
    const lines = [describe(site)];
    if (state.requests[site]) lines.push(`# pending: ${pending(site)} (the user approves it in the Browser Control dropdown)`);
    return lines.join("\n");
  }
  const hosts = [...new Set([...Object.keys(state.sites), ...Object.keys(state.walls)])]
    .filter((h) => effectiveLevel(state, h, now) !== "natural")
    .sort();
  const reqs = Object.keys(state.requests).sort();
  const lines = [hosts.length ? `# pacing: ${hosts.length} site(s) not at natural` : "# pacing: every site is natural"];
  lines.push(...hosts.map(describe));
  if (reqs.length) lines.push("# pending fast requests (the user approves them in the Browser Control dropdown):", ...reqs.map(pending));
  return lines.join("\n");
}

export type PaceReply = { ok: true; text: string } | { ok: false; code: string; message: string };

/** Subcommands that would speed a site up. They exist only as user clicks in the extension popup. */
const USER_ONLY = new Set(["fast", "clear", "approve", "approve-fast", "allow", "deny", "unwall"]);

/** `pace status|careful|natural|request-fast`. Nothing here raises speed or clears a wall. */
export function runPaceCommand(input: Record<string, unknown>, file: string, normalize: (s: string) => string, now = Date.now()): PaceReply {
  const sub = String(input["sub"] ?? "status").trim().toLowerCase();
  const raw = typeof input["site"] === "string" ? input["site"].trim() : "";
  const invalid = (message: string): PaceReply => ({ ok: false, code: "INPUT_VALIDATION_FAILED", message: `INPUT_INVALID: ${message}` });
  if (USER_ONLY.has(sub)) {
    return {
      ok: false,
      code: "EXECUTION_FAILED",
      message: `REFUSED: only the user can make a site faster or clear a wall, in the Browser Control dropdown. Ask with: pace request-fast <site> [reason]`,
    };
  }
  if (sub !== "status" && sub !== "careful" && sub !== "natural" && sub !== "request-fast") {
    return invalid("pace subcommand must be status, careful, natural, or request-fast");
  }
  let host = "";
  try {
    if (raw) host = normalize(raw);
  } catch (err) {
    return invalid((err as Error).message.replace(/^INPUT_INVALID:\s*/, ""));
  }
  if (sub === "status") return { ok: true, text: formatPaceStatus(loadPacing(file), now, host || undefined) };
  if (!host) return invalid(`pace ${sub} needs a site host`);
  if (sub === "careful") {
    const hours = input["hours"] === undefined || input["hours"] === "" ? 24 : Number(input["hours"]);
    if (!Number.isFinite(hours) || hours <= 0) return invalid("hours must be a number above 0");
    const next = updatePacing(file, (s) => setCareful(s, host, hours, now), now);
    return { ok: true, text: `# ${host} is careful until ${iso(carefulUntil(next, host, now)!)}` };
  }
  if (sub === "natural") {
    const next = updatePacing(file, (s) => agentSetNatural(s, host), now);
    const info = carefulInfo(next, host, now);
    return {
      ok: true,
      text: info
        ? `# ${host} stays careful until ${iso(info.until)}; only the user can clear it, in the Browser Control dropdown`
        : `# ${host} is natural`,
    };
  }
  const reason = typeof input["reason"] === "string" ? input["reason"] : undefined;
  updatePacing(file, (s) => requestFast(s, host, reason, now), now);
  return {
    ok: true,
    text: `# asked for fast mode on ${host}. Nothing changed yet: the user must click Allow in the Browser Control dropdown.`,
  };
}

export type PacingSummary = {
  requests: Array<{ host: string; at: string; reason?: string }>;
  fast: string[];
  careful: Array<{ host: string; until: string; kind: string }>;
  paymentRequests: Array<{ host: string; at: string }>;
  payments: Array<{ host: string; until: string }>;
};

const SUMMARY_LIMIT = 50;

/** What the extension popup shows: pending requests (newest first), fast sites, careful sites. */
export function pacingSummary(state: PacingState, now: number): PacingSummary {
  const hosts = [...new Set([...Object.keys(state.sites), ...Object.keys(state.walls)])].sort();
  const careful: PacingSummary["careful"] = [];
  const fast: string[] = [];
  for (const host of hosts) {
    const info = carefulInfo(state, host, now);
    if (info) careful.push({ host, until: iso(info.until), kind: info.kind });
    else if (state.sites[host]?.level === "fast") fast.push(host);
  }
  const requests = Object.entries(state.requests)
    .filter(([, r]) => now - ms(r.at) <= REQUEST_TTL_MS)
    .sort(([, a], [, b]) => ms(b.at) - ms(a.at))
    .map(([host, r]) => ({ host, at: r.at, ...(r.reason ? { reason: r.reason } : {}) }));
  const paymentRequests = Object.entries(state.payments)
    .filter(([, p]) => paymentPending(p, now))
    .sort(([, a], [, b]) => ms(b.at) - ms(a.at))
    .map(([host, p]) => ({ host, at: p.at }));
  const payments = Object.entries(state.payments)
    .filter(([host]) => paymentAllowed(state, host, now))
    .map(([host, p]) => ({ host, until: p.until! }));
  return {
    requests: requests.slice(0, SUMMARY_LIMIT),
    fast: fast.slice(0, SUMMARY_LIMIT),
    careful: careful.slice(0, SUMMARY_LIMIT),
    paymentRequests: paymentRequests.slice(0, SUMMARY_LIMIT),
    payments: payments.slice(0, SUMMARY_LIMIT),
  };
}

/**
 * The user's decisions from the extension popup or approval card. Only the extension relay calls this, after the
 * paired handshake; no command, flag, environment variable or MCP route reaches it.
 */
export function applyUserDecision(state: PacingState, action: string, host: string, now: number): PacingState {
  const { [host]: _req, ...requests } = state.requests;
  const { [host]: site, ...sites } = state.sites;
  const { [host]: payment, ...payments } = state.payments;
  switch (action) {
    // Only a request still on file can be allowed, so a stale popup card opens nothing.
    case "approvePayment":
      return payment && paymentPending(payment, now)
        ? { ...state, payments: { ...payments, [host]: { at: payment.at, until: iso(now + PAYMENT_WINDOW_MS) } } }
        : state;
    case "denyPayment":
      return { ...state, payments };
    case "approveFast":
      return { ...state, requests, sites: { ...sites, [host]: { level: "fast", setAt: iso(now) } } };
    case "denyFast":
      return { ...state, requests };
    case "setNatural":
      return { ...state, sites };
    case "clearWall": {
      const { [host]: _walls, ...walls } = state.walls;
      return { ...state, walls, sites: site?.level === "careful" ? sites : state.sites };
    }
    default:
      return state;
  }
}

const RELAY_ACTIONS = new Set(["summary", "approveFast", "denyFast", "setNatural", "clearWall", "approvePayment", "denyPayment"]);

/** One `pacing` message from the extension relay: apply the decision, then answer with the summary. */
export function handleRelayPacing(
  msg: Record<string, unknown>,
  file: string,
  normalize: (s: string) => string,
  now = Date.now(),
): { ok: true; summary: PacingSummary } | { ok: false; error: string } {
  const action = String(msg["action"] ?? "");
  if (!RELAY_ACTIONS.has(action)) return { ok: false, error: `INPUT_INVALID: unknown pacing action "${action.slice(0, 40)}"` };
  try {
    if (action === "summary") return { ok: true, summary: pacingSummary(loadPacing(file), now) };
    const host = normalize(String(msg["host"] ?? ""));
    return { ok: true, summary: pacingSummary(updatePacing(file, (s) => applyUserDecision(s, action, host, now), now), now) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/** Hosts in this state that are careful right now (the cheap gate before a tab-host lookup). */
export function hasCarefulHost(state: PacingState, now: number): boolean {
  return [...Object.keys(state.walls), ...Object.keys(state.sites)].some((h) => carefulInfo(state, h, now) !== undefined);
}
