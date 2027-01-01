import { afterEach, describe, expect, test } from "bun:test";
// @ts-expect-error Plain ES module in extension/lib without .d.ts
import { armLeaveDialogs, assertMayLeaveUnsaved, probeBeforeUnloadHandlerInPage, probeUnsaved, probeUnsavedInPage, unsavedDecision } from "../extension/lib/unsaved-guard.js";
import type { InvokeResult } from "@agent-software/core";
import { inspectPerf } from "../src/devtools";
import { clearOwnedCdpTargets, recordOwnedCdpTarget } from "../src/session";
import { UNSAVED_PROBE_EXPRESSION, parseUnsavedProbe, probeHref, unsavedRefusal, withHandlerPresent } from "../src/unsaved";

const guardedProbe = { probed: true, guarded: true, reasons: ["unsaved-form-fields"], dirtyCount: 2, handlerPresent: false, editablePresent: false };
const cleanProbe = { probed: true, guarded: false, reasons: [], dirtyCount: 0, handlerPresent: false, editablePresent: false };
const unprobed = { probed: false, guarded: false, reasons: [], dirtyCount: 0, handlerPresent: false, editablePresent: false, href: "" };

describe("unsavedDecision (extension ownership rules)", () => {
  test("guarded agent tab without leave stops with UNSAVED_WORK naming --leave", () => {
    const d = unsavedDecision({ probe: guardedProbe, leave: false, agentOwned: true, tabId: 7, action: "navigate" });
    expect(d.allow).toBe(false);
    if (!d.allow) {
      expect(d.code).toBe("UNSAVED_WORK");
      expect(d.message).toContain("UNSAVED_WORK");
      expect(d.message).toContain("--leave");
      expect(d.message).toContain("unsaved-form-fields");
    }
  });

  test("guarded agent tab with leave is allowed", () => {
    expect(unsavedDecision({ probe: guardedProbe, leave: true, agentOwned: true, tabId: 7, action: "close" }).allow).toBe(true);
  });

  test("guarded tab Browser Control did not open stops even with leave", () => {
    const d = unsavedDecision({ probe: guardedProbe, leave: true, agentOwned: false, tabId: 9, action: "navigate" });
    expect(d.allow).toBe(false);
    if (!d.allow) expect(d.message).toStartWith("REFUSED:");
  });

  test("unprobed tab Browser Control did not open is refused blind", () => {
    const d = unsavedDecision({ probe: unprobed, leave: true, agentOwned: false, tabId: 9, action: "reload" });
    expect(d.allow).toBe(false);
    if (!d.allow) expect(d.code).toBe("UNSAVED_WORK");
  });

  test("unprobed agent tab is allowed (restricted pages keep working)", () => {
    expect(unsavedDecision({ probe: unprobed, leave: false, agentOwned: true, tabId: 7, action: "navigate" }).allow).toBe(true);
  });

  test("clean page is always allowed", () => {
    expect(unsavedDecision({ probe: cleanProbe, leave: false, agentOwned: false, tabId: 9, action: "close" }).allow).toBe(true);
  });
});

function fakeChromeWithProbe(result: unknown) {
  const calls: Array<Record<string, unknown>> = [];
  const chrome = {
    scripting: {
      executeScript: async (details: Record<string, unknown>) => {
        calls.push(details);
        return [{ result }];
      },
    },
  };
  return { chrome, calls };
}

