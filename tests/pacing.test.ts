import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeSite } from "../src/notes";
import {
  agentSetNatural,
  applyUserDecision,
  carefulUntil,
  effectiveLevel,
  emptyPacing,
  loadPacing,
  onPacingChange,
  pacingSummary,
  parsePacing,
  paymentAllowed,
  prunePacing,
  recordWall,
  requestFast,
  requestPayment,
  runPaceCommand,
  setCareful,
  type PacingState,
  updatePacing,
} from "../src/pacing";
import { createPageHelperHandler } from "../src/page-runner";
import { shouldPaste } from "../src/typing";

const H = 60 * 60 * 1000;
const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const state = (over: Partial<PacingState>): PacingState => ({ ...emptyPacing(), ...over });

describe("effectiveLevel and carefulUntil", () => {
  test("natural by default; the stored level otherwise; a wall inside its window wins", () => {
    const s = state({ sites: { "a.test": { level: "fast", setAt: at(-H) } } });
    expect(effectiveLevel(emptyPacing(), "a.test", NOW)).toBe("natural");
    expect(effectiveLevel(s, "a.test", NOW)).toBe("fast");
    const walled = { ...s, walls: { "a.test": [{ kind: "captcha", at: at(-23 * H) }] } };
    expect(effectiveLevel(walled, "a.test", NOW)).toBe("careful");
    expect(carefulUntil(walled, "a.test", NOW)).toBe(NOW + H);
    expect(effectiveLevel(walled, "a.test", NOW + 2 * H)).toBe("fast");
  });

  test("two walls in 7 days stretch the window to 72 h from the newest", () => {
    const s = state({ walls: { "a.test": [{ kind: "captcha", at: at(-6 * 24 * H) }, { kind: "rate-limit", at: at(-48 * H) }] } });
    expect(effectiveLevel(s, "a.test", NOW)).toBe("careful");
    expect(carefulUntil(s, "a.test", NOW)).toBe(NOW + 24 * H);
    // Past 7 days the old wall no longer counts, so only the 24 h window would apply (already over).
    expect(effectiveLevel(s, "a.test", NOW + 25 * H)).toBe("natural");
  });

  test("a manual careful level holds until its time, and a later wall can extend it", () => {
    const s = setCareful(emptyPacing(), "a.test", 2, NOW);
    expect(carefulUntil(s, "a.test", NOW)).toBe(NOW + 2 * H);
    const walled = recordWall(s, "a.test", "captcha", NOW).state;
    expect(carefulUntil(walled, "a.test", NOW)).toBe(NOW + 24 * H);
    expect(effectiveLevel(s, "a.test", NOW + 3 * H)).toBe("natural");
  });
});

describe("pruning, recording and agent changes", () => {
  test("prune drops walls past 7 days, requests past 24 h, and expired manual levels", () => {
    const s = state({
      sites: { "a.test": { level: "careful", setAt: at(-3 * H), until: at(-H) }, "b.test": { level: "fast", setAt: at(-99 * H) } },
      walls: { "a.test": [{ kind: "captcha", at: at(-8 * 24 * H) }, { kind: "captcha", at: at(-H) }] },
      requests: { "a.test": { at: at(-25 * H) }, "b.test": { at: at(-H) } },
    });
    const p = prunePacing(s, NOW);
    expect(Object.keys(p.sites)).toEqual(["b.test"]);
    expect(p.walls["a.test"]).toEqual([{ kind: "captcha", at: at(-H) }]);
    expect(Object.keys(p.requests)).toEqual(["b.test"]);
  });

  test("recordWall keeps one record per host per 10 minutes", () => {
    let s = recordWall(emptyPacing(), "a.test", "captcha", NOW).state;
    expect(recordWall(s, "a.test", "rate-limit", NOW + 9 * 60_000).recorded).toBe(false);
    expect(recordWall(s, "b.test", "captcha", NOW).recorded).toBe(true);
    s = recordWall(s, "a.test", "rate-limit", NOW + 10 * 60_000).state;
    expect(s.walls["a.test"]!.map((w) => w.kind)).toEqual(["captcha", "rate-limit"]);
  });

  test("the agent can return fast to natural but never lift careful", () => {
    const fast = state({ sites: { "a.test": { level: "fast", setAt: at(0) } } });
    expect(agentSetNatural(fast, "a.test").sites).toEqual({});
    const manual = setCareful(emptyPacing(), "a.test", 5, NOW);
    expect(agentSetNatural(manual, "a.test")).toBe(manual);
    expect(effectiveLevel(setCareful(fast, "a.test", 1, NOW), "a.test", NOW)).toBe("careful");
  });

  test("requestFast changes no level and keeps a short, clean reason", () => {
    const s = requestFast(emptyPacing(), "a.test", `long\u0007${"x".repeat(300)}`, NOW);
    expect(effectiveLevel(s, "a.test", NOW)).toBe("natural");
    expect(s.requests["a.test"]!.reason!.length).toBeLessThanOrEqual(200);
    expect(s.requests["a.test"]!.reason).not.toContain("\u0007");
  });

  test("parsePacing drops malformed entries", () => {
    const p = parsePacing({ sites: { a: { level: "turbo", setAt: at(0) }, b: { level: "careful", setAt: at(0) } }, walls: { c: [{ kind: 1 }] }, requests: { d: {} } });
    expect(p).toEqual(emptyPacing());
  });

  test("careful turns long-text paste off", () => {
    expect(shouldPaste({ chars: 250, natural: true, secure: false })).toBe(true);
    expect(shouldPaste({ chars: 250, natural: true, secure: false, careful: true })).toBe(false);
  });
});

