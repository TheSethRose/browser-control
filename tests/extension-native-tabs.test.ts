import { describe, expect, test } from "bun:test";
import type { InvokeResult } from "@agent-software/core";
// @ts-expect-error Plain ES module in extension/lib without .d.ts
import { ATTACHED_STORAGE_KEY, createDebuggerHub, createSerialQueue, isForeignFrameError } from "../extension/lib/debugger-hub.js";
// @ts-expect-error Plain ES module in extension/lib without .d.ts
import { AGENT_TAB_RECORDS_STORAGE_KEY, closeTabSafely, createTabCleanup, protectAgentTab, selectAgentTabsToClose, sweepIdleAgentTabs, unmuteIfOurs } from "../extension/lib/tab-cleanup.js";
// @ts-expect-error Plain ES module in extension/lib without .d.ts
import { AGENT_GROUPS_STORAGE_KEY, agentGroupTitleRe, createWindowGroups, findTargetWindow, normalizeNavigateUrl, openAgentTab, waitForBlankTabReady } from "../extension/lib/window-groups.js";
// @ts-expect-error Plain ES module in extension/lib without .d.ts
import { DEFAULT_SETTINGS, normalizeSettings, stripGroupCount } from "../extension/lib/settings.js";
// @ts-expect-error Plain ES module in extension/lib without .d.ts
import { closeFault, firstAgentTab, statusNotice } from "../extension/lib/status-notice.js";
// @ts-expect-error Plain ES module in extension/lib without .d.ts
import { armLeaveDialogs } from "../extension/lib/unsaved-guard.js";
import { cleanProfileName, createExtensionBackend, EXTENSION_ORIGIN } from "../src/backends/extension";
import { createPageHelperHandler } from "../src/page-runner";

type FakeTab = {
  id: number;
  windowId: number;
  url: string;
  title?: string;
  active: boolean;
  pinned?: boolean;
  status?: string;
  index?: number;
  groupId: number;
  autoDiscardable?: boolean;
  mutedInfo?: { muted: boolean; reason?: string; extensionId?: string };
};

type FakeWindow = {
  id: number;
  type: string;
  state: string;
  focused: boolean;
};

type FakeGroup = {
  id: number;
  windowId: number;
  title?: string;
  color?: string;
  collapsed?: boolean;
};

function makeFakeChrome({
  extensionId = "gdoaemlogkgnnojmjcgjfaphohadilcf",
  windows = [] as FakeWindow[],
  tabs = [] as FakeTab[],
  groups = [] as FakeGroup[],
  lastFocusedWindowId = undefined as number | undefined,
} = {}) {
  let nextTabId = 100;
  let nextWindowId = 50;
  let nextGroupId = 10;

  const winMap = new Map<number, FakeWindow>(windows.map((w) => [w.id, { ...w }]));
  const tabMap = new Map<number, FakeTab>(tabs.map((t) => [t.id, { ...t }]));
  const groupMap = new Map<number, FakeGroup>(groups.map((g) => [g.id, { ...g }]));

  const onUpdatedListeners = new Set<(...args: any[]) => void>();
  const onRemovedListeners = new Set<(...args: any[]) => void>();
  const onActivatedListeners = new Set<(...args: any[]) => void>();
  const onFocusChangedListeners = new Set<(...args: any[]) => void>();

  const sessionStore = new Map<string, unknown>();
  const localStore = new Map<string, unknown>();
  const calls: Array<{ api: string; args: unknown[] }> = [];

  const record = (api: string, ...args: unknown[]) => {
    calls.push({ api, args });
  };

  const makeStorage = (store: Map<string, unknown>, label: string) => ({
    async get(keys?: string[]) {
      record(`storage.${label}.get`, keys);
      const out: Record<string, unknown> = {};
      if (!keys) {
        for (const [k, v] of store) out[k] = v;
        return out;
      }
      for (const k of keys) {
        if (store.has(k)) out[k] = store.get(k);
      }
      return out;
    },
    async set(obj: Record<string, unknown>) {
      record(`storage.${label}.set`, obj);
      for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v));
    },
    async remove(keys: string[]) {
      record(`storage.${label}.remove`, keys);
      for (const k of keys) store.delete(k);
    },
  });

  const debuggerHandlers = {
    attach: async (target: { tabId: number }, version: string) => {
      record("debugger.attach", target, version);
    },
    detach: async (target: { tabId: number }) => {
      record("debugger.detach", target);
    },
    sendCommand: async (target: { tabId: number; sessionId?: string }, method: string, params?: unknown) => {
      record("debugger.sendCommand", target, method, params);
      return {};
    },
  };

  const chrome = {
    runtime: { id: extensionId },
    storage: {
      session: makeStorage(sessionStore, "session"),
      local: makeStorage(localStore, "local"),
    },
    windows: {
      onFocusChanged: {
        addListener: (fn: (...args: any[]) => void) => onFocusChangedListeners.add(fn),
        removeListener: (fn: (...args: any[]) => void) => onFocusChangedListeners.delete(fn),
      },
      async getLastFocused(_opts?: unknown) {
        record("windows.getLastFocused", _opts);
        const id = lastFocusedWindowId ?? [...winMap.values()].find((w) => w.focused)?.id;
        if (id === undefined || !winMap.has(id)) throw new Error("No window");
        return { ...winMap.get(id)! };
      },
      async getAll(opts?: { populate?: boolean }) {
        record("windows.getAll", opts);
        return [...winMap.values()].map((w) => ({
          ...w,
          ...(opts?.populate ? { tabs: [...tabMap.values()].filter((t) => t.windowId === w.id) } : {}),
        }));
      },
      async get(windowId: number) {
        const w = winMap.get(windowId);
        if (!w) throw new Error(`No window ${windowId}`);
        return { ...w };
      },
      async create(opts: { url?: string; focused?: boolean; type?: string }) {
        record("windows.create", opts);
        const id = nextWindowId++;
        const win: FakeWindow = {
          id,
          type: opts.type || "normal",
          state: "normal",
          focused: Boolean(opts.focused),
        };
        winMap.set(id, win);
        const tabId = nextTabId++;
        const tab: FakeTab = {
          id: tabId,
          windowId: id,
          url: opts.url || "about:blank",
          active: true,
          status: "complete",
          index: 0,
          groupId: -1,
        };
        tabMap.set(tabId, tab);
        return { ...win, tabs: [{ ...tab }] };
      },
      async update(windowId: number, patch: Partial<FakeWindow>) {
        record("windows.update", windowId, patch);
        const w = winMap.get(windowId);
        if (!w) throw new Error(`No window ${windowId}`);
        Object.assign(w, patch);
        return { ...w };
      },
    },
    tabs: {
      onActivated: {
        addListener: (fn: (...args: any[]) => void) => onActivatedListeners.add(fn),
        removeListener: (fn: (...args: any[]) => void) => onActivatedListeners.delete(fn),
      },
      onUpdated: {
        addListener: (fn: (...args: any[]) => void) => onUpdatedListeners.add(fn),
        removeListener: (fn: (...args: any[]) => void) => onUpdatedListeners.delete(fn),
      },
      onRemoved: {
        addListener: (fn: (...args: any[]) => void) => onRemovedListeners.add(fn),
        removeListener: (fn: (...args: any[]) => void) => onRemovedListeners.delete(fn),
      },
      async get(tabId: number) {
        const t = tabMap.get(tabId);
        if (!t) throw new Error(`No tab ${tabId}`);
        return { ...t, mutedInfo: t.mutedInfo ? { ...t.mutedInfo } : undefined };
      },
      async query(q: { windowId?: number; groupId?: number; active?: boolean } = {}) {
        return [...tabMap.values()]
          .filter((t) => (q.windowId === undefined ? true : t.windowId === q.windowId))
          .filter((t) => (q.groupId === undefined ? true : t.groupId === q.groupId))
          .filter((t) => (q.active === undefined ? true : t.active === q.active))
          .map((t) => ({ ...t }));
      },
      async create(opts: { url?: string; windowId?: number; active?: boolean; status?: string }) {
        record("tabs.create", opts);
        const windowId = opts.windowId ?? [...winMap.keys()][0] ?? 1;
        const winTabs = [...tabMap.values()].filter((t) => t.windowId === windowId);
        if (opts.active) {
          for (const t of winTabs) t.active = false;
        }
        const id = nextTabId++;
        const tab: FakeTab = {
          id,
          windowId,
          url: opts.url || "about:blank",
          active: opts.active !== false,
          status: opts.status || "complete",
          index: winTabs.length,
          groupId: -1,
        };
        tabMap.set(id, tab);
        return { ...tab };
      },
      async update(tabId: number, patch: Record<string, unknown>) {
        record("tabs.update", tabId, patch);
        const t = tabMap.get(tabId);
        if (!t) throw new Error(`No tab ${tabId}`);
        if (patch["active"] === true) {
          for (const other of tabMap.values()) {
            if (other.windowId === t.windowId) other.active = false;
          }
          t.active = true;
        }
        if ("url" in patch) t.url = String(patch["url"]);
        if ("autoDiscardable" in patch) t.autoDiscardable = Boolean(patch["autoDiscardable"]);
        if ("muted" in patch) {
          t.mutedInfo = {
            muted: Boolean(patch["muted"]),
            reason: "extension",
            extensionId,
          };
        }
        return { ...t };
      },
      async move(tabId: number, opts: { windowId?: number; index?: number }) {
        record("tabs.move", tabId, opts);
        const t = tabMap.get(tabId);
        if (!t) throw new Error(`No tab ${tabId}`);
        if (opts.windowId !== undefined) t.windowId = opts.windowId;
        if (opts.index !== undefined && opts.index >= 0) t.index = opts.index;
        return { ...t };
      },
      async group(opts: { groupId?: number; createProperties?: { windowId: number }; tabIds: number[] }) {
        record("tabs.group", opts);
        let groupId = opts.groupId;
        if (groupId === undefined) {
          groupId = nextGroupId++;
          const windowId = opts.createProperties?.windowId ?? tabMap.get(opts.tabIds[0]!)?.windowId ?? 1;
          groupMap.set(groupId, { id: groupId, windowId, title: "", color: "grey", collapsed: false });
        }
        for (const tid of opts.tabIds) {
          const t = tabMap.get(tid);
          if (t) t.groupId = groupId;
        }
        return groupId;
      },
      async ungroup(tabIds: number | number[]) {
        record("tabs.ungroup", tabIds);
        const list = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const tid of list) {
          const t = tabMap.get(tid);
          if (t) t.groupId = -1;
        }
      },
      async remove(tabId: number) {
        record("tabs.remove", tabId);
        tabMap.delete(tabId);
      },
    },
    tabGroups: {
      async get(groupId: number) {
        record("tabGroups.get", groupId);
        const g = groupMap.get(groupId);
        if (!g) throw new Error(`No group ${groupId}`);
        return { ...g };
      },
      async query(q: { windowId?: number } = {}) {
        return [...groupMap.values()]
          .filter((g) => (q.windowId === undefined ? true : g.windowId === q.windowId))
          .map((g) => ({ ...g }));
      },
      async update(groupId: number, patch: Partial<FakeGroup>) {
        record("tabGroups.update", groupId, patch);
        const g = groupMap.get(groupId);
        if (!g) throw new Error(`No group ${groupId}`);
        Object.assign(g, patch);
        return { ...g };
      },
      async move(groupId: number, opts: { index: number }) {
        record("tabGroups.move", groupId, opts);
        for (const t of tabMap.values()) {
          if (t.groupId === groupId) t.index = opts.index;
        }
        return groupMap.get(groupId);
      },
    },
    debugger: {
      attach: (...args: [any, any]) => debuggerHandlers.attach(...args),
      detach: (...args: [any]) => debuggerHandlers.detach(...args),
      sendCommand: (...args: [any, any, any]) => debuggerHandlers.sendCommand(...args),
    },
  };

  return {
    chrome,
    calls,
    winMap,
    tabMap,
    groupMap,
    sessionStore,
    localStore,
    debuggerHandlers,
    emitTabUpdated(tabId: number, changeInfo: Record<string, unknown>) {
      const tab = tabMap.get(tabId);
      if (tab && "status" in changeInfo) tab.status = String(changeInfo["status"]);
      for (const fn of [...onUpdatedListeners]) fn(tabId, changeInfo, tab ? { ...tab } : undefined);
    },
    emitTabRemoved(tabId: number) {
      tabMap.delete(tabId);
      for (const fn of [...onRemovedListeners]) fn(tabId);
    },
    emitActivated(tabId: number) {
      const tab = tabMap.get(tabId);
      if (!tab) return;
      for (const t of tabMap.values()) if (t.windowId === tab.windowId) t.active = t.id === tabId;
      for (const fn of [...onActivatedListeners]) fn({ tabId, windowId: tab.windowId });
    },
    emitWindowFocus(windowId: number) {
      for (const w of winMap.values()) w.focused = w.id === windowId;
      for (const fn of [...onFocusChangedListeners]) fn(windowId);
    },
  };
}

