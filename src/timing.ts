/**
 * Rolling per-command timing log: one JSON line per daemon command in
 * `$XDG_CACHE_HOME/browser-control/timing.jsonl` (default `~/.cache/browser-control`).
 * A row holds the command name, the tab's host, and where the time went. Never typed text,
 * URLs with paths, selectors, labels, or any argument values.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFile, mkdir, readFile, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export type TimingKind = "pause" | "type" | "wait";
export type TimingAcc = { pause: number; type: number; wait: number; site: string; natural?: boolean };
export type TimingRow = {
  t: string;
  cmd: string;
  site: string;
  ok: boolean;
  totalMs: number;
  pauseMs: number;
  typeMs: number;
  waitMs: number;
  natural: boolean;
};

/** Past this size the log rolls to `timing.1.jsonl`, so the two files stay near 4 MB together. */
export const TIMING_ROLL_BYTES = 2 * 1024 * 1024;
export const TIMING_FILE = "timing.jsonl";
export const TIMING_OLD_FILE = "timing.1.jsonl";

const current = new AsyncLocalStorage<TimingAcc>();
const inside = new AsyncLocalStorage<true>();

export const newTimingAcc = (): TimingAcc => ({ pause: 0, type: 0, wait: 0, site: "" });

/** Run one command with `acc` collecting its pause, typing and page-wait time. */
export function runTimed<T>(acc: TimingAcc, fn: () => T): T {
  return current.run(acc, fn);
}

/**
 * Add `fn`'s wall time to `kind` on the running command. Only the outermost timed section counts,
 * so a key hold inside typing stays typing time and nothing is counted twice.
 */
export async function timed<T>(kind: TimingKind, fn: () => Promise<T>): Promise<T> {
  const acc = current.getStore();
  if (!acc || inside.getStore()) return fn();
  const t0 = performance.now();
  try {
    return await inside.run(true, fn);
  } finally {
    acc[kind] += performance.now() - t0;
  }
}

/** Record the tab's host (host[:port] only) for the running command. */
export function noteTimingSite(host: string): void {
  const acc = current.getStore();
  if (acc && host) acc.site = host;
}

/** Record whether the running command used natural pacing; the outermost command decides. */
export function noteTimingNatural(on: boolean): void {
  const acc = current.getStore();
  if (acc && acc.natural === undefined) acc.natural = on;
}

export function timingDir(env: Record<string, string | undefined> = process.env): string {
  return join(env["XDG_CACHE_HOME"] || join(homedir(), ".cache"), "browser-control");
}

/** `BROWSER_CONTROL_TIMING=off` (or 0/false/no) turns the log off. */
export function timingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return !/^(off|0|false|no)$/i.test((env["BROWSER_CONTROL_TIMING"] ?? "").trim());
}

const SITE_RE = /^[a-z0-9.-]*(?::\d+)?$|^\[[0-9a-f:.]+\](?::\d+)?$/i;
const CMD_RE = /^[a-z0-9_:-]{1,48}$/i;

/** Build a log row; anything that is not a plain command name or host is dropped. */
export function timingRow(cmd: string, ok: boolean, totalMs: number, acc: TimingAcc, at = new Date()): TimingRow {
  const ms = (n: number) => Math.max(0, Math.round(n));
  return {
    t: at.toISOString(),
    cmd: CMD_RE.test(cmd) ? cmd : "other",
    site: SITE_RE.test(acc.site) ? acc.site.toLowerCase() : "",
    ok,
    totalMs: ms(totalMs),
    pauseMs: ms(acc.pause),
    typeMs: ms(acc.type),
    waitMs: ms(acc.wait),
    natural: acc.natural === true,
  };
}

let chain: Promise<void> = Promise.resolve();

/** Queue one row. Writes run in order off the reply path, and every failure is swallowed. */
export function appendTiming(row: TimingRow, dir = timingDir()): Promise<void> {
  chain = chain.then(() => writeRow(dir, row)).catch(() => {});
  return chain;
}

async function writeRow(dir: string, row: TimingRow): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, TIMING_FILE);
  const size = await stat(file).then((s) => s.size, () => 0);
  if (size > TIMING_ROLL_BYTES) await rename(file, join(dir, TIMING_OLD_FILE));
  await appendFile(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

/** Rows from both files, oldest first. Unreadable lines are skipped. */
export async function readTimingRows(dir = timingDir()): Promise<TimingRow[]> {
  const rows: TimingRow[] = [];
  for (const name of [TIMING_OLD_FILE, TIMING_FILE]) {
    const text = await readFile(join(dir, name), "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (line === "") continue;
      try {
        const r = JSON.parse(line) as TimingRow;
        if (r && typeof r.cmd === "string" && typeof r.totalMs === "number") rows.push(r);
      } catch {}
    }
  }
  return rows;
}

/** The last `last` rows, optionally for one site. */
export function selectTimingRows(rows: TimingRow[], opts: { last?: number; site?: string } = {}): TimingRow[] {
  const site = opts.site?.trim().toLowerCase();
  const picked = site ? rows.filter((r) => r.site === site) : rows;
  const last = opts.last !== undefined && Number.isFinite(opts.last) && opts.last > 0 ? Math.floor(opts.last) : 200;
  return picked.slice(-last);
}

/** Count, total, the pause / typing / page wait / other split, and the 5 slowest commands. */
export function summarizeTiming(rows: TimingRow[]): string {
  if (rows.length === 0) return "# timing: no commands logged";
  const sum = (f: (r: TimingRow) => number) => rows.reduce((n, r) => n + f(r), 0);
  const total = sum((r) => r.totalMs);
  const parts: Array<[string, number]> = [
    ["pause", sum((r) => r.pauseMs)],
    ["typing", sum((r) => r.typeMs)],
    ["page wait", sum((r) => r.waitMs)],
    ["other", sum((r) => Math.max(0, r.totalMs - r.pauseMs - r.typeMs - r.waitMs))],
  ];
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  const pct = (ms: number) => (total > 0 ? `${Math.round((ms / total) * 100)}%` : "0%");
  const slowest = [...rows].sort((a, b) => b.totalMs - a.totalMs).slice(0, 5);
  return [
    `# timing: ${rows.length} command${rows.length === 1 ? "" : "s"}, ${secs(total)} total`,
    ...parts.map(([name, ms]) => `${name.padEnd(9)} ${secs(ms).padStart(9)} ${pct(ms).padStart(4)}`),
    "# slowest",
    ...slowest.map((r) => `${String(r.totalMs).padStart(7)} ms  ${r.cmd}  ${r.site || "-"}`),
  ].join("\n");
}