describe("pace command", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bc-pace-"));
    file = join(dir, "browser-control", "pacing.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const pace = (input: Record<string, unknown>, now = NOW) => runPaceCommand(input, file, normalizeSite, now);
  const textOf = (r: ReturnType<typeof pace>) => (r.ok ? r.text : r.message);

  test("careful, status and natural; natural never clears a wall window", () => {
    expect(textOf(pace({ sub: "status" }))).toBe("# pacing: every site is natural");
    expect(textOf(pace({ sub: "careful", site: "https://A.test/path", hours: "3" }))).toBe(`# a.test is careful until ${at(3 * H)}`);
    expect(textOf(pace({ sub: "status" }))).toContain(`a.test  careful until ${at(3 * H)} (pace careful)`);
    expect(textOf(pace({ sub: "natural", site: "a.test" }))).toContain("stays careful");
    writeFileSync(file, JSON.stringify({ version: 1, sites: {}, walls: { "a.test": [{ kind: "captcha", at: at(0) }] }, requests: {} }));
    expect(textOf(pace({ sub: "natural", site: "a.test" }))).toContain(`stays careful until ${at(24 * H)}`);
    expect(effectiveLevel(loadPacing(file), "a.test", NOW)).toBe("careful");
  });

  test("request-fast records a pending request, says the user must approve it, and changes no level", () => {
    const r = pace({ sub: "request-fast", site: "a.test", reason: "bulk export" });
    expect(textOf(r)).toContain("the user must click Allow in the Browser Control dropdown");
    expect(effectiveLevel(loadPacing(file), "a.test", NOW)).toBe("natural");
    expect(textOf(pace({ sub: "status", site: "a.test" }))).toContain(`a.test  fast requested ${at(0)}: bulk export`);
  });

  test("the file and its folder are private", () => {
    pace({ sub: "careful", site: "a.test" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "browser-control")).mode & 0o777).toBe(0o700);
  });

  test("pace fast and pace clear are refused, through the command and the page handler", async () => {
    for (const sub of ["fast", "clear"]) {
      const r = pace({ sub, site: "a.test" });
      expect(r.ok).toBe(false);
      expect(textOf(r)).toStartWith("REFUSED: only the user can");
    }
    const handle = createPageHelperHandler(async () => ({ ok: true, data: {} }) as never, undefined, undefined, { pacingFile: file });
    for (const sub of ["fast", "clear"]) {
      const res = await handle("pace", { sub, site: "a.test" });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.message).toContain("REFUSED");
    }
    expect(loadPacing(file)).toEqual(emptyPacing());
    expect(pace({ sub: "careful", site: "a.test", hours: "-1" }).ok).toBe(false);
    expect(pace({ sub: "careful" }).ok).toBe(false);
  });
});

describe("payment approval", () => {
  const M = 60_000;
  const asked = requestPayment(emptyPacing(), "shop.test", NOW);

  test("a request opens nothing; Allow opens that host for 10 minutes; Deny or Stop closes it", () => {
    expect(paymentAllowed(asked, "shop.test", NOW)).toBe(false);
    expect(pacingSummary(asked, NOW).paymentRequests.map((r) => r.host)).toEqual(["shop.test"]);
    const ok = applyUserDecision(asked, "approvePayment", "shop.test", NOW);
    expect(paymentAllowed(ok, "shop.test", NOW + 9 * M)).toBe(true);
    expect(paymentAllowed(ok, "shop.test", NOW + 10 * M)).toBe(false);
    expect(paymentAllowed(ok, "other.test", NOW)).toBe(false);
    expect(pacingSummary(ok, NOW).paymentRequests).toEqual([]);
    // Asking again during the window must not end it.
    expect(requestPayment(ok, "shop.test", NOW + M)).toBe(ok);
    expect(applyUserDecision(ok, "denyPayment", "shop.test", NOW).payments).toEqual({});
  });

  test("Allow without a live request does nothing, and stale entries are pruned", () => {
    expect(applyUserDecision(emptyPacing(), "approvePayment", "shop.test", NOW).payments).toEqual({});
    expect(paymentAllowed(applyUserDecision(asked, "approvePayment", "shop.test", NOW + 2 * H), "shop.test", NOW + 2 * H)).toBe(false);
    expect(prunePacing(asked, NOW + 2 * H).payments).toEqual({});
    expect(prunePacing(asked, NOW + M).payments).toEqual(asked.payments);
  });

  test("a malformed or far-future approval in the file never counts", () => {
    const read = parsePacing({ payments: { a: { at: at(0), until: "soon" }, b: { at: at(0), until: at(24 * H) }, c: 1 } });
    expect(Object.keys(read.payments)).toEqual(["b"]);
    expect(paymentAllowed(read, "b", NOW)).toBe(false);
  });
});