describe("window-groups", () => {
  test("placement skips minimized windows and picks a non-minimized normal window", async () => {
    const fake = makeFakeChrome({
      windows: [
        { id: 1, type: "normal", state: "minimized", focused: true },
        { id: 2, type: "popup", state: "normal", focused: false },
        { id: 3, type: "normal", state: "normal", focused: false },
      ],
      lastFocusedWindowId: 1,
    });

    const target = await findTargetWindow(fake.chrome);
    expect(target?.id).toBe(3);

    const tab = await openAgentTab({ url: "https://example.com" }, fake.chrome);
    expect(tab?.windowId).toBe(3);
    expect(tab?.active).toBe(false);
    const createCall = fake.calls.find((c) => c.api === "tabs.create");
    expect(createCall?.args[0]).toEqual({ url: "https://example.com", windowId: 3, active: false });
  });

  test("placement creates an unfocused normal window when all normal windows are minimized", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "minimized", focused: false }],
      lastFocusedWindowId: 1,
    });

    const tab = await openAgentTab({ url: "https://example.com" }, fake.chrome);
    expect(tab?.windowId).not.toBe(1);
    const winCreate = fake.calls.find((c) => c.api === "windows.create");
    expect(winCreate?.args[0]).toEqual({ url: "https://example.com", focused: false, type: "normal" });
  });

  test("about:blank# fragment is stripped before navigate and waits for loading blank tab", async () => {
    expect(normalizeNavigateUrl("about:blank#section")).toBe("about:blank");
    expect(normalizeNavigateUrl("https://example.com/page#hash")).toBe("https://example.com/page#hash");

    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [{ id: 7, windowId: 1, url: "about:blank", active: false, status: "loading", groupId: -1 }],
    });

    const waiting = waitForBlankTabReady(7, fake.chrome, 2_000);
    setTimeout(() => fake.emitTabUpdated(7, { status: "complete" }), 10);
    const ready = await waiting;
    expect(ready?.status).toBe("complete");
  });

  test("shared Agents group places after pinned tabs, auto-collapses, expands on handoff, and releases claimed tabs", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://pinned.test", active: false, pinned: true, index: 0, groupId: -1 },
        { id: 2, windowId: 1, url: "https://user.test", active: true, pinned: false, index: 1, groupId: -1 },
        { id: 3, windowId: 1, url: "https://agent.test", active: false, pinned: false, index: 2, groupId: -1 },
      ],
    });
    const agentTabs = new Set([3]);
    const handoffTabs = new Set<number>();
    const claimed: number[] = [];

    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "shared", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
      isTabInHandoff: (id: number) => handoffTabs.has(id),
      onUserClaimTab: (id: number) => {
        claimed.push(id);
        agentTabs.delete(id);
      },
    });

    const groupId = await wg.addTabToAgentGroup(3);
    expect(typeof groupId).toBe("number");
    const group = fake.groupMap.get(groupId!);
    expect(group?.title).toBe("Agents · 1");
    expect(group?.collapsed).toBe(true);
    const moveCall = fake.calls.find((c) => c.api === "tabGroups.move");
    expect(moveCall?.args).toEqual([groupId, { index: 1 }]);

    // Expand during handoff.
    handoffTabs.add(3);
    await wg.expandGroupForTab(3);
    expect(fake.groupMap.get(groupId!)?.collapsed).toBe(false);
    expect(fake.tabMap.get(3)?.active).toBe(true);

    // Switching back to user tab collapses the group once handoff ends.
    handoffTabs.delete(3);
    fake.tabMap.get(3)!.active = false;
    fake.tabMap.get(2)!.active = true;
    await wg.handleTabActivated({ tabId: 2, windowId: 1 });
    expect(fake.groupMap.get(groupId!)?.collapsed).toBe(true);

    // User drags tab out of the group -> becomes user tab.
    fake.tabMap.get(3)!.groupId = -1;
    await wg.handleTabUpdated(3, { groupId: -1 }, fake.tabMap.get(3)!);
    expect(claimed).toEqual([3]);
    expect(agentTabs.has(3)).toBe(false);
  });

  test("popup adoption restores user active tab, groups popup, marks agent tab, and emits bc.popupAdopted", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://user.test", active: true, index: 0, groupId: -1 },
        { id: 2, windowId: 1, url: "https://agent.test", active: false, index: 1, groupId: 10 },
        { id: 3, windowId: 1, url: "https://popup.test", active: true, index: 2, groupId: -1 },
      ],
      groups: [{ id: 10, windowId: 1, title: "Agents · 1", color: "blue", collapsed: true }],
    });
    fake.sessionStore.set(AGENT_GROUPS_STORAGE_KEY, [10]);
    const agentTabs = new Set([2]);
    const adoptedEvents: unknown[] = [];

    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "shared", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
      onAdoptPopup: async ({ tabId }: { tabId: number }) => {
        agentTabs.add(tabId);
        await protectAgentTab(tabId, { mute: false }, fake.chrome);
      },
      onPopupAdoptedEvent: (ev: unknown) => adoptedEvents.push(ev),
    });

    // Seed user tab 1 as active before popup 3 activated.
    await wg.handleTabActivated({ tabId: 1, windowId: 1 });
    await wg.handleTabActivated({ tabId: 3, windowId: 1 });

    const handled = await wg.handleCreatedNavigationTarget({
      sourceTabId: 2,
      tabId: 3,
      url: "https://popup.test",
    });

    expect(handled).toBe(true);
    expect(fake.tabMap.get(1)?.active).toBe(true);
    expect(fake.tabMap.get(3)?.autoDiscardable).toBe(false);
    expect(fake.tabMap.get(3)?.groupId).toBe(10);
    expect(fake.groupMap.get(10)?.title).toBe("Agents · 2");
    expect(agentTabs.has(3)).toBe(true);
    expect(adoptedEvents).toEqual([{ openerTabId: 2, tabId: 3, url: "https://popup.test" }]);
  });

  test("popup adoption does not pull the user back when they move to another tab during adoption", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://user.test", active: true, index: 0, groupId: -1 },
        { id: 2, windowId: 1, url: "https://agent.test", active: false, index: 1, groupId: -1 },
        { id: 3, windowId: 1, url: "https://popup.test", active: true, index: 2, groupId: -1 },
        { id: 4, windowId: 1, url: "https://user-other.test", active: false, index: 3, groupId: -1 },
      ],
    });
    const agentTabs = new Set([2]);
    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "none", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
      // Seth switches to tab 4 while adoption is between its two restore steps.
      onAdoptPopup: async () => {
        fake.emitActivated(4);
      },
      onPopupAdoptedEvent: () => {},
    });
    await wg.handleTabActivated({ tabId: 1, windowId: 1 });
    await wg.handleTabActivated({ tabId: 3, windowId: 1 });

    const handled = await wg.handleCreatedNavigationTarget({
      sourceTabId: 2,
      tabId: 3,
      url: "https://popup.test",
    });

    expect(handled).toBe(true);
    // First restore ran before the move; the second restore must not fire.
    const restoresToUserTab = fake.calls.filter(
      (c) => c.api === "tabs.update" && c.args[0] === 1 && (c.args[1] as Record<string, unknown>)?.["active"] === true,
    );
    expect(restoresToUserTab).toHaveLength(1);
    expect(fake.tabMap.get(4)?.active).toBe(true);
    expect(fake.tabMap.get(1)?.active).toBe(false);
  });

  test("popup adoption does not restore at all when the user moved before the first restore check", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://user.test", active: true, index: 0, groupId: -1 },
        { id: 2, windowId: 1, url: "https://agent.test", active: false, index: 1, groupId: -1 },
        { id: 3, windowId: 1, url: "https://popup.test", active: true, index: 2, groupId: -1 },
        { id: 4, windowId: 1, url: "https://user-other.test", active: false, index: 3, groupId: -1 },
      ],
    });
    const agentTabs = new Set([2]);
    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "none", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
      onAdoptPopup: async () => {},
      onPopupAdoptedEvent: () => {},
    });
    await wg.handleTabActivated({ tabId: 1, windowId: 1 });
    await wg.handleTabActivated({ tabId: 3, windowId: 1 });

    // Seth moves to tab 4 during the adoption awaits, before the restore check reads
    // the live active tab.
    const origQuery = fake.chrome.tabs.query;
    fake.chrome.tabs.query = async (q: { active?: boolean; windowId?: number; groupId?: number }) => {
      if (q?.active === true) fake.emitActivated(4);
      return origQuery(q);
    };

    const handled = await wg.handleCreatedNavigationTarget({
      sourceTabId: 2,
      tabId: 3,
      url: "https://popup.test",
    });

    expect(handled).toBe(true);
    const restoresToUserTab = fake.calls.filter(
      (c) => c.api === "tabs.update" && c.args[0] === 1 && (c.args[1] as Record<string, unknown>)?.["active"] === true,
    );
    expect(restoresToUserTab).toHaveLength(0);
    expect(fake.tabMap.get(4)?.active).toBe(true);
  });

  test("popup adoption does not restore when the user moves while the live active-tab query is in flight", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://user.test", active: true, index: 0, groupId: -1 },
        { id: 2, windowId: 1, url: "https://agent.test", active: false, index: 1, groupId: -1 },
        { id: 3, windowId: 1, url: "https://popup.test", active: true, index: 2, groupId: -1 },
        { id: 4, windowId: 1, url: "https://user-other.test", active: false, index: 3, groupId: -1 },
      ],
    });
    const agentTabs = new Set([2]);
    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "none", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
      onAdoptPopup: async () => {},
      onPopupAdoptedEvent: () => {},
    });
    await wg.handleTabActivated({ tabId: 1, windowId: 1 });
    await wg.handleTabActivated({ tabId: 3, windowId: 1 });

    // The query answers with stale facts (tab 1 still active) but the user moves to
    // tab 4 while it is in flight: the activation lands before the query returns.
    const origQuery = fake.chrome.tabs.query;
    fake.chrome.tabs.query = async (q: { active?: boolean; windowId?: number; groupId?: number }) => {
      const stale = await origQuery(q);
      if (q?.active === true) fake.emitActivated(4);
      return stale;
    };

    const handled = await wg.handleCreatedNavigationTarget({
      sourceTabId: 2,
      tabId: 3,
      url: "https://popup.test",
    });

    expect(handled).toBe(true);
    const restoresToUserTab = fake.calls.filter(
      (c) => c.api === "tabs.update" && c.args[0] === 1 && (c.args[1] as Record<string, unknown>)?.["active"] === true,
    );
    expect(restoresToUserTab).toHaveLength(0);
    expect(fake.tabMap.get(4)?.active).toBe(true);
  });

  test("user group titled Agents is never touched and extension group ids persist across SW restart", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://user.test", active: true, index: 0, groupId: 99 },
        { id: 2, windowId: 1, url: "https://agent1.test", active: false, index: 1, groupId: -1 },
        { id: 3, windowId: 1, url: "https://agent2.test", active: false, index: 2, groupId: -1 },
      ],
      groups: [{ id: 99, windowId: 1, title: "Agents", color: "pink", collapsed: false }],
    });
    const agentTabs = new Set([2, 3]);

    const wg1 = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "shared", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
    });

    const extGroupId = await wg1.addTabToAgentGroup(2);
    expect(typeof extGroupId).toBe("number");
    expect(extGroupId).not.toBe(99);
    expect(fake.sessionStore.get(AGENT_GROUPS_STORAGE_KEY)).toEqual([extGroupId]);

    await wg1.refreshAllAgentGroups();
    await wg1.collapseAgentGroupInWindow(1, 1);
    await wg1.syncGroup(99, { allowCollapse: true });

    // User's own "Agents" group must remain completely untouched.
    expect(fake.groupMap.get(99)).toEqual({ id: 99, windowId: 1, title: "Agents", color: "pink", collapsed: false });
    expect(fake.calls.some((c) => c.api === "tabGroups.update" && c.args[0] === 99)).toBe(false);
    expect(fake.calls.some((c) => c.api === "tabGroups.move" && c.args[0] === 99)).toBe(false);

    // After a service-worker restart, a new manager restores the persisted id and reuses it.
    const wg2 = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "shared", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
    });
    const reusedGroupId = await wg2.addTabToAgentGroup(3);
    expect(reusedGroupId).toBe(extGroupId);
    expect(fake.groupMap.get(extGroupId!)?.title).toBe("Agents · 2");
    expect(fake.groupMap.get(99)?.title).toBe("Agents");
  });

  test("after a worker restart, dragging a restored agent tab out of the group still claims it", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://user.test", active: true, index: 0, groupId: -1 },
        { id: 2, windowId: 1, url: "https://agent.test", active: false, index: 1, groupId: -1 },
      ],
    });
    const agentTabs = new Set([2]);
    const wg1 = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "shared", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
    });
    await wg1.addTabToAgentGroup(2);

    const claimed: number[] = [];
    const wg2 = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "shared", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
      onUserClaimTab: (id: number) => {
        claimed.push(id);
      },
    });
    await wg2.handleTabUpdated(2, { groupId: -1 }, fake.tabMap.get(2)!);
    expect(claimed).toEqual([2]);
  });

  test("a drag that wakes the worker waits for restored ownership before deciding", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [{ id: 2, windowId: 1, url: "https://agent.test", active: false, index: 0, groupId: 7 }],
    });
    const agentTabs = new Set<number>();
    let finishRestore!: () => void;
    const restored = new Promise<void>((r) => {
      finishRestore = () => {
        agentTabs.add(2);
        r();
      };
    });
    const claimed: number[] = [];
    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "shared", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
      stateReady: () => restored,
      onUserClaimTab: (id: number) => {
        claimed.push(id);
      },
    });
    const pending = wg.handleTabUpdated(2, { groupId: -1 }, fake.tabMap.get(2)!);
    setTimeout(finishRestore, 10);
    await pending;
    expect(claimed).toEqual([2]);
  });

  test("after losing session storage, an existing Agents · N group is reused instead of duplicated", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://user.test", active: true, index: 0, groupId: -1 },
        { id: 2, windowId: 1, url: "https://agent1.test", active: false, index: 1, groupId: 99 },
        { id: 3, windowId: 1, url: "https://agent2.test", active: false, index: 2, groupId: -1 },
      ],
      groups: [{ id: 99, windowId: 1, title: "Agents · 1", color: "blue", collapsed: false }],
    });
    const agentTabs = new Set([2, 3]);
    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "shared", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
    });

    const groupId = await wg.addTabToAgentGroup(3);

    expect(groupId).toBe(99);
    expect(fake.groupMap.size).toBe(1);
    expect(fake.groupMap.get(99)?.title).toBe("Agents · 2");
    expect(fake.sessionStore.get(AGENT_GROUPS_STORAGE_KEY)).toEqual([99]);
  });

  test("two concurrent addTabToAgentGroup calls in one window make a single group", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://user.test", active: true, index: 0, groupId: -1 },
        { id: 2, windowId: 1, url: "https://agent1.test", active: false, index: 1, groupId: -1 },
        { id: 3, windowId: 1, url: "https://agent2.test", active: false, index: 2, groupId: -1 },
      ],
    });
    const agentTabs = new Set([2, 3]);
    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "shared", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
    });

    const [first, second] = await Promise.all([wg.addTabToAgentGroup(2), wg.addTabToAgentGroup(3)]);

    expect(first).toBe(second);
    expect(fake.groupMap.size).toBe(1);
    expect(fake.groupMap.get(first!)?.title).toBe("Agents · 2");
    expect(fake.tabMap.get(2)?.groupId).toBe(first!);
    expect(fake.tabMap.get(3)?.groupId).toBe(first!);
  });

  test("a group the user renamed away from Agents · N is never adopted", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://user.test", active: true, index: 0, groupId: -1 },
        { id: 2, windowId: 1, url: "https://agent1.test", active: false, index: 1, groupId: -1 },
        { id: 3, windowId: 1, url: "https://notes.test", active: false, index: 2, groupId: 99 },
      ],
      groups: [{ id: 99, windowId: 1, title: "Notes · 1", color: "pink", collapsed: false }],
    });
    const agentTabs = new Set([2]);
    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "shared", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
    });

    const groupId = await wg.addTabToAgentGroup(2);

    expect(groupId).not.toBe(99);
    expect(fake.groupMap.get(99)?.title).toBe("Notes · 1");
    expect(fake.tabMap.get(3)?.groupId).toBe(99);
    expect(fake.calls.some((c) => c.api === "tabGroups.update" && c.args[0] === 99)).toBe(false);
  });

  test("skips popup adoption while opener tab is in handoff", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://user.test", active: false, index: 0, groupId: -1 },
        { id: 2, windowId: 1, url: "https://agent.test", active: false, index: 1, groupId: 10 },
        { id: 3, windowId: 1, url: "https://sso.example/login", active: true, index: 2, groupId: -1 },
      ],
      groups: [{ id: 10, windowId: 1, title: "Agents · 1", color: "blue", collapsed: false }],
    });
    fake.sessionStore.set(AGENT_GROUPS_STORAGE_KEY, [10]);
    const agentTabs = new Set([2]);
    const handoffTabs = new Set([2]);
    const adoptedEvents: unknown[] = [];

    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "shared", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
      isTabInHandoff: (id: number) => handoffTabs.has(id),
      onAdoptPopup: async ({ tabId }: { tabId: number }) => {
        agentTabs.add(tabId);
        await protectAgentTab(tabId, { mute: true }, fake.chrome);
      },
      onPopupAdoptedEvent: (ev: unknown) => adoptedEvents.push(ev),
    });

    await wg.handleTabActivated({ tabId: 1, windowId: 1 });
    await wg.handleTabActivated({ tabId: 3, windowId: 1 });
    fake.calls.length = 0;

    const handled = await wg.handleCreatedNavigationTarget({
      sourceTabId: 2,
      tabId: 3,
      url: "https://sso.example/login",
    });

    expect(handled).toBe(false);
    expect(agentTabs.has(3)).toBe(false);
    expect(fake.tabMap.get(3)?.active).toBe(true);
    expect(fake.tabMap.get(3)?.groupId).toBe(-1);
    expect(fake.tabMap.get(3)?.mutedInfo?.muted).toBeUndefined();
    expect(adoptedEvents).toEqual([]);
    expect(fake.calls).toEqual([]);
  });
});

