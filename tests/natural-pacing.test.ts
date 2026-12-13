import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { InvokeResult } from "@agent-software/core";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BcCallFn, BcCallInput } from "../src/backends/extension";
import {
  createSeededRng,
  planNavDwell,
  planNavStartGap,
  planPaginationGap,
  planTextScrollStep,
  planThinkPause,
} from "../src/natural";
import { PAGE_HELPERS_SOURCE, PAGE_HELPERS_VERSION } from "../src/page-helpers";
import { loadPacing } from "../src/pacing";
import { createPageHelperHandler } from "../src/page-runner";

type Call = { op: string; input: Record<string, unknown> };

type MockOptions = {
  chars?: number;
  url?: string;
  readback?: string;
  locate?: Record<string, string>;
  /** Runs inside the mocked `navigate`, so a test can advance its fake clock over a slow load. */
  onNavigate?: () => void;
  /** Tab a session nav lands on, as the backend picks it (#45 session tab reuse). */
  sessionTab?: string;
  /** What `__bc.wall()` reports after a nav. */
  wall?: string;
};

/**
 * Minimal page-helper invoker: serves the helper expressions the pacing hooks read and lets the
 * test set the document text length, the current URL, and the typed readback.
 */
function makeMock(options: MockOptions = {}) {
  const calls: Call[] = [];
  let url = options.url ?? "https://a.test/1";
  let installed = false;
  const ok = (value: unknown): InvokeResult => ({ ok: true, data: { value } });

  const evaluate = (input: Record<string, unknown>): InvokeResult => {
    const expr = String(input["expression"] ?? "");
    if (expr.includes(PAGE_HELPERS_SOURCE)) installed = true;
    if (!installed && expr.includes("__BC_NEED_INSTALL__")) return ok("__BC_NEED_INSTALL__");
    if (expr.includes("__bc.locate")) {
      const label = /__bc\.locate\("([^"]*)"/.exec(expr)?.[1] ?? "";
      const ref = options.locate?.[label];
      return ref ? ok(ref) : { ok: false, error: { code: "EXECUTION_FAILED", message: `NO_MATCH: ${label}` } };
    }
    // A normal page: the bot-challenge probe answers its complete `{skip,url}` readback.
    if (expr.includes("responseStatus") && expr.includes("visibleSelectors")) return ok(JSON.stringify({ skip: true, url }));
    if (expr.includes("location.href, __bc.chars()")) return ok(`${url}\n${options.chars ?? 0}\n${options.wall ?? ""}`);
    if (expr.includes("location.href, __bc.wall()")) return ok(`${url}\n${options.wall ?? ""}`);
    if (expr.includes("__bc.chars()")) return ok(options.chars ?? 0);
    if (expr.includes("__bc.point")) {
      const detail = JSON.stringify({
        x: 350,
        y: 220,
        hidden: false,
        inView: true,
        box: { left: 250, top: 200, width: 200, height: 40 },
        rect: { left: 250, top: 200, width: 200, height: 40 },
        viewport: { width: 1280, height: 800 },
        stickyTop: 0,
        stickyBottom: 0,
        scroller: {
          kind: "document",
          box: { left: 0, top: 0, width: 1280, height: 800 },
          scrollTop: 0,
          scrollLeft: 0,
          scrollHeight: 3000,
          clientHeight: 800,
          point: { x: 640, y: 400 },
        },
      });
      return ok(expr.includes("__bc.baseline()") ? `${url}\n${detail}` : detail);
    }
    if (expr.includes("__bc.baseline")) return ok(url);
    if (expr.includes("__bc.checkWait")) return ok(JSON.stringify({ matched: true, url, wall: "" }));
    if (expr.includes("__bc.value")) return ok(options.readback ?? "v");
    if (expr.includes("__bc.armInputProbe")) return ok("armed");
    if (expr.includes("__bc.readInputProbe")) return ok(JSON.stringify({ mousedown: 1, mouseup: 1 }));
    if (expr.includes("__bc.focusForType")) return ok("focused");
    if (expr.includes("__bc.guard")) return ok("ok");
    if (expr.includes("__bc.verifyRef")) return ok("e3");
    if (expr.includes("__bc.hitCheck")) return ok(JSON.stringify({ ok: true }));
    if (expr.includes("__bc.text")) return ok(`# Page | ${url}\n\nhello`);
    return ok("ok");
  };

  const invoke = async (op: string, input: Record<string, unknown> = {}): Promise<InvokeResult> => {
    calls.push({ op, input });
    if (op === "evaluate") return evaluate(input);
    if (op === "navigate") {
      url = String(input["url"] ?? url);
      options.onNavigate?.();
      const tab = input["targetId"] ?? (input["sessionKey"] ? options.sessionTab : undefined);
      return { ok: true, data: { loaded: true, url, ...(tab ? { targetId: tab } : {}) } };
    }
    if (op === "execute_cdp") return { ok: true, data: { result: {} } };
    return { ok: true, data: {} };
  };

  return { calls, invoke, getUrl: () => url };
}