describe("assertMayLeaveUnsaved", () => {
  test("throws coded UNSAVED_WORK for a guarded agent tab without leave, after probing in ISOLATED world", async () => {
    const { chrome, calls } = fakeChromeWithProbe({ probed: true, dirtyCount: 2, editablePresent: false });
    await expect(
      assertMayLeaveUnsaved(chrome, { tabId: 7, action: "navigate", isAgentTab: () => true }),
    ).rejects.toThrow(/UNSAVED_WORK/);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.["world"]).toBe("ISOLATED");
    expect(calls[1]?.["world"]).toBe("MAIN");
    expect((calls[0]?.["target"] as Record<string, unknown>)["tabId"]).toBe(7);
  });

  test("allows the same tab with leave", async () => {
    const { chrome } = fakeChromeWithProbe({ probed: true, dirtyCount: 2, editablePresent: false });
    const probe = await assertMayLeaveUnsaved(chrome, { tabId: 7, leave: true, action: "close", isAgentTab: () => true });
    expect(probe.guarded).toBe(true);
  });

  test("scripting failure reads as unprobed: agent tab allowed, other tab refused", async () => {
    const chrome = {
      scripting: {
        executeScript: async () => {
          throw new Error("Cannot access a chrome:// URL");
        },
      },
    };
    await expect(assertMayLeaveUnsaved(chrome, { tabId: 7, isAgentTab: () => true })).resolves.toMatchObject({ probed: false });
    await expect(assertMayLeaveUnsaved(chrome, { tabId: 9, isAgentTab: () => false })).rejects.toThrow(/UNSAVED_WORK/);
  });

  test("probeUnsaved returns unprobed when scripting is unavailable", async () => {
    expect(await probeUnsaved({}, 7)).toEqual(unprobed);
    expect(await probeUnsaved({ scripting: {} }, 7)).toEqual(unprobed);
  });

  test("a handler alone on a clean page does not guard; handler plus editor content does", async () => {
    const makeChrome = (editablePresent: boolean) => ({
      scripting: {
        executeScript: async (details: { func?: unknown }) => {
          const name = typeof details.func === "function" ? (details.func as { name: string }).name : "";
          if (name === "probeBeforeUnloadHandlerInPage") return [{ result: true }];
          return [{ result: { probed: true, dirtyCount: 0, editablePresent } }];
        },
      },
    });
    const cleanWithHandler = await probeUnsaved(makeChrome(false), 7);
    expect(cleanWithHandler.handlerPresent).toBe(true);
    expect(cleanWithHandler.guarded).toBe(false);
    const editorWithHandler = await probeUnsaved(makeChrome(true), 7);
    expect(editorWithHandler.guarded).toBe(true);
    expect(editorWithHandler.reasons).toEqual(["unsaved-editor-content"]);
  });

  test("debugger listener enumeration finds addEventListener handlers the property check cannot see", async () => {
    const chrome = {
      scripting: {
        executeScript: async (details: { func?: unknown }) => {
          const name = typeof details.func === "function" ? (details.func as { name: string }).name : "";
          if (name === "probeBeforeUnloadHandlerInPage") return [{ result: false }];
          return [{ result: { probed: true, dirtyCount: 0, editablePresent: true } }];
        },
      },
    };
    const sent: string[] = [];
    const hub = {
      ensureAttached: async () => ({}),
      sendCommand: async (_tabId: number, method: string) => {
        sent.push(method);
        if (method === "Runtime.evaluate") return { result: { objectId: "win-1" } };
        if (method === "DOMDebugger.getEventListeners") return { listeners: [{ type: "click" }, { type: "beforeunload" }] };
        return {};
      },
    };
    const probe = await probeUnsaved(chrome, 7, hub);
    expect(sent).toContain("DOMDebugger.getEventListeners");
    expect(probe.handlerPresent).toBe(true);
    expect(probe.guarded).toBe(true);
    expect(probe.reasons).toEqual(["unsaved-editor-content"]);
  });

  test("without editor content the probe never enumerates through the debugger (no attach cost)", async () => {
    const chrome = {
      scripting: {
        executeScript: async (details: { func?: unknown }) => {
          const name = typeof details.func === "function" ? (details.func as { name: string }).name : "";
          if (name === "probeBeforeUnloadHandlerInPage") return [{ result: false }];
          return [{ result: { probed: true, dirtyCount: 0, editablePresent: false } }];
        },
      },
    };
    let hubCalls = 0;
    const hub = {
      ensureAttached: async () => {
        hubCalls++;
        return {};
      },
      sendCommand: async () => {
        hubCalls++;
        return {};
      },
    };
    const probe = await probeUnsaved(chrome, 7, hub);
    expect(probe.guarded).toBe(false);
    expect(hubCalls).toBe(0);
  });
});