describe("tab-cleanup", () => {
  test("a tab claimed during the window lookup is neither ungrouped nor removed", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 11, windowId: 1, url: "https://agent.test", active: false, groupId: 10 },
        { id: 12, windowId: 1, url: "https://user.test", active: true, groupId: -1 },
      ],
      groups: [{ id: 10, windowId: 1, title: "Agents · 1", color: "blue", collapsed: false }],
    });
    let checks = 0;
    const res = await closeTabSafely(11, { onlyIf: () => ++checks === 1 }, fake.chrome);
    expect(res.closed).toBe(false);
    const apis = fake.calls.map((c) => c.api);
    expect(apis).not.toContain("tabs.ungroup");
    expect(apis).not.toContain("tabs.remove");
  });

  test("leaveLastWindowOpen creates a replacement tab and ungroups before removing", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [{ id: 11, windowId: 1, url: "https://only.test", active: true, groupId: 10 }],
      groups: [{ id: 10, windowId: 1, title: "Agents · 1", color: "blue", collapsed: false }],
    });

    const res = await closeTabSafely(11, {}, fake.chrome);
    expect(res).toEqual({ closed: true, replacement: "tab" });

    const apiOrder = fake.calls.map((c) => c.api);
    const createIdx = apiOrder.indexOf("tabs.create");
    const ungroupIdx = apiOrder.indexOf("tabs.ungroup");
    const removeIdx = apiOrder.indexOf("tabs.remove");
    expect(createIdx).toBeGreaterThanOrEqual(0);
    expect(ungroupIdx).toBeGreaterThan(createIdx);
    expect(removeIdx).toBeGreaterThan(ungroupIdx);
    expect(fake.tabMap.size).toBe(1);
  });

  test("unmuteIfOurs only unmutes tabs muted by this extension", async () => {
    const extId = "gdoaemlogkgnnojmjcgjfaphohadilcf";
    const fake = makeFakeChrome({
      extensionId: extId,
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        {
          id: 1,
          windowId: 1,
          url: "https://a.test",
          active: false,
          groupId: -1,
          mutedInfo: { muted: true, reason: "extension", extensionId: extId },
        },
        {
          id: 2,
          windowId: 1,
          url: "https://b.test",
          active: false,
          groupId: -1,
          mutedInfo: { muted: true, reason: "user" },
        },
        {
          id: 3,
          windowId: 1,
          url: "https://c.test",
          active: false,
          groupId: -1,
          mutedInfo: { muted: true, reason: "extension", extensionId: "other-ext-id" },
        },
      ],
    });

    expect(await unmuteIfOurs(1, fake.chrome)).toBe(true);
    expect(fake.tabMap.get(1)?.mutedInfo?.muted).toBe(false);

    expect(await unmuteIfOurs(2, fake.chrome)).toBe(false);
    expect(fake.tabMap.get(2)?.mutedInfo?.muted).toBe(true);

    expect(await unmuteIfOurs(3, fake.chrome)).toBe(false);
    expect(fake.tabMap.get(3)?.mutedInfo?.muted).toBe(true);
  });

  test("idle cleanup closes idle agent tabs, never closes user tabs, respects keepOpen/handoff/Never", async () => {
    const now = 10_000_000;
    const agentTabs = new Set([2, 3, 4, 5]);
    const keepOpenTabs = new Set([4]);
    const lastUsedAt = new Map<number, number>([
      [1, 0], // user tab (not in agentTabs) — must NEVER close
      [2, now - 31 * 60_000], // stale agent tab -> closes
      [3, now - 5 * 60_000], // fresh agent tab -> stays
      [4, now - 60 * 60_000], // keepOpen -> stays
      [5, now - 60 * 60_000], // in handoff -> stays
    ]);
    const closed: number[] = [];

    // "Never" (0) closes nothing.
    const none = await sweepIdleAgentTabs({
      agentTabs,
      keepOpenTabs,
      lastUsedAt,
      idleCleanupMinutes: 0,
      isTabInHandoff: (id: number) => id === 5,
      closeTab: async (id: number) => {
        closed.push(id);
      },
      now,
    });
    expect(none).toEqual([]);

    // 30-minute threshold closes only tab 2.
    const swept = await sweepIdleAgentTabs({
      agentTabs,
      keepOpenTabs,
      lastUsedAt,
      idleCleanupMinutes: 30,
      isTabInHandoff: (id: number) => id === 5,
      closeTab: async (id: number) => {
        closed.push(id);
      },
      now,
    });
    expect(swept).toEqual([2]);
    expect(closed).toEqual([2]);
  });

  test("onReplaced purges removed tab state identically to onRemoved", () => {
    const fake = makeFakeChrome();
    const agentTabs = new Set([20, 21]);
    const lentTabs = new Set([20]);
    const purged: number[] = [];

    const cleanup = createTabCleanup({
      chrome: fake.chrome,
      agentTabs,
      lentTabs,
      onPurgeTab: (id: number) => purged.push(id),
    });

    cleanup.touchTab(20, 100);
    cleanup.markKeepOpen(20, true);
    cleanup.handleTabReplaced(99, 20);

    expect(agentTabs.has(20)).toBe(false);
    expect(lentTabs.has(20)).toBe(false);
    expect(cleanup.lastUsedAt.has(20)).toBe(false);
    expect(cleanup.keepOpenTabs.has(20)).toBe(false);
    expect(purged).toEqual([20]);

    cleanup.handleTabRemoved(21);
    expect(agentTabs.has(21)).toBe(false);
    expect(purged).toEqual([20, 21]);
  });

  test("concurrent closeTabSafely calls serialize so closing the last two tabs keeps the last window open", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 11, windowId: 1, url: "https://first.test", active: false, groupId: -1 },
        { id: 12, windowId: 1, url: "https://second.test", active: true, groupId: -1 },
      ],
    });
    const origGetAll = fake.chrome.windows.getAll;
    fake.chrome.windows.getAll = async (opts?: { populate?: boolean }) => {
      await new Promise((r) => setTimeout(r, 15));
      return origGetAll(opts);
    };

    const [r1, r2] = await Promise.all([
      closeTabSafely(11, {}, fake.chrome),
      closeTabSafely(12, {}, fake.chrome),
    ]);

    expect(r1).toEqual({ closed: true, replacement: null });
    expect(r2).toEqual({ closed: true, replacement: "tab" });
    expect(fake.tabMap.size).toBe(1);
    const remaining = [...fake.tabMap.values()][0]!;
    expect(remaining.url).toBe("about:blank");
    expect(remaining.windowId).toBe(1);
  });

  test("an idle close queued before the user claims the tab leaves it open", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 20, windowId: 1, url: "https://user.test", active: true, groupId: -1 },
        { id: 21, windowId: 1, url: "https://busy.test", active: false, groupId: -1 },
        { id: 22, windowId: 1, url: "https://agent.test", active: false, groupId: -1 },
      ],
    });
    const origGetAll = fake.chrome.windows.getAll;
    fake.chrome.windows.getAll = async (opts?: { populate?: boolean }) => {
      await new Promise((r) => setTimeout(r, 15));
      return origGetAll(opts);
    };
    const agentTabs = new Set([22]);
    // Occupy the close queue, then queue the idle close, then the user claims the tab.
    const blocker = closeTabSafely(21, {}, fake.chrome);
    const swept = sweepIdleAgentTabs({
      agentTabs,
      lastUsedAt: new Map([[22, 0]]),
      idleCleanupMinutes: 1,
      now: 10 * 60_000,
      closeTab: (tabId: number, opts: { onlyIf?: () => boolean }) => closeTabSafely(tabId, opts, fake.chrome),
    });
    agentTabs.delete(22);
    await Promise.all([blocker, swept]);
    expect(await swept).toEqual([]);
    expect(fake.tabMap.has(22)).toBe(true);
  });

  test("persists and restores lastUsedAt and keepOpen across SW restart and treats unrestored tabs as fresh", async () => {
    const now = 20_000_000;
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 10, windowId: 1, url: "https://fresh.test", active: false, groupId: -1 },
        { id: 11, windowId: 1, url: "https://keep.test", active: false, groupId: -1 },
        { id: 12, windowId: 1, url: "https://stale.test", active: false, groupId: -1 },
      ],
    });

    const agentTabs1 = new Set([10, 11, 12]);
    const lentTabs1 = new Set<number>();
    const cleanup1 = createTabCleanup({
      chrome: fake.chrome,
      agentTabs: agentTabs1,
      lentTabs: lentTabs1,
      getSettings: () => ({ idleCleanupMinutes: 30, muteAgentTabs: false }),
    });
    cleanup1.touchTab(10, now - 5 * 60_000);
    cleanup1.touchTab(11, now - 60 * 60_000);
    cleanup1.markKeepOpen(11, true);
    cleanup1.touchTab(12, now - 35 * 60_000);
    await cleanup1.persistState();

    // Simulate service worker restart: fresh empty sets restore from chrome.storage.session.
    const agentTabs2 = new Set<number>();
    const lentTabs2 = new Set<number>();
    const closed: number[] = [];
    const cleanup2 = createTabCleanup({
      chrome: fake.chrome,
      agentTabs: agentTabs2,
      lentTabs: lentTabs2,
      getSettings: () => ({ idleCleanupMinutes: 30, muteAgentTabs: false }),
      onCloseTab: async (tabId: number) => {
        closed.push(tabId);
        cleanup2.purge(tabId);
      },
    });

    const swept = await cleanup2.runIdleSweep(now);
    expect(swept).toEqual([12]);
    expect(closed).toEqual([12]);
    expect(agentTabs2.has(10)).toBe(true);
    expect(agentTabs2.has(11)).toBe(true);
    expect(cleanup2.keepOpenTabs.has(11)).toBe(true);

    // Even if a sweep runs directly on restored agentTabs before timestamps exist, treat them as fresh (now).
    const unrestoredLastUsed = new Map<number, number>();
    const directClosed: number[] = [];
    const directSwept = await sweepIdleAgentTabs({
      agentTabs: new Set([44]),
      keepOpenTabs: new Set(),
      lastUsedAt: unrestoredLastUsed,
      idleCleanupMinutes: 30,
      closeTab: async (id: number) => {
        directClosed.push(id);
      },
      now,
    });
    expect(directSwept).toEqual([]);
    expect(directClosed).toEqual([]);
    expect(unrestoredLastUsed.get(44)).toBe(now);
  });

  test("durable fingerprint record survives a session wipe (extension reload) when the live tab matches", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      groups: [{ id: 77, windowId: 1, title: "Agents \u00b7 1", color: "blue" }],
      tabs: [
        { id: 10, windowId: 1, url: "https://agent.test/page", title: "Agent Page", active: false, groupId: 77 },
        { id: 11, windowId: 1, url: "https://agent.test/page", title: "Agent Page", active: false, groupId: -1 },
      ],
    });
    const agentTabs1 = new Set([10]);
    const cleanup1 = createTabCleanup({ chrome: fake.chrome, agentTabs: agentTabs1, lentTabs: new Set() });
    await cleanup1.stateReady;
    await cleanup1.syncAgentTabFingerprint(10);
    await cleanup1.persistState(); // flushes the queued local write behind the session write
    expect(fake.localStore.get(AGENT_TAB_RECORDS_STORAGE_KEY)).toEqual([
      { tabId: 10, url: "https://agent.test/page", title: "Agent Page", windowId: 1, groupId: 77, keepOpen: false },
    ]);

    // Extension reload: storage.session is wiped, storage.local and the live tabs survive.
    fake.sessionStore.clear();
    const agentTabs2 = new Set<number>();
    const cleanup2 = createTabCleanup({ chrome: fake.chrome, agentTabs: agentTabs2, lentTabs: new Set() });
    await cleanup2.stateReady;
    expect(agentTabs2.has(10)).toBe(true);
    // A user tab that merely shares the page is never adopted: it has no record.
    expect(agentTabs2.has(11)).toBe(false);
  });

  test("fingerprint refresh follows navigation, so reload validates against the current page", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      groups: [{ id: 77, windowId: 1, title: "Agents \u00b7 1", color: "blue" }],
      tabs: [{ id: 10, windowId: 1, url: "https://agent.test/start", title: "Start", active: false, groupId: 77 }],
    });
    const agentTabs1 = new Set([10]);
    const cleanup1 = createTabCleanup({ chrome: fake.chrome, agentTabs: agentTabs1, lentTabs: new Set() });
    await cleanup1.stateReady;
    await cleanup1.syncAgentTabFingerprint(10);
    const live = fake.tabMap.get(10)!;
    live.url = "https://agent.test/next";
    live.title = "Next Page";
    expect(await cleanup1.syncAgentTabFingerprint(10, { ...live })).toBe(true);
    await cleanup1.persistState();
    expect(fake.localStore.get(AGENT_TAB_RECORDS_STORAGE_KEY)).toEqual([
      { tabId: 10, url: "https://agent.test/next", title: "Next Page", windowId: 1, groupId: 77, keepOpen: false },
    ]);

    fake.sessionStore.clear();
    const agentTabs2 = new Set<number>();
    const cleanup2 = createTabCleanup({ chrome: fake.chrome, agentTabs: agentTabs2, lentTabs: new Set() });
    await cleanup2.stateReady;
    expect(agentTabs2.has(10)).toBe(true);
  });

  test("durable record is dropped when the live tab no longer matches (recycled id, moved, pinned, or gone)", async () => {
    const record = { tabId: 10, url: "https://agent.test/", title: "Agent", windowId: 1, groupId: 77, keepOpen: false };
    const variants: Array<[string, Record<string, unknown> | null]> = [
      ["different url (user tab reusing the id)", { url: "https://user.test/" }],
      ["different title", { title: "User Page" }],
      ["different window", { windowId: 2 }],
      ["ungrouped user tab", { groupId: -1 }],
      ["pinned by the user", { pinned: true }],
      ["tab gone", null],
    ];
    for (const [name, patch] of variants) {
      const fake = makeFakeChrome({
        windows: [
          { id: 1, type: "normal", state: "normal", focused: true },
          { id: 2, type: "normal", state: "normal", focused: false },
        ],
        tabs:
          patch === null
            ? []
            : [{ id: 10, windowId: 1, url: "https://agent.test/", title: "Agent", active: false, groupId: 77, ...(patch as object) }],
      });
      fake.localStore.set(AGENT_TAB_RECORDS_STORAGE_KEY, structuredClone([record]));
      const agentTabs = new Set<number>();
      const cleanup = createTabCleanup({ chrome: fake.chrome, agentTabs, lentTabs: new Set() });
      await cleanup.stateReady;
      expect([name, agentTabs.has(10)]).toEqual([name, false]);
      expect(fake.localStore.get(AGENT_TAB_RECORDS_STORAGE_KEY)).toEqual([]);
    }
  });

  test("purge and user-claim release drop the durable record", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 10, windowId: 1, url: "https://agent.test/a", title: "A", active: false, groupId: 77 },
        { id: 11, windowId: 1, url: "https://agent.test/b", title: "B", active: false, groupId: 77 },
      ],
    });
    const agentTabs = new Set([10, 11]);
    const cleanup = createTabCleanup({ chrome: fake.chrome, agentTabs, lentTabs: new Set() });
    await cleanup.stateReady;
    await cleanup.syncAgentTabFingerprint(10);
    await cleanup.syncAgentTabFingerprint(11);
    await cleanup.persistState();
    expect((fake.localStore.get(AGENT_TAB_RECORDS_STORAGE_KEY) as unknown[]).length).toBe(2);

    cleanup.purge(10);
    await cleanup.release(11);
    await cleanup.persistState();
    expect(fake.localStore.get(AGENT_TAB_RECORDS_STORAGE_KEY)).toEqual([]);
    expect(cleanup.agentTabRecords.size).toBe(0);
  });

  test("finding 1: record-only restore fails closed when its window or group is gone in this run", async () => {
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      // [name, record overrides, live tab overrides]
      ["window gone", { windowId: 99, groupId: -1 }, { windowId: 99, groupId: -1 }],
      ["group gone", { windowId: 1, groupId: 77 }, { windowId: 1, groupId: 77 }],
    ];
    for (const [name, recPatch, tabPatch] of cases) {
      const fake = makeFakeChrome({
        windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
        tabs: [{ id: 10, windowId: 1, url: "https://agent.test/", title: "Agent", active: false, groupId: -1, ...tabPatch }],
      });
      fake.localStore.set(AGENT_TAB_RECORDS_STORAGE_KEY, [
        { tabId: 10, url: "https://agent.test/", title: "Agent", windowId: 1, groupId: -1, keepOpen: false, ...recPatch },
      ]);
      const agentTabs = new Set<number>();
      const cleanup = createTabCleanup({ chrome: fake.chrome, agentTabs, lentTabs: new Set() });
      await cleanup.stateReady;
      expect([name, agentTabs.has(10)]).toEqual([name, false]);
      expect(fake.localStore.get(AGENT_TAB_RECORDS_STORAGE_KEY)).toEqual([]);
    }
  });

  test("finding 2: same-run session state wins over a stale durable record", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      groups: [{ id: 77, windowId: 1, title: "Agents \u00b7 1", color: "blue" }],
      tabs: [
        { id: 10, windowId: 1, url: "https://agent.test/a", title: "A", active: false, groupId: 77 },
        { id: 11, windowId: 1, url: "https://agent.test/b", title: "B", active: false, groupId: 77 },
      ],
    });
    fake.sessionStore.set("agentTabs", [10]);
    fake.localStore.set(AGENT_TAB_RECORDS_STORAGE_KEY, [
      { tabId: 11, url: "https://agent.test/b", title: "B", windowId: 1, groupId: 77, keepOpen: false },
    ]);
    const agentTabs = new Set<number>();
    const cleanup = createTabCleanup({ chrome: fake.chrome, agentTabs, lentTabs: new Set() });
    await cleanup.stateReady;
    expect(agentTabs.has(10)).toBe(true);
    // Record-only tab 11 must not be resurrected over live session state.
    expect(agentTabs.has(11)).toBe(false);
    expect(fake.localStore.get(AGENT_TAB_RECORDS_STORAGE_KEY)).toEqual([]);
  });

  test("finding 2: session ownership survives a gone live tab so startup replacement can transfer it", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [{ id: 12, windowId: 1, url: "https://agent.test/a", title: "A", active: false, groupId: -1 }],
    });
    fake.sessionStore.set("agentTabs", [10]);
    fake.localStore.set(AGENT_TAB_RECORDS_STORAGE_KEY, [
      { tabId: 10, url: "https://agent.test/a", title: "A", windowId: 1, groupId: -1, keepOpen: false },
    ]);
    const agentTabs = new Set<number>();
    const cleanup = createTabCleanup({ chrome: fake.chrome, agentTabs, lentTabs: new Set() });
    await cleanup.stateReady;
    // Tab 10 is gone (replaced by 12): session still lists it, so the onReplaced transfer can fire.
    expect(agentTabs.has(10)).toBe(true);
    expect(agentTabs.has(12)).toBe(false);
    expect(fake.localStore.get(AGENT_TAB_RECORDS_STORAGE_KEY)).toEqual([]);
  });

  test("finding 3: purge before restore completes is never undone by the restore lookup", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [{ id: 10, windowId: 1, url: "https://agent.test/", title: "Agent", active: false, groupId: -1 }],
    });
    fake.localStore.set(AGENT_TAB_RECORDS_STORAGE_KEY, [
      { tabId: 10, url: "https://agent.test/", title: "Agent", windowId: 1, groupId: -1, keepOpen: false },
    ]);
    const agentTabs = new Set<number>();
    const cleanup = createTabCleanup({ chrome: fake.chrome, agentTabs, lentTabs: new Set() });
    cleanup.purge(10); // lands while restoreState is still awaiting storage
    await cleanup.stateReady;
    expect(agentTabs.has(10)).toBe(false);
    expect(fake.localStore.get(AGENT_TAB_RECORDS_STORAGE_KEY)).toEqual([]);
  });

  test("finding 3: fingerprint sync after a user-claim release does not resurrect the record", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [{ id: 10, windowId: 1, url: "https://agent.test/", title: "Agent", active: false, groupId: -1 }],
    });
    const agentTabs = new Set([10]);
    const cleanup = createTabCleanup({ chrome: fake.chrome, agentTabs, lentTabs: new Set() });
    await cleanup.stateReady;
    await cleanup.syncAgentTabFingerprint(10);
    await cleanup.persistState();
    expect(cleanup.agentTabRecords.has(10)).toBe(true);
    agentTabs.delete(10); // user claim, as background onUserClaimTab does first
    await cleanup.release(10);
    expect(await cleanup.syncAgentTabFingerprint(10, { ...fake.tabMap.get(10)! })).toBe(false);
    await cleanup.persistState();
    expect(cleanup.agentTabRecords.has(10)).toBe(false);
    expect(fake.localStore.get(AGENT_TAB_RECORDS_STORAGE_KEY)).toEqual([]);
  });

  test("finding 4: popup adoption alone grants no durable record; the owned-tab update sync does", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://user.test", active: true, index: 0, groupId: -1 },
        { id: 2, windowId: 1, url: "https://agent.test", active: false, index: 1, groupId: 10 },
        { id: 3, windowId: 1, url: "https://popup.test", active: true, index: 2, groupId: -1 },
      ],
      groups: [{ id: 10, windowId: 1, title: "Agents \u00b7 1", color: "blue", collapsed: true }],
    });
    fake.sessionStore.set(AGENT_GROUPS_STORAGE_KEY, [10]);
    const agentTabs = new Set([2]);
    const cleanup = createTabCleanup({ chrome: fake.chrome, agentTabs, lentTabs: new Set() });
    await cleanup.stateReady;
    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => ({ tabGroupMode: "shared", autoCollapse: true }),
      isAgentTab: (id: number) => agentTabs.has(id),
      // Mirrors production onAdoptPopup after the fix: session grant only, no durable sync.
      onAdoptPopup: async ({ tabId }: { tabId: number }) => {
        agentTabs.add(tabId);
        cleanup.touchTab(tabId);
      },
      onPopupAdoptedEvent: () => {},
    });
    await wg.handleTabActivated({ tabId: 1, windowId: 1 });
    await wg.handleTabActivated({ tabId: 3, windowId: 1 });
    const handled = await wg.handleCreatedNavigationTarget({ sourceTabId: 2, tabId: 3, url: "https://popup.test" });
    expect(handled).toBe(true);
    expect(agentTabs.has(3)).toBe(true); // existing session adoption grant preserved
    expect(cleanup.agentTabRecords.has(3)).toBe(false); // adoption callback alone confers no durable record
    // The background tabs.onUpdated sync for an owned tab is what creates it (post-grouping).
    expect(await cleanup.syncAgentTabFingerprint(3, { ...fake.tabMap.get(3)! })).toBe(true);
    expect(cleanup.agentTabRecords.get(3)?.groupId).toBe(10);
  });

  test("finding 5: a busy restored tab is not idle-sweep eligible until genuinely idle", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [{ id: 10, windowId: 1, url: "https://agent.test/", title: "Agent", active: false, groupId: -1 }],
    });
    fake.sessionStore.set("agentTabs", [10]);
    fake.sessionStore.set("agentTabLastUsed", { "10": 0 });
    let busy = true;
    const closed: number[] = [];
    const agentTabs = new Set<number>();
    const cleanup = createTabCleanup({
      chrome: fake.chrome,
      agentTabs,
      lentTabs: new Set(),
      getSettings: () => ({ idleCleanupMinutes: 30, muteAgentTabs: false }),
      isTabBusy: () => busy,
      onCloseTab: async (tabId: number) => {
        closed.push(tabId);
        cleanup.purge(tabId);
        return { closed: true };
      },
    });
    await cleanup.stateReady;
    expect(agentTabs.has(10)).toBe(true);
    expect(await cleanup.runIdleSweep(31 * 60_000)).toEqual([]);
    expect(closed).toEqual([]);
    busy = false;
    expect(await cleanup.runIdleSweep(31 * 60_000)).toEqual([10]);
    expect(closed).toEqual([10]);
  });
});