describe("change hook", () => {
  test("every write tells the listeners which file changed, until they unsubscribe", () => {
    const dir = mkdtempSync(join(tmpdir(), "bc-pacing-hook-"));
    const file = join(dir, "pacing.json");
    const seen: string[] = [];
    const stop = onPacingChange((f) => seen.push(f));
    try {
      updatePacing(file, (s) => requestFast(s, "a.test", undefined, NOW), NOW);
      stop();
      updatePacing(file, (s) => s, NOW);
      expect(seen).toEqual([file]);
    } finally {
      stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("payment approval card", () => {
  const dir = mkdtempSync(join(tmpdir(), "bc-approval-card-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  let n = 0;

  /** Types into a focused payment field on shop.test. `onWait` runs at each pause while the card is up. */
  async function typeInto(opts: { target?: string; startError?: string; onWait?: (file: string, setHost: (h: string) => void) => void }) {
    const file = join(dir, `${n++}.json`);
    let host = "shop.test";
    let t = NOW;
    const ops: string[] = [];
    const typed: string[] = [];
    const invoke = async (op: string, input: Record<string, unknown> = {}) => {
      const text = JSON.stringify(input);
      if (op === "execute_cdp" && text.includes("Input.")) typed.push(text);
      if (text.includes("location.host")) return { ok: true, data: { value: host } } as never;
      return { ok: true, data: { value: "" } } as never;
    };
    const bcCall = async (input: { steps: Array<{ method: string; args?: unknown[] }> }) => {
      const step = input.steps.find((x) => x.method === "guardFocused");
      if (step && step.args?.[0] !== true) throw new Error("REFUSED: the focused field is a payment field; the user must allow it first");
      return { value: step ? "ok" : host };
    };
    const handle = createPageHelperHandler(invoke, undefined, undefined, {
      pacingFile: file,
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
        if (ops.at(-1) === "approval_start") opts.onWait?.(file, (h) => (host = h));
      },
      bcCall: bcCall as never,
      extensionRequest: async (op: string) => {
        ops.push(op);
        if (op === "approval_start" && opts.startError) throw new Error(opts.startError);
        return { ok: true };
      },
    });
    const res = await handle("type", { focused: true, text: "937", fast: true, quiet: true }, opts.target ?? "extension:7");
    return { res, ops, typed, message: res.ok ? "" : res.error.message, waited: t - NOW };
  }
  const answer = (action: string) => (file: string) => {
    updatePacing(file, (s) => applyUserDecision(s, action, "shop.test", NOW), NOW);
  };

  test("Approve lets the same command go on and type", async () => {
    const r = await typeInto({ onWait: answer("approvePayment") });
    expect(r.message).toBe("");
    expect(r.ops).toEqual(["approval_start", "handoff_clear"]);
    expect(r.typed.length).toBeGreaterThan(0);
  });

  test("Deny, no answer, a tab that moved, and no card all type nothing", async () => {
    const denied = await typeInto({ onWait: answer("denyPayment") });
    expect(denied.message).toStartWith("REFUSED: the user denied payment details on shop.test");
    const silent = await typeInto({});
    expect(silent.message).toContain("has not answered the Approve card");
    expect(silent.waited).toBeGreaterThanOrEqual(90_000);
    const moved = await typeInto({ onWait: (file, setHost) => (answer("approvePayment")(file), setHost("evil.test")) });
    expect(moved.message).toStartWith("NEEDS_APPROVAL: the tab left shop.test");
    const old = await typeInto({ startError: 'INPUT_INVALID: unknown extension op "approval_start"' });
    expect(old.message).toContain("click the Browser Control toolbar icon");
    expect(old.ops).toEqual(["approval_start"]);
    for (const r of [denied, silent, moved]) expect(r.ops).toEqual(["approval_start", "handoff_clear"]);
    for (const r of [denied, silent, moved, old]) expect(r.typed).toEqual([]);
  });
});