describe("probeUnsavedInPage", () => {
  const prevWindow = (globalThis as Record<string, unknown>)["window"];
  const prevDocument = (globalThis as Record<string, unknown>)["document"];
  afterEach(() => {
    (globalThis as Record<string, unknown>)["window"] = prevWindow;
    (globalThis as Record<string, unknown>)["document"] = prevDocument;
  });

  const installDom = (els: unknown[], editables: unknown[] = []) => {
    (globalThis as Record<string, unknown>)["window"] = { onbeforeunload: null };
    (globalThis as Record<string, unknown>)["document"] = {
      querySelectorAll: (sel: string) => (String(sel).includes("contenteditable") ? editables : els),
    };
  };

  test("flags dirty text fields and ignores hidden and submit inputs", () => {
    installDom([
      { tagName: "INPUT", type: "text", value: "typed", defaultValue: "" },
      { tagName: "INPUT", type: "hidden", value: "changed", defaultValue: "" },
      { tagName: "INPUT", type: "submit", value: "Go", defaultValue: "" },
      { tagName: "TEXTAREA", type: "textarea", value: "same", defaultValue: "same" },
    ]);
    const r = probeUnsavedInPage();
    expect(r).toEqual({ probed: true, dirtyCount: 1, editablePresent: false, href: "" });
  });

  test("both probes skip captcha tokens a widget filled in, and nothing else", () => {
    const prevLocation = (globalThis as Record<string, unknown>)["location"];
    (globalThis as Record<string, unknown>)["location"] = { href: "https://x.test/" };
    const dirtyCounts = (els: unknown[]) => {
      installDom(els);
      return [probeUnsavedInPage().dirtyCount, parseUnsavedProbe((0, eval)(UNSAVED_PROBE_EXPRESSION)).dirtyCount];
    };
    const filled = (name: string) => ({ tagName: "TEXTAREA", type: "textarea", name, value: "0cAFcWeA", defaultValue: "" });
    try {
      for (const name of ["g-recaptcha-response", "h-captcha-response", "cf-turnstile-response"]) {
        expect(dirtyCounts([filled(name)])).toEqual([0, 0]);
      }
      for (const name of ["", "response", "captcha-feedback", "my-g-recaptcha-response-notes"]) {
        expect(dirtyCounts([filled(name)])).toEqual([1, 1]);
      }
      expect(dirtyCounts([filled("g-recaptcha-response"), filled("comment")])).toEqual([1, 1]);
    } finally {
      (globalThis as Record<string, unknown>)["location"] = prevLocation;
    }
  });

  test("flags dirty checkbox, radio group, and select by defaults", () => {
    installDom([
      { tagName: "INPUT", type: "checkbox", checked: true, defaultChecked: false },
      { tagName: "INPUT", type: "radio", checked: false, defaultChecked: true },
      {
        tagName: "SELECT",
        type: "select-one",
        options: [
          { selected: true, defaultSelected: false },
          { selected: false, defaultSelected: true },
        ],
      },
      { tagName: "INPUT", type: "text", value: "preset", defaultValue: "preset" },
    ]);
    const r = probeUnsavedInPage();
    expect(r.dirtyCount).toBe(3);
    expect(r.editablePresent).toBe(false);
  });

  test("a select with no explicit selected attribute defaults to its first option, not dirty", () => {
    // Regression: every option has defaultSelected=false, so comparing per-option
    // selected vs defaultSelected marked every plain select dirty on every load.
    installDom([
      {
        tagName: "SELECT",
        type: "select-one",
        selectedIndex: 0,
        options: [
          { selected: true, defaultSelected: false },
          { selected: false, defaultSelected: false },
        ],
      },
    ]);
    expect(probeUnsavedInPage().dirtyCount).toBe(0);
    installDom([
      {
        tagName: "SELECT",
        type: "select-one",
        selectedIndex: 1,
        options: [
          { selected: false, defaultSelected: false },
          { selected: true, defaultSelected: false },
        ],
      },
    ]);
    expect(probeUnsavedInPage().dirtyCount).toBe(1);
  });

  test("reports non-empty contenteditable content, and passes a clean page", () => {
    installDom([], [{ textContent: "  draft text " }]);
    expect(probeUnsavedInPage()).toEqual({ probed: true, dirtyCount: 0, editablePresent: true, href: "" });
    installDom([{ tagName: "INPUT", type: "text", value: "a", defaultValue: "a" }], [{ textContent: "   " }]);
    expect(probeUnsavedInPage()).toEqual({ probed: true, dirtyCount: 0, editablePresent: false, href: "" });
  });

  test("handler property probe reads window.onbeforeunload in its own world", () => {
    (globalThis as Record<string, unknown>)["window"] = { onbeforeunload: () => {} };
    expect(probeBeforeUnloadHandlerInPage()).toBe(true);
    (globalThis as Record<string, unknown>)["window"] = { onbeforeunload: null };
    expect(probeBeforeUnloadHandlerInPage()).toBe(false);
  });
});