describe("debugger-hub", () => {
  test("SW-restore re-attaches only ownedByUs tabs and sends focus emulation", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 10, windowId: 1, url: "https://owned.test", active: false, groupId: -1 },
        { id: 11, windowId: 1, url: "https://devtools-owned.test", active: false, groupId: -1 },
      ],
    });
    fake.sessionStore.set(ATTACHED_STORAGE_KEY, [
      { tabId: 10, url: "https://owned.test" },
      { tabId: 11, url: "https://devtools-owned.test" },
      { tabId: 999, url: "https://closed.test" },
    ]);

    const attached: number[] = [];
    const detached: number[] = [];
    const focusEnabled: number[] = [];

    fake.debuggerHandlers.sendCommand = async (target, method) => {
      if (method === "Target.getTargetInfo") {
        if (target.tabId === 10) return { targetInfo: { targetId: "t10" } };
        throw new Error("Debugger is not attached to the tab with id: 11");
      }
      if (method === "Emulation.setFocusEmulationEnabled") {
        focusEnabled.push(target.tabId);
      }
      return {};
    };
    fake.debuggerHandlers.detach = async (target) => {
      detached.push(target.tabId);
    };
    fake.debuggerHandlers.attach = async (target) => {
      attached.push(target.tabId);
    };

    const hub = createDebuggerHub({ chrome: fake.chrome, idleMs: 60_000 });
    const res = await hub.restoreAttachedTabs();
    expect(res.restored).toEqual([10]);
    expect(res.skipped).toEqual([11, 999]);
    expect(detached).toEqual([10]); // never detaches tab 11 (DevTools / other ext)
    expect(attached).toEqual([10]);
    expect(focusEnabled).toEqual([10]);
    expect(hub.attachedTabs.has(10)).toBe(true);
    expect(hub.attachedTabs.has(11)).toBe(false);

    await hub.detachAll();
    await hub.clearPersisted();
    expect(fake.sessionStore.has(ATTACHED_STORAGE_KEY)).toBe(false);
  });

  test("serial queue preserves storage write ordering", async () => {
    const enqueue = createSerialQueue();
    const order: string[] = [];
    const p1 = enqueue(async () => {
      await new Promise((r) => setTimeout(r, 25));
      order.push("first");
    });
    const p2 = enqueue(async () => {
      order.push("second");
    });
    await Promise.all([p1, p2]);
    expect(order).toEqual(["first", "second"]);
  });

  test("foreign-frame eviction retries up to 2 times and NEVER runs during handoff", async () => {
    expect(isForeignFrameError(new Error("Cannot access a chrome-extension://abcdef URL"))).toBe(true);

    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [{ id: 5, windowId: 1, url: "https://login.test", active: true, groupId: -1 }],
    });

    let inHandoff = false;
    let evictions = 0;
    let attempts = 0;

    fake.debuggerHandlers.sendCommand = async (_target, method) => {
      if (method === "Emulation.setFocusEmulationEnabled") return {};
      attempts++;
      if (attempts <= 2) {
        throw new Error("Cannot access a chrome-extension://1password/frame.html URL");
      }
      return { ok: true };
    };

    const hub = createDebuggerHub({
      chrome: fake.chrome,
      idleMs: 60_000,
      isTabInHandoff: () => inHandoff,
      evictForeignFrames: async () => {
        evictions++;
        return { removed: 1 };
      },
    });

    // Normal agent command: evicts and retries twice, succeeding on attempt 3.
    const result = await hub.sendCommand(5, "DOM.getDocument", {});
    expect(result).toEqual({ ok: true });
    expect(evictions).toBe(2);
    expect(attempts).toBe(3);

    // During handoff: NEVER evicts foreign frames and fails immediately without retries.
    inHandoff = true;
    evictions = 0;
    attempts = 0;
    await expect(hub.sendCommand(5, "DOM.getDocument", {})).rejects.toThrow(/chrome-extension:\/\//);
    expect(evictions).toBe(0);
    expect(attempts).toBe(1);

    // Exhausted retries on Page.navigate fall back to chrome.tabs.update.
    inHandoff = false;
    evictions = 0;
    fake.debuggerHandlers.sendCommand = async (_target, method) => {
      if (method === "Emulation.setFocusEmulationEnabled") return {};
      throw new Error("Cannot access a chrome-extension:// URL");
    };
    const navRes = await hub.sendCommand(5, "Page.navigate", { url: "https://fallback.test" });
    expect(navRes).toEqual({ frameId: "" });
    expect(evictions).toBe(2);
    expect(fake.tabMap.get(5)?.url).toBe("https://fallback.test");

    await hub.detachAll();
  });

  test("forwards OOPIF sessionId on sendCommand, onEvent, and child onDetach without dropping parent tab", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [{ id: 8, windowId: 1, url: "https://parent.test", active: true, groupId: -1 }],
    });

    const sentTargets: unknown[] = [];
    fake.debuggerHandlers.sendCommand = async (target, method) => {
      if (method !== "Emulation.setFocusEmulationEnabled") sentTargets.push(target);
      return { ok: true };
    };

    const events: unknown[] = [];
    const hub = createDebuggerHub({
      chrome: fake.chrome,
      idleMs: 60_000,
      onEvent: (ev: unknown) => events.push(ev),
    });

    await hub.sendCommand(8, "DOM.getDocument", {}, { sessionId: "child-session-1" });
    expect(sentTargets).toEqual([{ tabId: 8, sessionId: "child-session-1" }]);

    hub.handleDebuggerEvent({ tabId: 8, sessionId: "child-session-1" }, "Runtime.consoleAPICalled", { text: "hi" });
    hub.handleDebuggerDetach({ tabId: 8, sessionId: "child-session-1" }, "target_closed");

    // Top-level tab attachment remains alive after child OOPIF detach.
    expect(hub.attachedTabs.has(8)).toBe(true);
    expect(events).toEqual([
      {
        type: "event",
        tabId: 8,
        sessionId: "child-session-1",
        method: "Runtime.consoleAPICalled",
        params: { text: "hi" },
      },
      {
        type: "event",
        tabId: 8,
        sessionId: "child-session-1",
        method: "Target.detachedFromTarget",
        params: { sessionId: "child-session-1", reason: "target_closed" },
      },
    ]);

    await hub.detachAll();
  });

  test("new CDP command awaits an in-flight detach before re-attaching", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [{ id: 5, windowId: 1, url: "https://example.test", active: true, groupId: -1 }],
    });

    let chromeAttached = false;
    let releaseDetach!: () => void;
    const detachStarted = new Promise<void>((resolve) => {
      const origDetach = fake.debuggerHandlers.detach;
      fake.debuggerHandlers.detach = async (target) => {
        resolve();
        await new Promise<void>((r) => {
          releaseDetach = r;
        });
        chromeAttached = false;
        await origDetach(target);
      };
    });
    const order: string[] = [];
    fake.debuggerHandlers.attach = async (target) => {
      if (chromeAttached) {
        throw new Error(`Another debugger is already attached to tab ${target.tabId}`);
      }
      chromeAttached = true;
      order.push("attach");
    };
    const origDetachWrapper = fake.debuggerHandlers.detach;
    fake.debuggerHandlers.detach = async (target) => {
      order.push("detach-start");
      await origDetachWrapper(target);
      order.push("detach-end");
    };
    fake.debuggerHandlers.sendCommand = async (_target, method) => {
      if (method !== "Emulation.setFocusEmulationEnabled") order.push(`cmd:${method}`);
      return { ok: true };
    };

    const hub = createDebuggerHub({ chrome: fake.chrome, idleMs: 60_000 });
    await hub.sendCommand(5, "Runtime.enable", {});
    expect(chromeAttached).toBe(true);

    const detachPromise = hub.detachTab(5);
    await detachStarted;

    // A new command arrives while Chrome is still completing the detach.
    const cmdPromise = hub.sendCommand(5, "DOM.getDocument", {});
    await new Promise((r) => setTimeout(r, 15));
    expect(order).toEqual(["attach", "cmd:Runtime.enable", "detach-start"]);

    releaseDetach();
    const res = await cmdPromise;
    await detachPromise;

    expect(res).toEqual({ ok: true });
    expect(order).toEqual([
      "attach",
      "cmd:Runtime.enable",
      "detach-start",
      "detach-end",
      "attach",
      "cmd:DOM.getDocument",
    ]);

    // Restore normal detach so detachAll finishes immediately.
    fake.debuggerHandlers.detach = async () => {
      chromeAttached = false;
    };
    await hub.detachAll();
  });
});