/** Fake clock + sleeping recorder so pacing tests never really wait. */
function makeClock() {
  const sleeps: number[] = [];
  let clock = 0;
  return {
    sleeps,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    },
    /** Think pauses (>= 160 ms) are the only sleeps this suite cares about besides nav waits. */
    thinkPauses: () => sleeps.filter((ms) => ms >= 160 && ms <= 420),
  };
}

type HandlerOptions = NonNullable<Parameters<typeof createPageHelperHandler>[3]>;

/** A pacing handler over a mock, wired to a fake clock. `rng` 0.5 makes each planner hit its midpoint. */
function pane(options: MockOptions = {}, extra: HandlerOptions = {}) {
  const mock = makeMock(options);
  const clock = makeClock();
  const handle = createPageHelperHandler(mock.invoke, undefined, undefined, {
    sleep: clock.sleep,
    rng: () => 0.5,
    now: clock.now,
    ...extra,
  });
  return { mock, clock, handle };
}

let cfgDir: string;
let prevNatural: string | undefined;
let prevXdg: string | undefined;

beforeEach(async () => {
  cfgDir = await mkdtemp(join(tmpdir(), "bc-pacing-"));
  prevNatural = process.env["BROWSER_CONTROL_NATURAL"];
  prevXdg = process.env["XDG_CONFIG_HOME"];
  delete process.env["BROWSER_CONTROL_NATURAL"];
  process.env["XDG_CONFIG_HOME"] = cfgDir;
});

