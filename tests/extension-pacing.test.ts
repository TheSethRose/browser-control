import { describe, expect, test } from "bun:test";
// @ts-expect-error Plain ES module in extension/lib without .d.ts
import { autoApprovals, blockedByApprovalCard, createPacingClient, isApprovalCardSender, isPopupSender, normalizePacingSummary, pacingView, slowedUntilText } from "../extension/lib/pacing.js";

const POPUP = "chrome-extension://abc/popup.html";
const iso = (ms: number) => new Date(ms).toISOString();
const NOW = Date.parse("2026-11-28T12:00:00.000Z");

describe("extension pacing summary and view", () => {
  test("a summary the background already normalised still draws its cards and rows (popup normalises again)", () => {
    const now = Date.parse("2026-11-28T12:00:00Z");
    const daemon = {
      requests: [{ host: "a.test", at: "2026-11-28T11:59:00Z" }],
      fast: ["b.test"],
      careful: [{ host: "c.test", until: "2026-11-29T12:00:00Z", kind: "captcha" }],
    };
    const view = pacingView(normalizePacingSummary(daemon), now, "en-US");
    expect(view.cards.map((c: { text: string }) => c.text)).toEqual(["Agent asks: fast mode on a.test"]);
    expect(view.rows.map((r: { host: string; button: string }) => `${r.host} ${r.button}`)).toEqual(["b.test Remove", "c.test Clear"]);
  });

  test("requests are newest first, at most 3; malformed entries are dropped", () => {
    const s = normalizePacingSummary({
      requests: [1, 2, 3, 4].map((i) => ({ host: `h${i}.test`, at: iso(NOW + i) })).concat([{ host: "<b>", at: iso(NOW) }]),
      fast: ["a.test", 7, "bad host"],
      careful: [{ host: "c.test", until: iso(NOW + 1000) }, { host: "d.test", until: "never" }],
    });
    expect(s.requests.map((r: { host: string }) => r.host)).toEqual(["h4.test", "h3.test", "h2.test"]);
    expect(s.fast).toEqual(["a.test"]);
    expect(s.careful.map((c: { host: string }) => c.host)).toEqual(["c.test"]);
    expect(normalizePacingSummary(null)).toEqual({ requests: [], fast: [], careful: [], paymentRequests: [], payments: [] });
  });

  test("the view has one card per request and one row per non-default site", () => {
    const view = pacingView(
      { requests: [{ host: "a.test", at: iso(NOW) }], fast: ["a.test", "c.test"], careful: [{ host: "c.test", until: iso(NOW + 3_600_000) }] },
      NOW,
      "en-US",
    );
    expect(view.cards).toEqual([{ host: "a.test", text: "Agent asks: fast mode on a.test", allow: "approveFast", deny: "denyFast" }]);
    expect(view.rows.map((r: { host: string; button: string; action: string }) => [r.host, r.button, r.action])).toEqual([
      ["a.test", "Remove", "setNatural"],
      ["c.test", "Clear", "clearWall"],
    ]);
    expect(view.rows[1]!.status).toStartWith("Slowed until ");
    expect(pacingView(null)).toEqual({ cards: [], rows: [] });
  });

  test("payment requests are cards with their own decisions; a running approval is a row with Stop", () => {
    const view = pacingView(
      { paymentRequests: [{ host: "shop.test", at: iso(NOW) }], payments: [{ host: "b.test", until: iso(NOW + 60_000) }, { host: "old.test", until: iso(NOW - 1) }] },
      NOW,
      "en-US",
    );
    expect(view.cards).toEqual([
      { host: "shop.test", text: "Agent asks: fill in payment details on shop.test (10 minutes)", allow: "approvePayment", deny: "denyPayment" },
    ]);
    expect(view.rows.map((r: { host: string; button: string; action: string }) => [r.host, r.button, r.action])).toEqual([["b.test", "Stop", "denyPayment"]]);
  });

  test("slowed-until text adds the date only when it is not today", () => {
    const later = new Date(NOW);
    later.setHours(later.getHours() + 1);
    expect(slowedUntilText(later.getTime(), NOW, "en-US")).not.toContain(",");
    expect(slowedUntilText(NOW + 3 * 86_400_000, NOW, "en-US")).toContain(",");
  });

  test("only the popup page counts as a sender for decisions", () => {
    expect(isPopupSender({ url: POPUP }, POPUP)).toBe(true);
    expect(isPopupSender({ url: `${POPUP}#connection`, tab: { id: 3 } }, POPUP)).toBe(true);
    expect(isPopupSender({ url: "https://evil.test/popup.html", tab: { id: 3 } }, POPUP)).toBe(false);
    expect(isPopupSender({ url: `${POPUP}.evil` }, POPUP)).toBe(false);
    expect(isPopupSender({}, POPUP)).toBe(false);
  });
});

