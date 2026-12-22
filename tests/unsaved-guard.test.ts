import { afterEach, describe, expect, test } from "bun:test";
// @ts-expect-error Plain ES module in extension/lib without .d.ts
import { armLeaveDialogs, assertMayLeaveUnsaved, probeUnsaved, probeUnsavedInPage, unsavedDecision } from "../extension/lib/unsaved-guard.js";
import { parseUnsavedProbe, probeHref, unsavedRefusal } from "../src/unsaved";

const guardedProbe = { probed: true, guarded: true, reasons: ["unsaved-form-fields"], dirtyCount: 2 };
const cleanProbe = { probed: true, guarded: false, reasons: [], dirtyCount: 0 };
const unprobed = { probed: false, guarded: false, reasons: [], dirtyCount: 0 };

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
    const { chrome, calls } = fakeChromeWithProbe(guardedProbe);
    await expect(
      assertMayLeaveUnsaved(chrome, { tabId: 7, action: "navigate", isAgentTab: () => true }),
    ).rejects.toThrow(/UNSAVED_WORK/);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.["world"]).toBe("ISOLATED");
    expect(calls[1]?.["world"]).toBe("MAIN");
    expect((calls[0]?.["target"] as Record<string, unknown>)["tabId"]).toBe(7);
  });

  test("allows the same tab with leave", async () => {
    const { chrome } = fakeChromeWithProbe(guardedProbe);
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

  test("a main-world onbeforeunload handler alone guards the tab even when the isolated form probe is clean", async () => {
    const worlds: string[] = [];
    const chrome = {
      scripting: {
        executeScript: async (details: { func?: unknown; world?: unknown }) => {
          worlds.push(String(details.world));
          const name = typeof details.func === "function" ? (details.func as { name: string }).name : "";
          if (name === "probeBeforeUnloadHandlerInPage") return [{ result: true }];
          return [{ result: cleanProbe }];
        },
      },
    };
    const probe = await probeUnsaved(chrome, 7);
    expect(probe.guarded).toBe(true);
    expect(probe.reasons).toEqual(["beforeunload-handler"]);
    expect(worlds).toEqual(["ISOLATED", "MAIN"]);
  });
});

describe("probeUnsavedInPage", () => {
  const prevWindow = (globalThis as Record<string, unknown>)["window"];
  const prevDocument = (globalThis as Record<string, unknown>)["document"];
  afterEach(() => {
    (globalThis as Record<string, unknown>)["window"] = prevWindow;
    (globalThis as Record<string, unknown>)["document"] = prevDocument;
  });

  const installDom = (els: unknown[], onbeforeunload: unknown) => {
    (globalThis as Record<string, unknown>)["window"] = { onbeforeunload };
    (globalThis as Record<string, unknown>)["document"] = { querySelectorAll: () => els };
  };

  test("flags dirty text fields and ignores hidden and submit inputs", () => {
    installDom(
      [
        { tagName: "INPUT", type: "text", value: "typed", defaultValue: "" },
        { tagName: "INPUT", type: "hidden", value: "changed", defaultValue: "" },
        { tagName: "INPUT", type: "submit", value: "Go", defaultValue: "" },
        { tagName: "TEXTAREA", type: "textarea", value: "same", defaultValue: "same" },
      ],
      null,
    );
    const r = probeUnsavedInPage();
    expect(r).toEqual({ probed: true, guarded: true, reasons: ["unsaved-form-fields"], dirtyCount: 1 });
  });

  test("flags dirty checkbox, radio group, and select by defaults", () => {
    installDom(
      [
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
      ],
      null,
    );
    const r = probeUnsavedInPage();
    expect(r.guarded).toBe(true);
    expect(r.dirtyCount).toBe(3);
  });

  test("flags an onbeforeunload handler even with a clean form, and passes a clean page", () => {
    installDom([], () => {});
    expect(probeUnsavedInPage().reasons).toEqual(["beforeunload-handler"]);
    installDom([{ tagName: "INPUT", type: "text", value: "a", defaultValue: "a" }], null);
    expect(probeUnsavedInPage()).toEqual({ probed: true, guarded: false, reasons: [], dirtyCount: 0 });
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
    expect(sent).toEqual([["Page.handleJavaScriptDialog", { accept: true }, 7]]);
    release();
    expect(unsubscribed).toBe(true);
  });

  test("attach failure degrades to a no-op release", async () => {
    const hub = {
      ensureAttached: async () => {
        throw new Error("cannot attach to chrome:// tab");
      },
      subscribeDialogOpening: () => {
        throw new Error("must not be called");
      },
      sendCommand: async () => ({}),
    };
    const release = await armLeaveDialogs(hub, 7);
    expect(() => release()).not.toThrow();
  });
});

describe("src/unsaved (CDP side)", () => {
  test("parses probe JSON and reads href", () => {
    const payload = JSON.stringify({ probed: true, guarded: true, reasons: ["unsaved-form-fields"], dirtyCount: 1, href: "https://x.test/form#top" });
    expect(parseUnsavedProbe(payload).guarded).toBe(true);
    expect(probeHref(payload)).toBe("https://x.test/form#top");
    expect(parseUnsavedProbe("not json")).toEqual(unprobed);
    expect(parseUnsavedProbe(42)).toEqual(unprobed);
    expect(probeHref(undefined)).toBe("");
  });

  test("refuses a guarded page without leave, allows with leave, allows unprobed", () => {
    expect(unsavedRefusal(guardedProbe, "navigate away from", false)).toContain("UNSAVED_WORK");
    expect(unsavedRefusal(guardedProbe, "navigate away from", false)).toContain("leave:true");
    expect(unsavedRefusal(guardedProbe, "navigate away from", true)).toBeNull();
    expect(unsavedRefusal(unprobed, "navigate away from", false)).toBeNull();
    expect(unsavedRefusal(cleanProbe, "reload", false)).toBeNull();
  });
});