afterEach(async () => {
  if (prevNatural === undefined) delete process.env["BROWSER_CONTROL_NATURAL"];
  else process.env["BROWSER_CONTROL_NATURAL"] = prevNatural;
  if (prevXdg === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = prevXdg;
  await rm(cfgDir, { recursive: true, force: true });
});

describe("pacing planners — bounds and seeded determinism", () => {
  const PLANNERS = [
    { plan: (rng: () => number) => planThinkPause(rng), lo: 160, hi: 420 },
    { plan: (rng: () => number) => planNavDwell(4_000, rng), lo: 220, hi: 850 },
    { plan: (rng: () => number) => planPaginationGap(rng), lo: 1_600, hi: 2_800 },
    { plan: (rng: () => number) => planNavStartGap(rng), lo: 2_000, hi: 2_600 },
    { plan: (rng: () => number) => planNavStartGap(rng, true), lo: 4_000, hi: 7_000 },
  ];

  test("every planner stays in bounds and repeats for a seed", () => {
    for (const { plan, lo, hi } of PLANNERS) {
      for (let seed = 1; seed <= 200; seed++) {
        const value = plan(createSeededRng(seed));
        expect(value).toBeGreaterThanOrEqual(lo);
        expect(value).toBeLessThanOrEqual(hi);
        expect(plan(createSeededRng(seed))).toBe(value);
      }
    }
    expect(planPaginationGap(createSeededRng(11))).not.toBe(planPaginationGap(createSeededRng(12)));
  });

  test("think pause and nav dwell follow their formulas", () => {
    const rng = () => 0.5;
    expect(planThinkPause(rng)).toBe(290); // triangular(0.5, 160, 420)
    expect(planThinkPause(rng, 100)).toBe(190); // partial settling subtracts exactly
    expect(planThinkPause(rng, 5_000)).toBe(0); // a slow settle owes nothing
    expect(planNavDwell(0, rng)).toBe(220);
    expect(planNavDwell(4_000, rng)).toBe(548); // 220 + 0.08 * 4000 * 1.025
    expect(planNavDwell(1_000_000, rng)).toBe(850);
  });

  test("planTextScrollStep plans a short eased move (0.35–0.6 of the height) and a reading pause", () => {
    let slow = 0;
    const samples = 4_000;
    const rng = createSeededRng(2026);
    for (let i = 0; i < samples; i++) {
      const step = planTextScrollStep(rng);
      expect(step.heightFactor).toBeGreaterThanOrEqual(0.35);
      expect(step.heightFactor).toBeLessThanOrEqual(0.6);
      expect(step.glideMs).toBeGreaterThanOrEqual(260);
      expect(step.glideMs).toBeLessThanOrEqual(480);
      const normal = step.pauseMs >= 450 && step.pauseMs <= 900;
      const long = step.pauseMs >= 1_100 && step.pauseMs <= 1_900;
      expect(normal || long).toBe(true);
      if (long) slow++;
    }
    const rate = slow / samples;
    expect(rate).toBeGreaterThan(0.08);
    expect(rate).toBeLessThan(0.16);

    const seedRun = (seed: number) =>
      Array.from({ length: 5 }, () => planTextScrollStep(createSeededRng(seed))).map((s) => s.pauseMs);
    expect(seedRun(3)).toEqual(seedRun(3));
  });
});

describe("do/fill think pauses", () => {
  test("pauses 160–420 ms between steps but not after the last one", async () => {
    const { clock, handle } = pane();
    const res = await handle("do", { steps: [{ key: "Tab" }, { key: "Tab" }, { key: "Tab" }], quiet: true });
    expect(res.ok).toBe(true);
    // triangular(0.5, 160, 420) = 290 with this rng.
    expect(clock.thinkPauses()).toEqual([290, 290]);
  });

  test("skips the pause after a wait step and on a per-step fast", async () => {
    const { clock, handle } = pane();
    const waited = await handle("do", { steps: [{ key: "Tab" }, { wait: "Ready" }, { key: "Tab" }], quiet: true });
    expect(waited.ok).toBe(true);
    expect(clock.thinkPauses()).toEqual([290]);

    clock.sleeps.length = 0;
    const fastStep = await handle("do", {
      steps: [{ key: "Tab" }, { key: "Tab", fast: true }, { key: "Tab" }],
      quiet: true,
    });
    expect(fastStep.ok).toBe(true);
    expect(clock.thinkPauses()).toEqual([290]);
  });

  test("fill paces between fields", async () => {
    const { clock, handle } = pane({ readback: "v", locate: { Email: "e3", Name: "e4" } });
    const res = await handle("do", { fill: { Email: "v", Name: "v" }, quiet: true });
    expect(res.ok).toBe(true);
    // One think pause between the fields; typing v2's own 160 ms first-key settle stays inside each type.
    expect(clock.sleeps.filter((ms) => ms === 290)).toEqual([290]);
    expect(clock.sleeps.filter((ms) => ms === 160)).toHaveLength(2);
  });

  test("--fast and natural off add no pauses anywhere", async () => {
    const { clock, handle } = pane();
    const fast = await handle("do", { steps: [{ key: "Tab" }, { key: "Tab" }], fast: true, quiet: true });
    expect(fast.ok).toBe(true);
    expect(clock.sleeps).toHaveLength(0);

    process.env["BROWSER_CONTROL_NATURAL"] = "off";
    const off = await handle("do", { steps: [{ key: "Tab" }, { key: "Tab" }], quiet: true });
    expect(off.ok).toBe(true);
    expect(clock.sleeps).toHaveLength(0);
  });

  test("a malformed step is INPUT_INVALID, not a thrown TypeError", async () => {
    const { handle } = pane();
    const res = await handle("do", { steps: [null], quiet: true });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected a failure");
    expect(res.error.code).toBe("INPUT_VALIDATION_FAILED");
    expect(res.error.message).toContain("INPUT_INVALID");
  });
});

describe("post-nav dwell and pagination gap", () => {
  test("nav and reads never sleep; the next input pays the dwell minus elapsed", async () => {
    const { clock, handle } = pane({ chars: 4_000 });
    expect((await handle("nav", { url: "https://a.test/1" })).ok).toBe(true);
    expect((await handle("text", {})).ok).toBe(true);
    expect((await handle("snap", {})).ok).toBe(true);
    expect(clock.sleeps).toHaveLength(0);

    // dwell = 220 + 0.08 * 4000 * 1.025 = 548; 300 ms of it was reading.
    clock.advance(300);
    expect((await handle("key", { key: "Tab", quiet: true })).ok).toBe(true);
    expect(clock.sleeps.at(0)).toBe(548 - 300);

    // Consumed: later inputs pay only their own key hold.
    clock.sleeps.length = 0;
    expect((await handle("key", { key: "Tab", quiet: true })).ok).toBe(true);
    expect(clock.sleeps.every((ms) => ms <= 130)).toBe(true);
  });

  test("pagination runs from nav dispatch and only for same-host navs under 4 s", async () => {
    let slowLoad = true;
    const { clock, handle } = pane({
      chars: 4_000,
      onNavigate: () => {
        if (!slowLoad) return;
        slowLoad = false;
        clock.advance(1_000);
      },
    });
    // Nav 1 dispatches at t=0 and finishes at t=1000; nav 2 dispatches at t=1500.
    expect((await handle("nav", { url: "https://a.test/1" })).ok).toBe(true);
    clock.advance(500);
    expect((await handle("nav", { url: "https://a.test/2" })).ok).toBe(true);
    // The 2300 ms start gap runs from dispatch (t=0) and leaves 800, not 1800 as a post-load clock would.
    // It already covers the 2200 ms pagination gap, so pagination adds nothing on top.
    expect(clock.sleeps).toEqual([800]);

    // The dwell of the new page still applies before the next input.
    expect((await handle("key", { key: "Tab", quiet: true })).ok).toBe(true);
    expect(clock.sleeps).toEqual([800, 548, 60]);

    // Different host, more than a start gap later: no wait.
    clock.sleeps.length = 0;
    clock.advance(2_000);
    expect((await handle("nav", { url: "https://b.test/1" })).ok).toBe(true);
    expect(clock.sleeps).toHaveLength(0);
    // The cross-host page still owes its full reading dwell before the first input.
    expect((await handle("key", { key: "Tab", quiet: true })).ok).toBe(true);
    expect(clock.sleeps.at(0)).toBe(548);
    clock.sleeps.length = 0;
    clock.advance(4_500);
    expect((await handle("nav", { url: "https://b.test/2" })).ok).toBe(true);
    expect(clock.sleeps).toHaveLength(0);
  });

  test("a session nav keeps its pagination clock though the backend picks its tab; --new-tab owes only the start gap", async () => {
    const { clock, handle } = pane({ sessionTab: "T-session" });
    const sessionKey = "abcdef12";
    expect((await handle("nav", { url: "https://a.test/1", sessionKey })).ok).toBe(true);
    clock.advance(500);
    expect((await handle("nav", { url: "https://a.test/2", sessionKey })).ok).toBe(true);
    expect(clock.sleeps).toEqual([1_800]);
    // A new tab has no page to paginate from, but its start is still spaced from the last nav.
    clock.sleeps.length = 0;
    expect((await handle("nav", { url: "https://a.test/3", newTab: true })).ok).toBe(true);
    expect(clock.sleeps).toEqual([2_300]);
    clock.sleeps.length = 0;
    clock.advance(2_600);
    expect((await handle("nav", { url: "https://a.test/4", newTab: true })).ok).toBe(true);
    expect(clock.sleeps).toEqual([]);
  });

  test("nav --fast and a per-step fast skip the dwell, and natural off records nothing", async () => {
    const { clock, handle } = pane({ chars: 4_000 });
    expect((await handle("nav", { url: "https://a.test/1", fast: true })).ok).toBe(true);
    expect((await handle("key", { key: "Tab", quiet: true })).ok).toBe(true);
    expect(clock.sleeps.every((ms) => ms <= 130)).toBe(true);

    clock.sleeps.length = 0;
    clock.advance(3_000);
    expect((await handle("nav", { url: "https://a.test/1" })).ok).toBe(true);
    // The fast step pays no dwell, and the `wait` after it is skipped by pacing, so nothing is owed.
    expect((await handle("do", { steps: [{ key: "Tab", fast: true }, { wait: "Ready" }], quiet: true })).ok).toBe(true);
    expect(clock.sleeps.filter((ms) => ms >= 220)).toEqual([]);

    process.env["BROWSER_CONTROL_NATURAL"] = "off";
    clock.sleeps.length = 0;
    expect((await handle("nav", { url: "https://a.test/2" })).ok).toBe(true);
    expect((await handle("key", { key: "Tab", quiet: true })).ok).toBe(true);
    expect(clock.sleeps).toHaveLength(0);
  });

  test("the nav probe is attach-free and only asks for the body length when pacing is on", async () => {
    const bcCalls: BcCallInput[] = [];
    const calls: Call[] = [];
    const { invoke } = makeMock({ chars: 4_000 });
    const clock = makeClock();
    const bcCall: BcCallFn = async (input) => {
      bcCalls.push(input);
      const values = input.steps.map((step) =>
        step.kind === "href" ? "https://a.test/1" : step.kind === "bc" && step.method === "chars" ? 4_000 : "",
      );
      const kept = values.filter((_, i) => !input.steps[i]!.discard);
      return { value: input.join === undefined ? values.at(-1) : kept.join(input.join) };
    };
    const handle = createPageHelperHandler(
      async (op, input = {}) => {
        calls.push({ op, input });
        return invoke(op, input);
      },
      undefined,
      undefined,
      { bcCall, sleep: clock.sleep, rng: () => 0.5, now: clock.now },
    );
    /** Whether the bc probe steps added since `from` asked for the body length. */
    const readChars = (from: number): boolean =>
      bcCalls.slice(from).some((c) => c.steps.some((s) => s.kind === "bc" && s.method === "chars"));

    const first = bcCalls.length;
    expect((await handle("nav", { url: "https://a.test/1" }, "extension:42")).ok).toBe(true);
    // The count rides inside the existing bc_call nav probe, so nothing attaches the debugger.
    expect(readChars(first)).toBe(true);
    expect(calls.filter((c) => c.op === "evaluate")).toHaveLength(0);
    expect((await handle("key", { key: "Tab", quiet: true }, "extension:42")).ok).toBe(true);
    expect(clock.sleeps.at(0)).toBe(548);

    // --fast and natural off pay no dwell, so they never read the body text at all.
    const fast = bcCalls.length;
    expect((await handle("nav", { url: "https://a.test/2", fast: true }, "extension:42")).ok).toBe(true);
    expect(readChars(fast)).toBe(false);
    process.env["BROWSER_CONTROL_NATURAL"] = "off";
    const off = bcCalls.length;
    expect((await handle("nav", { url: "https://a.test/3" }, "extension:42")).ok).toBe(true);
    expect(readChars(off)).toBe(false);
  });

  test("implicit targets on different tabs never share dwell state", async () => {
    let active = "target-A";
    const mock = makeMock({ chars: 4_000 });
    const clock = makeClock();
    const handle = createPageHelperHandler(
      async (op, input = {}) => {
        if (op === "get_browser_status") return { ok: true, data: { activeTargetId: active } };
        return mock.invoke(op, input);
      },
      undefined,
      undefined,
      { sleep: clock.sleep, rng: () => 0.5, now: clock.now },
    );

    // Nav on tab A, then switch tabs: tab B must not pay A's dwell.
    expect((await handle("nav", { url: "https://a.test/1" })).ok).toBe(true);
    active = "target-B";
    expect((await handle("key", { key: "Tab", quiet: true })).ok).toBe(true);
    expect(clock.sleeps.every((ms) => ms <= 130)).toBe(true);

    // Back on tab A the dwell is still owed, minus the time tab B's input took.
    active = "target-A";
    expect((await handle("key", { key: "Tab", quiet: true })).ok).toBe(true);
    expect(clock.sleeps.at(-2)).toBe(548 - 60);
  });

  test("hover pays the post-nav dwell before it moves the pointer", async () => {
    const { clock, handle } = pane({ chars: 4_000 });
    expect((await handle("nav", { url: "https://a.test/1" })).ok).toBe(true);
    clock.sleeps.length = 0;
    expect((await handle("hover", { ref: "e5" })).ok).toBe(true);
    expect(clock.sleeps.at(0)).toBe(548);
  });
});

describe("daemon-wide nav start spacing", () => {
  test("navs on different tabs and hosts start at least 2 s apart, and time already spent counts", async () => {
    const { clock, handle } = pane();
    expect((await handle("nav", { url: "https://a.test/1" }, "T1")).ok).toBe(true);
    expect(clock.sleeps).toEqual([]);
    // Another tab, another host, straight after: waits the whole 2300 ms gap.
    expect((await handle("nav", { url: "https://b.test/1" }, "T2")).ok).toBe(true);
    expect(clock.sleeps).toEqual([2_300]);
    // 900 ms of reading is credited against the next gap.
    clock.sleeps.length = 0;
    clock.advance(900);
    expect((await handle("nav", { url: "https://c.test/1" }, "T3")).ok).toBe(true);
    expect(clock.sleeps).toEqual([1_400]);
    // A turn slower than the gap owes nothing.
    clock.sleeps.length = 0;
    clock.advance(2_600);
    expect((await handle("nav", { url: "https://d.test/1" }, "T4")).ok).toBe(true);
    expect(clock.sleeps).toEqual([]);
  });

  for (const late of [false, true]) test(`concurrent navs stay spaced (late timer: ${late})`, async () => {
    const mock = makeMock();
    let clock = 0;
    const waiting: { at: number; wake: () => void }[] = [];
    const starts: number[] = [];
    const record = mock.invoke;
    const invoke = async (op: string, input: Record<string, unknown> = {}) => {
      if (op === "navigate") starts.push(clock);
      return record(op, input);
    };
    const racing = createPageHelperHandler(invoke, undefined, undefined, {
      rng: () => 0.5,
      now: () => clock,
      sleep: (ms: number) => new Promise<void>((wake) => void waiting.push({ at: clock + ms, wake })),
    });
    const all = Promise.all(
      ["T1", "T2", "T3", "T4"].map((tab, i) => racing("nav", { url: `https://h${i}.test/` }, tab)),
    );
    // Run the fake clock forward, waking each sleeper at its own time.
    for (let guard = 0; guard < 200; guard++) {
      await new Promise((r) => setImmediate(r));
      if (starts.length === 4) break;
      const next = waiting.sort((a, b) => a.at - b.at).shift();
      if (!next) continue;
      clock = Math.max(clock, next.at, late ? 5_000 : 0);
      next.wake();
    }
    expect((await all).every((r) => r.ok)).toBe(true);
    expect(starts).toEqual(late ? [0, 5_000, 7_000, 9_000] : [0, 2_300, 4_600, 6_900]);
  });

  test("an explicit fast nav never waits but still starts the clock; natural off never waits", async () => {
    const { clock, handle } = pane();
    expect((await handle("nav", { url: "https://a.test/1" }, "T1")).ok).toBe(true);
    expect((await handle("nav", { url: "https://b.test/1", fast: true }, "T2")).ok).toBe(true);
    expect((await handle("nav", { url: "https://c.test/1", fast: true }, "T3")).ok).toBe(true);
    expect(clock.sleeps).toEqual([]);
    clock.advance(500);
    expect((await handle("nav", { url: "https://d.test/1" }, "T4")).ok).toBe(true);
    expect(clock.sleeps).toEqual([1_800]);

    process.env["BROWSER_CONTROL_NATURAL"] = "off";
    clock.sleeps.length = 0;
    expect((await handle("nav", { url: "https://e.test/1" }, "T5")).ok).toBe(true);
    expect((await handle("nav", { url: "https://f.test/1" }, "T6")).ok).toBe(true);
    expect(clock.sleeps).toEqual([]);
  });

  test("passive reads between navs are never delayed", async () => {
    const { clock, handle } = pane({ chars: 4_000 });
    expect((await handle("nav", { url: "https://a.test/1" }, "T1")).ok).toBe(true);
    expect((await handle("text", {}, "T1")).ok).toBe(true);
    expect((await handle("snap", {}, "T1")).ok).toBe(true);
    expect((await handle("text", {}, "T2")).ok).toBe(true);
    expect(clock.sleeps).toEqual([]);
  });
});

describe("text --scroll in the page", () => {
  const ROWS = 60;
  const ROW_H = 40;
  const VIEW = 400;

  /** A virtualized list in a hand-made DOM, on a virtual clock, so the reader's real code runs with no waiting. */
  async function runScrollRead(startTop: number, scrollPace?: Record<string, number[]>) {
    const writes: number[] = [];
    let top = startTop;
    let clock = 0;
    const maxTop = ROWS * ROW_H - VIEW;
    const rect = { x: 0, y: 0, left: 0, top: 0, right: 600, bottom: VIEW, width: 600, height: VIEW };
    const row = (i: number): any => ({
      id: "",
      innerText: `Row ${i}`,
      textContent: `Row ${i}`,
      offsetTop: i * ROW_H,
      getAttribute: (name: string) => (name === "data-index" ? String(i) : null),
      getBoundingClientRect: () => ({ ...rect, height: ROW_H, bottom: ROW_H }),
    });
    const list: any = {
      children: [],
      clientHeight: VIEW,
      scrollHeight: ROWS * ROW_H,
      parentElement: null,
      get scrollTop() {
        return top;
      },
      set scrollTop(value: number) {
        writes.push(value);
        top = Math.min(maxTop, Math.max(0, value));
      },
      getBoundingClientRect: () => rect,
      // Only the rows in view exist, as in a virtualized grid.
      querySelectorAll: (sel: string) => {
        if (!sel.startsWith(":scope > [role=\"row\"]")) return [];
        const first = Math.floor(top / ROW_H);
        const last = Math.min(ROWS - 1, Math.ceil((top + VIEW) / ROW_H));
        return Array.from({ length: last - first + 1 }, (_, k) => row(first + k));
      },
    };
    const doc: any = {
      body: { innerText: "", querySelectorAll: () => [] },
      documentElement: {},
      scrollingElement: {},
      querySelectorAll: (sel: string) => (sel === "#list" ? [list] : []),
      querySelector: () => null,
    };
    const g = globalThis as any;
    const keys = ["__bc", "document", "getComputedStyle", "innerHeight", "setTimeout"];
    const prev: Record<string, any> = {};
    for (const k of keys) prev[k] = g[k];
    const realNow = performance.now;
    try {
      delete g.__bc;
      g.document = doc;
      g.innerHeight = 800;
      g.getComputedStyle = (el: any) => ({ display: "block", visibility: "visible", overflowY: el === list ? "auto" : "visible" });
      g.setTimeout = (fn: () => void, ms = 0) => {
        clock += ms;
        queueMicrotask(fn);
        return 0;
      };
      performance.now = () => clock;
      new Function(PAGE_HELPERS_SOURCE)();
      const out: string = await g.__bc.scrollRead({ within: "#list", ...(scrollPace ? { scrollPace } : {}) });
      return { out, writes, endTop: top, elapsedMs: clock };
    } finally {
      performance.now = realNow;
      for (const k of keys) {
        if (prev[k] === undefined) delete g[k];
        else g[k] = prev[k];
      }
    }
  }

  const plan = () => {
    const rng = createSeededRng(7);
    const steps = Array.from({ length: 64 }, () => planTextScrollStep(rng));
    return { factors: steps.map((s) => s.heightFactor), pauses: steps.map((s) => s.pauseMs), glides: steps.map((s) => s.glideMs) };
  };
  const jumps = (startTop: number, writes: number[]) => [startTop, ...writes].slice(1).map((w, i) => Math.abs(w - [startTop, ...writes][i]!));

  test("natural reading moves in small increments from where the page is, pauses to read, and never snaps", async () => {
    const pace = plan();
    const read = await runScrollRead(800, pace);
    expect(read.out).toContain(`# [${ROWS} rows read; scrolled to the end of the list]`);
    // Rows come out in page order although the read began part-way down.
    expect(read.out.startsWith("1. Row 0\n2. Row 1\n")).toBe(true);
    // No jump to the top, no sweep step, no snap back: every write is within a third of the view of the last.
    expect(read.writes.length).toBeGreaterThan(200);
    expect(Math.max(...jumps(800, read.writes))).toBeLessThanOrEqual(Math.ceil(VIEW / 3));
    // It stays where the reading ended instead of jumping back to 800.
    expect(read.endTop).toBe(ROWS * ROW_H - VIEW);
    // 2000 px down at no more than 0.6 of the view per step is 9+ steps, each a 260 ms+ move and a 450 ms+ pause.
    expect(read.elapsedMs).toBeGreaterThanOrEqual(9 * (450 + 260));
    // Deterministic for a plan.
    const again = await runScrollRead(800, pace);
    expect(again.writes).toEqual(read.writes);
    expect(again.elapsedMs).toBe(read.elapsedMs);
  });

  test("the fast bulk reader still jumps to the top, sweeps whole screens, and puts the page back", async () => {
    const read = await runScrollRead(800);
    expect(read.out).toContain(`# [${ROWS} rows read; scrolled to the end of the list]`);
    expect(read.writes[0]).toBe(0);
    expect(read.writes[1]).toBe(360); // 0.9 of the view
    expect(read.writes.at(-1)).toBe(800);
    expect(read.endTop).toBe(800);
    expect(read.writes.length).toBeLessThan(20);
  });

  test("a plan without move times (an older daemon) keeps the bulk reader's stepped path", async () => {
    const { factors, pauses } = plan();
    const read = await runScrollRead(0, { factors, pauses });
    expect(read.out).toContain(`# [${ROWS} rows read;`);
    expect(read.endTop).toBe(0);
  });
});

describe("text --scroll pace", () => {
  const scrollPaceOf = (expr: string): { factors: number[]; pauses: number[]; glides: number[] } | undefined => {
    const match = /"scrollPace":\{"factors":\[([^\]]*)\],"pauses":\[([^\]]*)\],"glides":\[([^\]]*)\]\}/.exec(expr);
    if (!match) return undefined;
    const parse = (raw: string) => (raw.trim() === "" ? [] : raw.split(",").map(Number));
    return { factors: parse(match[1]!), pauses: parse(match[2]!), glides: parse(match[3]!) };
  };

  const lastScrollExpr = (mock: ReturnType<typeof makeMock>): string =>
    String(mock.calls.filter((c) => c.op === "evaluate").at(-1)?.input["expression"] ?? "");

  test("natural on plans short eased steps with reading pauses; --fast sends no plan and keeps the bulk reader", async () => {
    const natural = pane({}, { rng: createSeededRng(42) });
    expect((await natural.handle("text", { scroll: true })).ok).toBe(true);
    const plan = scrollPaceOf(lastScrollExpr(natural.mock));
    expect(plan).toBeDefined();
    expect(plan!.factors).toHaveLength(64);
    expect(plan!.pauses).toHaveLength(64);
    expect(plan!.glides).toHaveLength(64);
    for (const factor of plan!.factors) {
      expect(factor).toBeGreaterThanOrEqual(0.35);
      expect(factor).toBeLessThanOrEqual(0.6);
    }
    for (const pause of plan!.pauses) {
      expect((pause >= 450 && pause <= 900) || (pause >= 1_100 && pause <= 1_900)).toBe(true);
    }
    for (const glide of plan!.glides) {
      expect(glide).toBeGreaterThanOrEqual(260);
      expect(glide).toBeLessThanOrEqual(480);
    }

    const fast = pane({}, { rng: createSeededRng(42) });
    expect((await fast.handle("text", { scroll: true, fast: true })).ok).toBe(true);
    expect(scrollPaceOf(lastScrollExpr(fast.mock))).toBeUndefined();
  });

  test("the plan cycles past its 64 steps and the 200 px floor is fast-path only", () => {
    const source = PAGE_HELPERS_SOURCE;
    // Cycling, so a long read keeps its paced size and pause instead of dropping to 0.9x / 120 ms.
    expect(source).toContain("scrollIdx % fLen");
    expect(source).toContain("scrollIdx % pLen");
    // Paced steps use the planned length even in a short scroller; the floor stays in the fast path.
    expect(source).toContain("Number.isFinite(factor) ? Math.round(height * factor) : Math.max(200");
  });

  test("helpers v15 ship the attach-free chars reader, stay plain JavaScript, and match the extension copy", () => {
    expect(PAGE_HELPERS_VERSION).toBe(15);
    expect(PAGE_HELPERS_SOURCE).toContain("scrollRead, text, chars,");
    expect(PAGE_HELPERS_SOURCE).toContain("opts.scrollPace");
    expect(PAGE_HELPERS_SOURCE).toContain("planOf('glides')");
    expect(() => new Function(PAGE_HELPERS_SOURCE)).not.toThrow();
    // No debugger attach anywhere in the page helper.
    expect(PAGE_HELPERS_SOURCE).not.toContain("Runtime.enable");
    const shipped = readFileSync(new URL("../extension/page-helpers.js", import.meta.url), "utf8");
    expect(shipped).toBe(PAGE_HELPERS_SOURCE);
  });
});