describe("approval card", () => {
  test("only the top frame of a tab still on the named site counts as the card", () => {
    const card = { url: "https://shop.test/pay", tab: { id: 3 }, frameId: 0 };
    expect(isApprovalCardSender(card, "shop.test")).toBe(true);
    expect(isApprovalCardSender({ ...card, frameId: 2 }, "shop.test")).toBe(false);
    expect(isApprovalCardSender({ ...card, url: "https://evil.test/" }, "shop.test")).toBe(false);
    expect(isApprovalCardSender({ ...card, tab: undefined }, "shop.test")).toBe(false);
    expect(isApprovalCardSender({ tab: { id: 3 }, frameId: 0 }, "")).toBe(false);
  });

  test("input, script and navigation are blocked while it is up; clearing it is not", () => {
    for (const op of ["cdp", "eval", "bc_call", "resolve_bc_node", "navigate", "reload"]) expect(blockedByApprovalCard(op)).toBe(true);
    for (const op of ["handoff_clear", "list_tabs", "screenshot"]) expect(blockedByApprovalCard(op)).toBe(false);
  });
});

test("Auto approves every waiting request and nothing else", () => {
  const summary = {
    requests: [{ host: "a.test", at: iso(NOW) }],
    paymentRequests: [{ host: "shop.test", at: iso(NOW) }],
    payments: [{ host: "b.test", until: iso(NOW + 1) }],
    careful: [{ host: "c.test", until: iso(NOW + 1) }],
  };
  expect(autoApprovals(summary)).toEqual([
    { action: "approvePayment", host: "shop.test" },
    { action: "approveFast", host: "a.test" },
  ]);
  expect(autoApprovals(null)).toEqual([]);
});

describe("extension pacing client", () => {
  test("a decision sends one pacing frame and resolves with the matching reply", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const client = createPacingClient({ send: (m: Record<string, unknown>) => (sent.push(m), true) });
    const pending = client.request("approveFast", "a.test");
    expect(sent).toEqual([{ type: "pacing", id: 1, action: "approveFast", host: "a.test" }]);
    expect(client.handle({ type: "pacing.summary", id: 99, ok: true })).toBe(true);
    expect(client.handle({ type: "pacing.summary", id: 1, ok: true, summary: { fast: ["a.test"] } })).toBe(true);
    expect(await pending).toEqual({ requests: [], fast: ["a.test"], careful: [], paymentRequests: [], payments: [] });
  });

  test("pushed summaries and replies both reach onSummary; a failed reply does not", async () => {
    const seen: Array<{ requests: unknown[] }> = [];
    const client = createPacingClient({ send: () => true, onSummary: (x: { requests: unknown[] }) => seen.push(x) });
    expect(client.handle({ type: "pacing.summary", ok: true, summary: { requests: [{ host: "a.test", at: iso(NOW) }] } })).toBe(true);
    const pending = client.request("denyFast", "a.test");
    expect(client.handle({ type: "pacing.summary", id: 1, ok: true, summary: { requests: [] } })).toBe(true);
    expect(await pending).toEqual({ requests: [], fast: [], careful: [], paymentRequests: [], payments: [] });
    expect(client.handle({ type: "pacing.summary", ok: false, error: "x" })).toBe(true);
    expect(seen.map((x) => x.requests.length)).toEqual([1, 0]);
  });

  test("unknown actions, bad hosts, no daemon, and a silent daemon all resolve to null", async () => {
    const client = createPacingClient({ send: () => true, timeoutMs: 10 });
    expect(await client.request("turbo", "a.test")).toBeNull();
    expect(await client.request("clearWall", "not a host")).toBeNull();
    expect(await client.request("summary")).toBeNull();
    const offline = createPacingClient({ send: () => false });
    expect(await offline.request("summary")).toBeNull();
    expect(client.handle({ type: "other" })).toBe(false);
  });
});