describe("page-runner handoff command", () => {
  test("handoff calls handoff_start and resolves to 'handoff: done' on bc.handoffDone", async () => {
    const calls: Array<{ op: string; input: Record<string, unknown> }> = [];
    let startedId = "";
    const invoke = async (op: string, input: Record<string, unknown> = {}): Promise<InvokeResult> => {
      calls.push({ op, input });
      if (op === "read_events") return { ok: true, data: { events: [] } };
      if (op === "wait_for_event") {
        expect(input["method"]).toBe("bc.handoffDone");
        expect(input["targetId"]).toBe("extension:42");
        expect(input["match"]).toEqual({ handoffId: startedId });
        expect(typeof input["timeoutMs"]).toBe("number");
        expect(input["timeoutMs"] as number).toBeGreaterThan(590_000);
        expect(input["timeoutMs"] as number).toBeLessThanOrEqual(600_000);
        return {
          ok: true,
          data: {
            found: true,
            event: { method: "bc.handoffDone", params: { tabId: 42, handoffId: startedId } },
            timedOut: false,
          },
        };
      }
      return { ok: true, data: {} };
    };

    const extCalls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const extensionRequest = async (op: string, params: Record<string, unknown> = {}) => {
      extCalls.push({ op, params });
      startedId = String(params["handoffId"] ?? "");
      return { ok: true, tabId: 42, handoffId: startedId };
    };
    const handle = createPageHelperHandler(invoke, undefined, undefined, { extensionRequest });
    const res = await handle("handoff", { message: "Sign in to continue" }, "extension:42");
    expect(res.ok).toBe(true);
    expect(res.ok ? (res.data as { value: string }).value : "").toBe("handoff: done");
    expect(startedId).not.toBe("");

    expect(calls.some((c) => c.op === "execute_cdp")).toBe(false);
    expect(extCalls).toEqual([
      {
        op: "handoff_start",
        params: { targetId: "extension:42", message: "Sign in to continue", handoffId: startedId, timeoutMs: 600_000 },
      },
    ]);
  });

  test("handoff clears overlay and returns clean timeout when wait_for_event times out", async () => {
    const calls: Array<{ op: string; input: Record<string, unknown> }> = [];
    let startedId = "";
    const invoke = async (op: string, input: Record<string, unknown> = {}): Promise<InvokeResult> => {
      calls.push({ op, input });
      if (op === "read_events") return { ok: true, data: { events: [] } };
      if (op === "wait_for_event") {
        return { ok: true, data: { found: false, timedOut: true, waitedMs: 2_000 } };
      }
      return { ok: true, data: {} };
    };

    const extCalls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const extensionRequest = async (op: string, params: Record<string, unknown> = {}) => {
      extCalls.push({ op, params });
      if (op === "handoff_start") startedId = String(params["handoffId"] ?? "");
      return { ok: true };
    };
    const handle = createPageHelperHandler(invoke, undefined, undefined, { extensionRequest });
    const res = await handle("handoff", { message: "Solve CAPTCHA", timeout: 2 }, "extension:42");
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.error.message).toBe("HANDOFF_TIMEOUT: handoff timed out after 2s");

    expect(calls.some((c) => c.op === "execute_cdp")).toBe(false);
    expect(extCalls.map((c) => c.op)).toEqual(["handoff_start", "handoff_expire"]);
    expect(extCalls[1]?.params).toEqual({ targetId: "extension:42", handoffId: startedId });
  });

  test("handoff whose client goes away is cleared in the extension and returns HANDOFF_ABORTED", async () => {
    let startedId = "";
    const extCalls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const invoke = async (op: string, input: Record<string, unknown> = {}): Promise<InvokeResult> => {
      if (op === "read_events") return { ok: true, data: { events: [] } };
      if (op === "wait_for_event") {
        // The user never clicks Continue within the test's patience.
        return new Promise<InvokeResult>((resolve) => {
          const timer = setTimeout(
            () => resolve({ ok: true, data: { found: false, timedOut: true, waitedMs: 5_000 } }),
            5_000,
          );
          (timer as unknown as { unref?: () => void }).unref?.();
        });
      }
      return { ok: true, data: {} };
    };
    const extensionRequest = async (op: string, params: Record<string, unknown> = {}) => {
      extCalls.push({ op, params });
      if (op === "handoff_start") startedId = String(params["handoffId"] ?? "");
      return { ok: true };
    };
    const handle = createPageHelperHandler(invoke, undefined, undefined, { extensionRequest });
    const controller = new AbortController();
    const pending = handle("handoff", { message: "Sign in", timeout: 60 }, "extension:42", controller.signal);
    for (let i = 0; i < 100 && !extCalls.some((c) => c.op === "handoff_start"); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(startedId).not.toBe("");
    controller.abort();
    const res = await pending;
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.error.message).toContain("HANDOFF_ABORTED");
    expect(extCalls.map((c) => c.op)).toEqual(["handoff_start", "handoff_expire"]);
    expect(extCalls[1]?.params).toEqual({ targetId: "extension:42", handoffId: startedId });
  });

  test("rejects overlapping handoff on the same tab and ignores mismatched handoffId completion", async () => {
    let startedId = "";
    let waitCallCount = 0;
    let releaseFirstWait!: (res: InvokeResult) => void;
    let waitStarted!: () => void;
    const firstWaitReady = new Promise<void>((r) => {
      waitStarted = r;
    });

    const cdpStarts: string[] = [];
    const invoke = async (op: string, input: Record<string, unknown> = {}): Promise<InvokeResult> => {
      if (op === "read_events") return { ok: true, data: { events: [] } };
      if (op === "wait_for_event") {
        waitCallCount += 1;
        if (waitCallCount === 1) {
          waitStarted();
          return new Promise<InvokeResult>((resolve) => {
            releaseFirstWait = resolve;
          });
        }
        return {
          ok: true,
          data: {
            found: true,
            event: { method: "bc.handoffDone", params: { tabId: 42, handoffId: startedId } },
            timedOut: false,
          },
        };
      }
      return { ok: true, data: {} };
    };

    const extensionRequest = async (op: string, params: Record<string, unknown> = {}) => {
      if (op === "handoff_start") {
        startedId = String(params["handoffId"] ?? "");
        cdpStarts.push(startedId);
      }
      return { ok: true, handoffId: startedId };
    };
    const handle = createPageHelperHandler(invoke, undefined, undefined, { extensionRequest });
    const firstPromise = handle("handoff", { message: "First step", timeout: 5 }, "extension:42");
    await firstWaitReady;

    // Second overlapping handoff on the same tab must fail cleanly without calling handoffStart again.
    const secondRes = await handle("handoff", { message: "Second step", timeout: 5 }, "extension:42");
    expect(secondRes.ok).toBe(false);
    expect(secondRes.ok ? "" : secondRes.error.message).toMatch(/HANDOFF_IN_PROGRESS/);
    expect(cdpStarts).toHaveLength(1);

    // A completion event with a wrong handoffId must NOT complete the active handoff.
    releaseFirstWait({
      ok: true,
      data: {
        found: true,
        event: { method: "bc.handoffDone", params: { tabId: 42, handoffId: "wrong-id" } },
        timedOut: false,
      },
    });

    const firstRes = await firstPromise;
    expect(firstRes.ok).toBe(true);
    expect(firstRes.ok ? (firstRes.data as { value: string }).value : "").toBe("handoff: done");
    expect(waitCallCount).toBe(2);
  });
});