describe("armLeaveDialogs", () => {
  test("auto-accepts only beforeunload dialogs, through the hub dialog path", async () => {
    const sent: Array<[string, unknown, unknown]> = [];
    let listener: ((info: { type: string }) => void) | undefined;
    let unsubscribed = false;
    const hub = {
      ensureAttached: async () => ({}),
      subscribeDialogOpening: (_tabId: number, fn: (info: { type: string }) => void) => {
        listener = fn;
        return () => {
          unsubscribed = true;
        };
      },
      sendCommand: async (tabId: string, method: string, params: unknown) => {
        sent.push([method, params, tabId]);
        return {};
      },
    };
    const release = await armLeaveDialogs(hub, 7);
    expect(listener).toBeDefined();
    listener!({ type: "beforeunload" });
    listener!({ type: "alert" });
    listener!({ type: "confirm" });
    expect(sent).toEqual([
      ["Page.enable", {}, 7],
      ["Page.handleJavaScriptDialog", { accept: true }, 7],
    ]);
    release();
    expect(unsubscribed).toBe(true);
  });

  test("Page.enable failure at arming refuses and never subscribes", async () => {
    let subscribed = false;
    const hub = {
      ensureAttached: async () => ({}),
      sendCommand: async (_tabId: number, method: string) => {
        if (method === "Page.enable") throw new Error("Page.enable refused (mock)");
        return {};
      },
      subscribeDialogOpening: () => {
        subscribed = true;
        return () => {};
      },
    };
    await expect(armLeaveDialogs(hub, 7)).rejects.toThrow(/REFUSED: could not arm dialog handling/);
    expect(subscribed).toBe(false);
  });

  test("attach failure refuses instead of proceeding blind", async () => {
    const hub = {
      ensureAttached: async () => {
        throw new Error("cannot attach to chrome:// tab");
      },
      subscribeDialogOpening: () => {
        throw new Error("must not be called");
      },
      sendCommand: async () => ({}),
    };
    await expect(armLeaveDialogs(hub, 7)).rejects.toThrow(/REFUSED: could not arm dialog handling/);
  });
});

describe("src/unsaved (CDP side)", () => {
  test("parses probe JSON, computes guarded from parts, and reads href", () => {
    const dirty = JSON.stringify({ probed: true, dirtyCount: 1, editablePresent: false, handlerPresent: true, href: "https://x.test/form#top" });
    expect(parseUnsavedProbe(dirty).guarded).toBe(true);
    expect(parseUnsavedProbe(dirty).reasons).toEqual(["unsaved-form-fields"]);
    expect(probeHref(dirty)).toBe("https://x.test/form#top");

    const handlerOnlyClean = JSON.stringify({ probed: true, dirtyCount: 0, editablePresent: false, handlerPresent: true });
    const hn = parseUnsavedProbe(handlerOnlyClean);
    expect(hn.handlerPresent).toBe(true);
    expect(hn.guarded).toBe(false);

    const editor = JSON.stringify({ probed: true, dirtyCount: 0, editablePresent: true, handlerPresent: true });
    expect(parseUnsavedProbe(editor).reasons).toEqual(["unsaved-editor-content"]);

    expect(parseUnsavedProbe("not json")).toEqual(unprobed);
    expect(parseUnsavedProbe(42)).toEqual(unprobed);
    expect(probeHref(undefined)).toBe("");
  });

  test("withHandlerPresent upgrades handler detection without guarding a clean page", () => {
    const cleanEditor = parseUnsavedProbe(
      JSON.stringify({ probed: true, dirtyCount: 0, editablePresent: true, handlerPresent: false }),
    );
    expect(cleanEditor.guarded).toBe(false);
    const upgraded = withHandlerPresent(cleanEditor);
    expect(upgraded.handlerPresent).toBe(true);
    expect(upgraded.guarded).toBe(true);
  });

  test("refusal honors ownership: leave works only on owned tabs", () => {
    const guarded = parseUnsavedProbe(JSON.stringify({ probed: true, dirtyCount: 1, editablePresent: false, handlerPresent: false }));
    expect(guarded.guarded).toBe(true);
    expect(unsavedRefusal(guarded, "navigate away from", false, true)).toContain("leave:true");
    expect(unsavedRefusal(guarded, "navigate away from", true, true)).toBeNull();
    const refusedLeave = unsavedRefusal(guarded, "navigate away from", true, false);
    expect(refusedLeave).toContain("REFUSED:");
    expect(refusedLeave).toContain("not opened through Browser Control");
    const refusedPlain = unsavedRefusal(guarded, "navigate away from", false, false);
    expect(refusedPlain).toContain("UNSAVED_WORK");
    expect(refusedPlain).not.toContain("--leave");
    expect(unsavedRefusal(unprobed, "navigate away from", false, false)).toBeNull();
    expect(unsavedRefusal(cleanProbe, "reload", false, false)).toBeNull();
  });
});