describe("site pacing levels", () => {
  const T0 = new Date(0).toISOString();
  const withState = (state: Record<string, unknown>, options: MockOptions = {}) => {
    const pacingFile = join(cfgDir, "browser-control-pacing.json");
    writeFileSync(pacingFile, JSON.stringify({ version: 1, sites: {}, walls: {}, requests: {}, ...state }));
    return { pacingFile, ...pane({ chars: 4_000, ...options }, { pacingFile }) };
  };
  const out = (res: InvokeResult) => (res.ok ? String((res.data as Record<string, unknown>)["value"]) : res.error.message);
  const captchaAtT0 = { walls: { "a.test": [{ kind: "captcha", at: T0 }] } };
  const tabSteps = { steps: [{ key: "Tab" }, { key: "Tab" }, { key: "Tab" }], quiet: true };

  test("a fast host runs as if --fast was passed, unless the call asks for natural", async () => {
    const { clock, handle } = withState({ sites: { "a.test": { level: "fast", setAt: T0 } } });
    expect((await handle("nav", { url: "https://a.test/1" })).ok).toBe(true);
    expect((await handle("do", tabSteps)).ok).toBe(true);
    expect(clock.thinkPauses()).toEqual([]);
    expect((await handle("do", { ...tabSteps, natural: true })).ok).toBe(true);
    expect(clock.thinkPauses()).toEqual([290, 290]);
  });

  test("a careful host ignores --fast and the off switch, pauses 400-900 ms, and says why", async () => {
    process.env["BROWSER_CONTROL_NATURAL"] = "off";
    const { clock, handle } = withState(captchaAtT0);
    const nav = await handle("nav", { url: "https://a.test/1", fast: true });
    expect(out(nav)).toContain("# careful: captcha wall seen on a.test; slowed until 1970-01-02T00:00:00.000Z (--fast ignored)");
    const res = await handle("do", { ...tabSteps, fast: true, steps: [{ key: "Tab" }, { key: "Tab", fast: true }, { key: "Tab" }] });
    expect(clock.sleeps.filter((ms) => ms === 650)).toEqual([650, 650]); // triangular(0.5, 400, 900)
    expect(out(res).match(/^# careful:/gm)).toHaveLength(1);
    const plain = await handle("key", { key: "Tab", quiet: true });
    expect(out(plain)).toMatch(/# careful: .*slowed until [^(]*$/m);
  });

  test("a careful host spaces same-host navs 4-7 s apart", async () => {
    const { clock, handle } = withState(captchaAtT0);
    expect((await handle("nav", { url: "https://a.test/1" })).ok).toBe(true);
    clock.advance(4_500);
    expect((await handle("nav", { url: "https://a.test/2" })).ok).toBe(true);
    expect(clock.sleeps).toEqual([1_000]); // 5500 ms gap from dispatch, 4500 already passed
  });

  test("read-urls reads one at a time when the tab or a URL is on a careful host", async () => {
    const { mock, handle } = withState(captchaAtT0);
    const concurrencyOf = async (urls: string[]) => {
      mock.calls.length = 0;
      await handle("read-urls", { urls, concurrency: 4 });
      const expr = mock.calls.map((c) => String(c.input["expression"] ?? "")).find((e) => e.includes("readUrls"));
      return /"concurrency":(\d+)/.exec(expr ?? "")?.[1];
    };
    expect((await handle("nav", { url: "https://b.test/1" })).ok).toBe(true);
    expect(await concurrencyOf(["https://b.test/2"])).toBe("4");
    expect(await concurrencyOf(["https://b.test/2", "https://a.test/x"])).toBe("1");
  });

  test("a wall is recorded once per host per 10 minutes, and two walls widen the window to 72 h", async () => {
    const { clock, handle, pacingFile } = withState({}, { wall: "captcha" });
    const first = await handle("nav", { url: "https://a.test/1" });
    expect(out(first)).toContain("# WALL: captcha");
    expect(out(first)).toContain("# careful: captcha wall seen on a.test; slowed until 1970-01-02T00:00:00.000Z");
    await handle("nav", { url: "https://a.test/2" });
    expect(loadPacing(pacingFile).walls["a.test"]).toHaveLength(1);
    clock.advance(11 * 60_000);
    const again = await handle("nav", { url: "https://a.test/3" });
    expect(loadPacing(pacingFile).walls["a.test"]).toHaveLength(2);
    // The second nav waited out the careful 5500 ms start gap, so the clock is 5.5 s further on.
    expect(out(again)).toContain("slowed until 1970-01-04T00:11:05.500Z");
  });

  test("no pacing file means no levels and no extra lines", async () => {
    const { handle } = pane({ wall: "captcha" });
    expect(out(await handle("nav", { url: "https://a.test/1" }))).not.toContain("# careful:");
    expect(out(await handle("pace", { sub: "status" }))).toContain("UNAVAILABLE");
  });
});