describe("background handoff lifecycle", () => {
  test("handoffStart rolls back handoff entry on overlay injection failure and enforces handoffId on clear/complete", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [{ id: 7, windowId: 1, url: "chrome://settings", active: true, groupId: -1 }],
    });
    let actionIcon = "";
    let injectError: Error | null = new Error("Cannot access a chrome:// URL");
    let onMessage: (...args: unknown[]) => unknown = () => {};
    const noopListener = { addListener: () => {}, removeListener: () => {} };

    const fullChrome = {
      ...fake.chrome,
      action: {
        setIcon: async ({ path }: { path: Record<string, string> }) => {
          actionIcon = path["16"] ?? "";
        },
        setTitle: async () => {},
      },
      alarms: {
        create: () => {},
        onAlarm: noopListener,
      },
      notifications: {
        create: async () => {},
        clear: async () => {},
        onClicked: noopListener,
        onButtonClicked: noopListener,
      },
      scripting: {
        executeScript: async () => {
          if (injectError) throw injectError;
          return [{ result: true }];
        },
      },
      runtime: {
        ...fake.chrome.runtime,
        getURL: (p: string) => `chrome-extension://test/${p}`,
        getManifest: () => ({ version: "2.0.0" }),
        onMessage: { addListener: (l: typeof onMessage) => (onMessage = l) },
        onStartup: noopListener,
        onInstalled: noopListener,
      },
      debugger: {
        ...fake.chrome.debugger,
        onEvent: noopListener,
        onDetach: noopListener,
      },
      tabs: {
        ...fake.chrome.tabs,
        onActivated: noopListener,
        onReplaced: noopListener,
        sendMessage: async () => ({ ok: true }),
      },
      webNavigation: {
        onCreatedNavigationTarget: noopListener,
      },
      storage: {
        ...fake.chrome.storage,
        onChanged: noopListener,
      },
    };

    const prevChrome = (globalThis as Record<string, unknown>)["chrome"];
    (globalThis as Record<string, unknown>)["chrome"] = fullChrome;
    try {
      // @ts-expect-error Plain ES module in extension/ without .d.ts
      const bg = await import("../extension/background.js");

      // S7: overlay injection failure must reject AND roll back handoffTabs + action icon.
      await expect(bg.handoffStart(7, "Sign in", "hid-fail")).rejects.toThrow(/RESTRICTED_PAGE/);
      expect(bg.handoffTabs.has(7)).toBe(false);
      expect(actionIcon).not.toContain("handoff");

      // Once injectable, a subsequent handoff on the same tab succeeds (was not left stuck).
      injectError = null;
      fake.tabMap.get(7)!.url = "https://example.com/login";
      const started = await bg.handoffStart(7, "Sign in", "hid-1");
      expect(started).toEqual({ ok: true, tabId: 7, handoffId: "hid-1" });
      expect(bg.handoffTabs.has(7)).toBe(true);
      expect(actionIcon).toContain("state-handoff");

      // S6 extension-side: overlapping handoff fails; wrong handoffId cannot clear or complete.
      await expect(bg.handoffStart(7, "Second", "hid-2")).rejects.toThrow(/HANDOFF_IN_PROGRESS/);
      expect(await bg.handoffClear(7, "wrong-id")).toEqual({ ok: true, tabId: 7, cleared: false });
      expect(bg.handoffTabs.has(7)).toBe(true);
      expect(await bg.completeHandoff(7, "wrong-id")).toEqual({ ok: true, completed: false });
      expect(bg.handoffTabs.has(7)).toBe(true);

      // Matching handoffId completes and clears the handoff.
      expect(await bg.completeHandoff(7, "hid-1")).toEqual({ ok: true, completed: true, handoffId: "hid-1" });
      expect(bg.handoffTabs.has(7)).toBe(false);

      // "Return to previous tab" decides where Continue and a timeout leave the user; it is on by default.
      for (const [returnToTab, activeAfter] of [[undefined, 8], [false, 7], [true, 8]] as const) {
        if (returnToTab !== undefined) {
          await new Promise((res) => onMessage({ type: "setSettings", settings: { returnToTab } }, {}, res));
        }
        for (const end of [bg.completeHandoff, bg.handoffClear]) {
          fake.tabMap.set(8, { id: 8, windowId: 1, url: "https://user.test", active: true, groupId: -1 });
          fake.tabMap.get(7)!.active = false;
          await bg.handoffStart(7, "Sign in", "hid-3");
          expect(fake.tabMap.get(7)?.active).toBe(true);
          await end(7, "hid-3");
          expect([...fake.tabMap.values()].filter((t) => t.active).map((t) => t.id)).toEqual([activeAfter]);
        }
      }
    } finally {
      if (prevChrome === undefined) {
        delete (globalThis as Record<string, unknown>)["chrome"];
      } else {
        (globalThis as Record<string, unknown>)["chrome"] = prevChrome;
      }
    }
  });
});