describe("perf reload dialog acceptance (event-based, never error text)", () => {
  const guardedValue = JSON.stringify({ probed: true, dirtyCount: 1, editablePresent: false, handlerPresent: true, href: "https://x.test/" });

  function perfFake(dialogEvent: { type: string } | null, reloadFailures: number) {
    const accepted: unknown[] = [];
    let reloadAttempts = 0;
    const invoke = async (op: string, input: Record<string, unknown> = {}): Promise<InvokeResult> => {
      if (op === "read_events") return { ok: true, data: { events: [] } } as InvokeResult;
      if (op === "wait_for_event") {
        if (input["method"] === "Page.javascriptDialogOpening") {
          return (dialogEvent
            ? { ok: true, data: { found: true, event: { method: "Page.javascriptDialogOpening", params: dialogEvent } } }
            : { ok: true, data: { found: false, timedOut: true, waitedMs: 1_500 } }) as InvokeResult;
        }
        return { ok: true, data: { found: true, event: { method: "Tracing.tracingComplete", params: {} } } } as InvokeResult;
      }
      if (op === "execute_cdp") {
        const method = String(input["method"] ?? "");
        if (method === "Runtime.evaluate") return { ok: true, data: { result: { value: guardedValue } } } as InvokeResult;
        if (method === "Page.reload") {
          reloadAttempts++;
          if (reloadAttempts <= reloadFailures) {
            return {
              ok: false,
              error: { code: "EXECUTION_FAILED", message: "CDP_TIMEOUT: Page.reload blocked by beforeunload dialog (lookalike text)" },
            } as InvokeResult;
          }
          return { ok: true, data: { result: {} } } as InvokeResult;
        }
        if (method === "Page.handleJavaScriptDialog") {
          accepted.push(input["params"]);
          return { ok: true, data: { result: {} } } as InvokeResult;
        }
        return { ok: true, data: { result: {} } } as InvokeResult;
      }
      return { ok: true, data: {} } as InvokeResult;
    };
    return { invoke, accepted, reloadAttempts: () => reloadAttempts };
  }

  test("error text that merely mentions beforeunload, with no such event, accepts nothing", async () => {
    recordOwnedCdpTarget("PERF-TAB-1");
    const fake = perfFake(null, 99);
    const res = await inspectPerf(fake.invoke, { reload: true, leave: true, durationMs: 250 }, "PERF-TAB-1");
    clearOwnedCdpTargets();
    expect(res.ok).toBe(false);
    expect(fake.accepted).toEqual([]);
    expect(fake.reloadAttempts()).toBe(1);
  });

  test("a dialog event of another type is not accepted either", async () => {
    recordOwnedCdpTarget("PERF-TAB-1");
    const fake = perfFake({ type: "alert" }, 99);
    const res = await inspectPerf(fake.invoke, { reload: true, leave: true, durationMs: 250 }, "PERF-TAB-1");
    clearOwnedCdpTargets();
    expect(res.ok).toBe(false);
    expect(fake.accepted).toEqual([]);
    expect(fake.reloadAttempts()).toBe(1);
  });

  test("an actual beforeunload event is accepted once and the reload retries", async () => {
    recordOwnedCdpTarget("PERF-TAB-1");
    const fake = perfFake({ type: "beforeunload" }, 1);
    const res = await inspectPerf(fake.invoke, { reload: true, leave: true, durationMs: 250 }, "PERF-TAB-1");
    clearOwnedCdpTargets();
    expect(res.ok).toBe(true);
    expect(fake.accepted).toEqual([{ accept: true }]);
    expect(fake.reloadAttempts()).toBe(2);
  });
});