describe("background profile name", () => {
  test("the real worker sends its stored name, renames live, and other settings keep the name", async () => {
    const token = "cd".repeat(32);
    const backend = createExtensionBackend({ portStart: 49960, portEnd: 49963, token, waitConnectMs: 1_000 });
    await backend.start!();
    const port = backend.getPort()!;

    const fake = makeFakeChrome({ windows: [{ id: 1, type: "normal", state: "normal", focused: true }], tabs: [] });
    await fake.chrome.storage.local.set({ port, token, profileName: "Work", muteAgentTabs: true });
    type Listener = (...args: unknown[]) => unknown;
    const onMessage: Listener[] = [];
    const onChanged: Listener[] = [];
    const noop = { addListener: () => {}, removeListener: () => {} };
    const local = fake.chrome.storage.local;
    const g = globalThis as Record<string, unknown>;
    const saved = { chrome: g["chrome"], fetch: g["fetch"], WebSocket: g["WebSocket"] };
    const RealWebSocket = globalThis.WebSocket;
    const realFetch = globalThis.fetch;
    g["chrome"] = {
      ...fake.chrome,
      action: { setIcon: async () => {}, setTitle: async () => {} },
      alarms: { create: () => {}, onAlarm: noop },
      notifications: undefined,
      runtime: {
        ...fake.chrome.runtime,
        getURL: (p: string) => `chrome-extension://test/${p}`,
        getManifest: () => ({ version: "2.0.0" }),
        getPlatformInfo: async () => ({}),
        onMessage: { addListener: (l: Listener) => onMessage.push(l) },
        onStartup: noop,
        onInstalled: noop,
      },
      debugger: { ...fake.chrome.debugger, onEvent: noop, onDetach: noop },
      tabs: { ...fake.chrome.tabs, onRemoved: noop, onUpdated: noop, onActivated: noop, onReplaced: noop },
      webNavigation: undefined,
      storage: {
        ...fake.chrome.storage,
        local: {
          ...local,
          async set(obj: Record<string, unknown>) {
            await local.set(obj);
            const changes = Object.fromEntries(Object.entries(obj).map(([k, newValue]) => [k, { newValue }]));
            for (const l of onChanged) l(changes, "local");
          },
        },
        onChanged: { addListener: (l: Listener) => onChanged.push(l) },
      },
    };
    // Only this test's relay is reachable, never a live daemon on the default ports.
    g["fetch"] = async (url: string, init?: RequestInit) => {
      if (String(url).startsWith(`http://127.0.0.1:${port}/`)) return realFetch(url, init);
      throw new Error("blocked by test");
    };
    g["WebSocket"] = class extends RealWebSocket {
      constructor(url: string) {
        super(url, { headers: { Origin: EXTENSION_ORIGIN } } as unknown as string[]);
      }
    };
    const name = () => backend.getConnectedBrowsers()[0]?.profileName;
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 150 && !check(); i++) await Bun.sleep(20);
    };
    const save = (settings: Record<string, unknown>) =>
      new Promise((res) => onMessage[0]!({ type: "setSettings", settings }, {}, res));
    try {
      const url = "../extension/background.js?profile-name";
      await import(url);
      // Sent before the worker has read storage: the stored settings must survive.
      await save({ groupColor: "red" });
      expect(await local.get(["profileName", "muteAgentTabs", "groupColor"])).toEqual({
        profileName: "Work",
        muteAgentTabs: true,
        groupColor: "red",
      });
      await backend.waitForConnection(3_000);
      expect(name()).toBe("Work");

      await save({ profileName: "  Home\n" });
      await until(() => name() === "Home");
      expect(name()).toBe("Home");
      await save({ muteAgentTabs: false });
      expect((await local.get(["profileName"]))["profileName"]).toBe("Home");
      await save({ profileName: "" });
      await until(() => name() === undefined);
      expect(backend.getConnectedBrowsers()).toHaveLength(1);
      expect(name()).toBeUndefined();
    } finally {
      await backend.dispose?.();
      await Bun.sleep(50);
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    }
  });
});

describe("status notice", () => {
  test("idle is a calm Ready; faults get short notices without ports or versions", () => {
    expect(statusNotice({ connected: false, hasToken: true, fault: "" })).toEqual({
      kind: "idle",
      text: "Ready",
      detail: "Starts when an agent runs a command",
    });
    expect(statusNotice({ connected: true, hasToken: true })).toEqual({
      kind: "connected",
      text: "Connected",
      detail: "Browser relay is active",
    });
    expect(statusNotice({ hasToken: false })).toEqual({ kind: "fault", text: "Not paired", action: "pair" });
    expect(statusNotice({ hasToken: true, fault: "auth" })).toEqual({ kind: "fault", text: "Pairing rejected", action: "pair" });
    expect(statusNotice({ hasToken: true, fault: "version" })).toEqual({ kind: "fault", text: "Reload needed", action: "reload" });
    expect(statusNotice({ connected: true, hasToken: true, fault: "version" }).kind).toBe("connected");
  });

  test("View tabs picks the first agent tab, current window first", () => {
    const tabs = [
      { id: 1, windowId: 1, index: 0 },
      { id: 2, windowId: 2, index: 0 },
      { id: 3, windowId: 2, index: 4 },
      { id: 4, windowId: 2, index: 2 },
      { id: 5, windowId: 3, index: 1 },
    ];
    const agents = new Set([3, 4, 5]);
    expect(firstAgentTab(tabs, (id: number) => agents.has(id), 2)?.id).toBe(4);
    expect(firstAgentTab(tabs, (id: number) => agents.has(id), 3)?.id).toBe(5);
    expect(firstAgentTab(tabs, (id: number) => agents.has(id), 1)?.id).toBe(4);
    expect(firstAgentTab(tabs, () => false, 1)).toBeNull();
  });

  test("relay close codes map to faults", () => {
    expect(closeFault(4003, "version mismatch: expected protocol=2 helpers=14 (got protocol=2 helpers=13)")).toBe("version");
    expect(closeFault(4006, "auth refused")).toBe("auth");
    expect(closeFault(4006, "invalid relay proof")).toBe("auth");
    expect(closeFault(4006, "welcome before auth")).toBe("");
    expect(closeFault(1001, "relay shutting down")).toBe("");
    expect(closeFault(4001, "replaced by newer connection")).toBe("");
  });
});

describe("settings normalisation", () => {
  test("old stored settings load with group defaults", () => {
    const s = normalizeSettings({ tabGroupMode: "none", autoCollapse: false, idleCleanupMinutes: 0, muteAgentTabs: true });
    expect(s).toEqual({ approvals: "ask", profileName: "", tabGroupMode: "none", groupName: "Agents", groupColor: "blue", autoCollapse: false, idleCleanupMinutes: 0, muteAgentTabs: true, returnToTab: true });
    expect(normalizeSettings({})).toEqual(DEFAULT_SETTINGS);
  });

  test("approvals ask unless the setting is exactly auto", () => {
    expect(normalizeSettings({ approvals: "auto" }).approvals).toBe("auto");
    for (const approvals of ["ask", "AUTO", true, null, undefined]) expect(normalizeSettings({ approvals }).approvals).toBe("ask");
  });

  test("profile name is trimmed, capped and stripped of control characters; empty stays empty", () => {
    const name = (profileName: unknown) => normalizeSettings({ profileName }).profileName;
    expect(name("  Work  ")).toBe("Work");
    expect(name("Wo\nrk\x1b\x9b\u202e")).toBe("Work");
    expect(name("x".repeat(60))).toBe("x".repeat(40));
    expect(name("😀".repeat(60))).toBe("😀".repeat(40));
    for (const empty of ["", "   ", undefined, null, 42, {}]) expect(name(empty)).toBe("");
    for (const raw of [" Work ", "a\u2028b\x07", "😀".repeat(60), "\uD800x", 42]) expect(cleanProfileName(raw)).toBe(name(raw));
  });

  test("group name and colour are validated", () => {
    expect(normalizeSettings({ groupName: "  Research · 3 " }).groupName).toBe("Research");
    expect(normalizeSettings({ groupName: "   " }).groupName).toBe("Agents");
    expect(normalizeSettings({ groupName: 42 }).groupName).toBe("42");
    expect(normalizeSettings({ groupName: "x".repeat(60) }).groupName).toHaveLength(40);
    expect(normalizeSettings({ groupColor: "purple" }).groupColor).toBe("purple");
    expect(normalizeSettings({ groupColor: "#ff0000" }).groupColor).toBe("blue");
    expect(stripGroupCount("Bots · 12")).toBe("Bots");
    expect(stripGroupCount("Bots")).toBe("Bots");
  });
});

describe("agent group name and colour", () => {
  const oneWindow = (groups: FakeGroup[] = [], groupId = -1) =>
    makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://user.test", active: true, index: 0, groupId: -1 },
        { id: 2, windowId: 1, url: "https://agent1.test", active: false, index: 1, groupId },
        { id: 3, windowId: 1, url: "https://agent2.test", active: false, index: 2, groupId: -1 },
      ],
      groups,
    });

  test("title and colour come from settings", async () => {
    const fake = oneWindow();
    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => normalizeSettings({ groupName: "Bots", groupColor: "green" }),
      isAgentTab: () => true,
    });
    const groupId = await wg.addTabToAgentGroup(2);
    expect(fake.groupMap.get(groupId!)).toMatchObject({ title: "Bots · 1", color: "green" });
  });

  test("re-adoption matches the configured name, escaped", async () => {
    expect(agentGroupTitleRe("A.B (x)").test("A.B (x) · 3")).toBe(true);
    expect(agentGroupTitleRe("A.B (x)").test("AxB (x) · 3")).toBe(false);
    const fake = oneWindow(
      [
        { id: 98, windowId: 1, title: "Agents · 1", color: "blue" },
        { id: 99, windowId: 1, title: "A.B (x) · 1", color: "red" },
      ],
      99,
    );
    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => normalizeSettings({ groupName: "A.B (x)", groupColor: "red" }),
      isAgentTab: () => true,
    });
    expect(await wg.addTabToAgentGroup(3)).toBe(99);
    expect(fake.groupMap.get(99)?.title).toBe("A.B (x) · 2");
    expect(fake.groupMap.get(98)?.title).toBe("Agents · 1");
  });

  test("a user rename or recolour in Chrome becomes the setting; our own writes are ignored", async () => {
    const fake = oneWindow();
    let settings = normalizeSettings({});
    const edits: unknown[] = [];
    const wg = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => settings,
      isAgentTab: () => true,
      onUserEditGroup: async (patch: Record<string, unknown>) => {
        edits.push(patch);
        settings = normalizeSettings({ ...settings, ...patch });
      },
    });
    expect(await wg.handleGroupUpdated({ id: 10, title: "", color: "cyan" })).toBeNull();
    const groupId = await wg.addTabToAgentGroup(2);
    expect(await wg.handleGroupUpdated({ id: groupId, title: "", color: "cyan" })).toBeNull();
    expect(await wg.handleGroupUpdated({ ...fake.groupMap.get(groupId!), collapsed: true })).toBeNull();
    expect(await wg.handleGroupUpdated({ id: groupId, title: "Research · 1", color: "blue" })).toEqual({ groupName: "Research" });
    expect(await wg.handleGroupUpdated({ id: groupId, title: "Research · 1", color: "pink" })).toEqual({ groupColor: "pink" });
    expect(await wg.handleGroupUpdated({ id: 12345, title: "Other", color: "red" })).toBeNull();
    expect(edits).toEqual([{ groupName: "Research" }, { groupColor: "pink" }]);
    await wg.syncGroup(groupId);
    expect(fake.groupMap.get(groupId!)).toMatchObject({ title: "Research · 1", color: "pink" });

    // A restarted worker knows the group but has written nothing to it yet.
    const restarted = createWindowGroups({
      chrome: fake.chrome,
      getSettings: () => settings,
      isAgentTab: () => true,
      onUserEditGroup: async (patch: Record<string, unknown>) => {
        edits.push(patch);
      },
    });
    restarted.knownGroupIds.add(groupId!);
    expect(await restarted.handleGroupUpdated({ id: groupId, title: "Research · 1", color: "pink" })).toBeNull();
    expect(await restarted.handleGroupUpdated({ id: groupId, title: "Shopping", color: "pink" })).toEqual({ groupName: "Shopping" });
  });
});

describe("close agent tabs", () => {
  test("selection skips shared tabs and tabs in a handoff", () => {
    const picked = selectAgentTabsToClose({
      agentTabs: new Set([2, 3, 4, 5]),
      lentTabs: new Set([1, 3]),
      isTabInHandoff: (id: number) => id === 4,
    });
    expect(picked).toEqual([2, 5]);
  });

  test("closeAllAgentTabs closes only agent tabs", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [
        { id: 1, windowId: 1, url: "https://user.test", active: true, index: 0, groupId: -1 },
        { id: 2, windowId: 1, url: "https://agent.test", active: false, index: 1, groupId: -1 },
        { id: 3, windowId: 1, url: "https://handoff.test", active: false, index: 2, groupId: -1 },
        { id: 4, windowId: 1, url: "https://agent2.test", active: false, index: 3, groupId: -1 },
      ],
    });
    const agentTabs = new Set([2, 3, 4]);
    const cleanup = createTabCleanup({
      chrome: fake.chrome,
      agentTabs,
      lentTabs: new Set([4]),
      isTabInHandoff: (id: number) => id === 3,
    });
    expect(await cleanup.closeAllAgentTabs()).toEqual([2]);
    expect([...fake.tabMap.keys()].sort()).toEqual([1, 3, 4]);
    expect(agentTabs.has(2)).toBe(false);
  });
});

describe("debugger hub Page.enable failure and leave arming", () => {
  test("a failed Page.enable at attach is recorded, and leave arming refuses on it", async () => {
    const fake = makeFakeChrome({
      windows: [{ id: 1, type: "normal", state: "normal", focused: true }],
      tabs: [{ id: 7, windowId: 1, url: "https://app.test", active: true, groupId: -1 }],
    });
    fake.debuggerHandlers.sendCommand = async (_target: { tabId: number }, method: string) => {
      if (method === "Page.enable") throw new Error("Page.enable refused (mock)");
      return {};
    };
    const hub = createDebuggerHub({ chrome: fake.chrome, enablePageOnAttach: true });
    const entry = await hub.ensureAttached(7);
    expect(entry.pageEnabled).toBe(false);
    expect(entry.pageEnableFailed).toBe(true);
    await expect(armLeaveDialogs(hub, 7)).rejects.toThrow(/REFUSED: could not arm dialog handling/);
    await hub.detachTab(7).catch(() => {});
  });
});
