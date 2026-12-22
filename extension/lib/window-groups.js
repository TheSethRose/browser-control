// Background non-minimized tab placement, collapsed "<name> · N" tab groups, and popup adoption.

import { DEFAULT_SETTINGS, GROUP_COLORS, normalizeGroupName, stripGroupCount } from "./settings.js";

export const AGENT_GROUPS_STORAGE_KEY = "bc_agent_group_ids";
const TAB_GROUP_ID_NONE = -1;

export function groupNameOf(settings) {
  return normalizeGroupName(settings?.groupName);
}

export function groupColorOf(settings) {
  return GROUP_COLORS.includes(settings?.groupColor) ? settings.groupColor : DEFAULT_SETTINGS.groupColor;
}

export function agentGroupTitle(name, count) {
  return `${name} · ${count}`;
}

/** Matches the title `syncGroup` writes for `name`; used to re-adopt our group after storage loss. */
export function agentGroupTitleRe(name) {
  const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped} · \\d+$`);
}

/** Strip `#...` from `about:blank#...` before navigate (avoids Chrome/Vivaldi crash). */
export function normalizeNavigateUrl(rawUrl) {
  const url = String(rawUrl || "");
  if (url.startsWith("about:blank#")) return "about:blank";
  return url;
}

/** Find the last-focused non-minimized normal window, or any non-minimized normal window. */
export async function findTargetWindow(chromeApi = globalThis.chrome) {
  try {
    if (typeof chromeApi.windows?.getLastFocused === "function") {
      const last = await chromeApi.windows.getLastFocused({ windowTypes: ["normal"] });
      if (last && last.type === "normal" && last.state !== "minimized") {
        return last;
      }
    }
  } catch {
    /* fall through to getAll */
  }

  try {
    const all = (await chromeApi.windows?.getAll?.({ populate: false })) || [];
    const normals = all.filter((w) => w && w.type === "normal" && w.state !== "minimized");
    if (normals.length === 0) return null;
    return normals.find((w) => w.focused) || normals[0];
  } catch {
    return null;
  }
}

/** Wait for a newly created `about:blank` tab to leave `status === "loading"`. */
export async function waitForBlankTabReady(tabId, chromeApi = globalThis.chrome, timeoutMs = 5_000) {
  const initial = await chromeApi.tabs.get(tabId).catch(() => null);
  if (!initial || initial.status !== "loading") return initial;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (tab) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chromeApi.tabs.onUpdated?.removeListener?.(onUpdated);
      chromeApi.tabs.onRemoved?.removeListener?.(onRemoved);
      resolve(tab);
    };

    const onUpdated = (updatedId, changeInfo, tab) => {
      if (updatedId !== tabId) return;
      if (changeInfo?.status && changeInfo.status !== "loading") {
        finish(tab || null);
      }
    };

    const onRemoved = (removedId) => {
      if (removedId === tabId) finish(null);
    };

    const timer = setTimeout(async () => {
      const cur = await chromeApi.tabs.get(tabId).catch(() => null);
      finish(cur);
    }, timeoutMs);

    chromeApi.tabs.onUpdated?.addListener?.(onUpdated);
    chromeApi.tabs.onRemoved?.addListener?.(onRemoved);

    // Re-check once after attaching listeners to avoid a race with status changing before addListener.
    chromeApi.tabs
      .get(tabId)
      .then((cur) => {
        if (!cur || cur.status !== "loading") finish(cur);
      })
      .catch(() => finish(null));
  });
}

/**
 * Open a new agent tab with `active: false` by default in the last-focused non-minimized normal
 * window (creating an unfocused normal window only if `newWindow` is true or all windows are minimized).
 */
export async function openAgentTab(options = {}, chromeApi = globalThis.chrome) {
  const url = normalizeNavigateUrl(options.url || "about:blank");
  const active = options.active === true;
  const newWindow = options.newWindow === true;

  let tab = null;
  if (newWindow) {
    const win = await chromeApi.windows.create({ url, focused: active, type: "normal" });
    tab = win?.tabs?.[0] || null;
  } else {
    const targetWin = await findTargetWindow(chromeApi);
    if (targetWin && typeof targetWin.id === "number") {
      tab = await chromeApi.tabs.create({ url, windowId: targetWin.id, active });
    } else {
      const win = await chromeApi.windows.create({ url, focused: active, type: "normal" });
      tab = win?.tabs?.[0] || null;
    }
  }

  if (tab && typeof tab.id === "number" && url === "about:blank" && tab.status === "loading") {
    const ready = await waitForBlankTabReady(tab.id, chromeApi);
    if (ready) tab = ready;
  }
  return tab;
}

/**
 * Stateful manager for agent tab groups ("<name> · N"), auto-collapse, user-claim detection,
 * and `webNavigation.onCreatedNavigationTarget` popup adoption.
 */
export function createWindowGroups({
  chrome: chromeApi = globalThis.chrome,
  getSettings = () => ({ tabGroupMode: "shared", autoCollapse: true }),
  isAgentTab = () => false,
  isTabInHandoff = () => false,
  onUserClaimTab = () => {},
  onAdoptPopup = async () => {},
  onPopupAdoptedEvent = () => {},
  // The user renamed or recoloured our group in Chrome: receives { groupName?, groupColor? }.
  onUserEditGroup = async () => {},
  // Resolves once agent-tab ownership is restored after a worker start; events wait for it.
  stateReady = () => Promise.resolve(),
} = {}) {
  const knownGroupIds = new Set();
  const groupedAgentTabs = new Set();
  const internalGroupOps = new Set();
  // groupId -> { title, color } we last wrote, so tabGroups.onUpdated can tell our edits from the user's.
  const lastWritten = new Map();
  const currentActiveByWindow = new Map();
  const previousActiveByWindow = new Map();
  // Per-window tails that serialize find-or-create so concurrent calls never make two groups.
  const groupCreateTailsByWindow = new Map();

  let persistTail = Promise.resolve();
  function persistKnownGroups() {
    const storage = chromeApi?.storage?.session;
    if (!storage || typeof storage.set !== "function") return Promise.resolve();
    const ids = [...knownGroupIds];
    const run = async () => {
      try {
        await storage.set({ [AGENT_GROUPS_STORAGE_KEY]: ids });
      } catch {
        /* ignore storage errors */
      }
    };
    const next = persistTail.then(run, run);
    persistTail = next.catch(() => {});
    return next;
  }

  async function restoreKnownGroups() {
    const storage = chromeApi?.storage?.session;
    if (!storage || typeof storage.get !== "function") return;
    try {
      const stored = await storage.get([AGENT_GROUPS_STORAGE_KEY]);
      const ids = stored?.[AGENT_GROUPS_STORAGE_KEY];
      if (Array.isArray(ids)) {
        for (const raw of ids) {
          const id = Number(raw);
          if (Number.isInteger(id) && id !== TAB_GROUP_ID_NONE) {
            knownGroupIds.add(id);
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  const knownGroupsReady = restoreKnownGroups().catch(() => {});

  function beginInternalGroupOp(tabId) {
    internalGroupOps.add(tabId);
  }

  function endInternalGroupOp(tabId) {
    internalGroupOps.delete(tabId);
  }

  async function seedActiveTabs() {
    try {
      const activeTabs = (await chromeApi.tabs.query({ active: true })) || [];
      for (const tab of activeTabs) {
        if (typeof tab.windowId === "number" && typeof tab.id === "number") {
          currentActiveByWindow.set(tab.windowId, tab.id);
        }
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * Run `task` after every earlier task queued for the same window, and keep the chain alive
   * when a task fails so one error never jams later group creation in that window.
   */
  function runPerWindow(windowId, task) {
    const key = typeof windowId === "number" ? windowId : TAB_GROUP_ID_NONE;
    const previous = groupCreateTailsByWindow.get(key) || Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => {});
    groupCreateTailsByWindow.set(key, tail);
    tail.then(() => {
      if (groupCreateTailsByWindow.get(key) === tail) groupCreateTailsByWindow.delete(key);
    });
    return run;
  }

  async function countTabsInGroup(groupId) {
    try {
      const tabs = (await chromeApi.tabs.query({ groupId })) || [];
      return tabs.length;
    } catch {
      return 0;
    }
  }

  async function findAgentGroupInWindow(windowId) {
    await knownGroupsReady;
    if (!chromeApi.tabGroups?.query) return null;
    let groups;
    try {
      groups = (await chromeApi.tabGroups.query({ windowId })) || [];
    } catch {
      return null;
    }

    const known = groups.find((g) => knownGroupIds.has(g.id));
    if (known) return known;

    // chrome.storage.session is wiped by an extension reload or browser restart, and group ids
    // change, so known ids alone lose our group. Adopt a group still wearing the title
    // `syncGroup` writes; a group the user renamed away from it stays theirs.
    const titleRe = agentGroupTitleRe(groupNameOf(getSettings()));
    const titled = groups.filter((g) => titleRe.test(String(g.title ?? "")));
    let best = null;
    let bestCount = -1;
    for (const candidate of titled) {
      const count = await countTabsInGroup(candidate.id);
      const better = count > bestCount || (count === bestCount && (best === null || candidate.id < best.id));
      if (better) {
        best = candidate;
        bestCount = count;
      }
    }
    if (!best) return null;

    knownGroupIds.add(best.id);
    await persistKnownGroups();
    return best;
  }

  async function syncGroup(groupId, { allowCollapse = false } = {}) {
    await knownGroupsReady;
    if (!chromeApi.tabGroups?.update || typeof groupId !== "number" || groupId === TAB_GROUP_ID_NONE) {
      return;
    }
    if (!knownGroupIds.has(groupId)) return;
    let groupTabs = [];
    try {
      groupTabs = (await chromeApi.tabs.query({ groupId })) || [];
    } catch {
      if (knownGroupIds.delete(groupId)) await persistKnownGroups();
      return;
    }
    if (groupTabs.length === 0) {
      if (knownGroupIds.delete(groupId)) await persistKnownGroups();
      return;
    }
    const settings = getSettings();
    const hasActive = groupTabs.some((t) => t.active);
    const hasHandoff = groupTabs.some((t) => isTabInHandoff(t.id));
    const update = {
      title: agentGroupTitle(groupNameOf(settings), groupTabs.length),
      color: groupColorOf(settings),
    };
    lastWritten.set(groupId, { title: update.title, color: update.color });
    if (hasHandoff) {
      update.collapsed = false;
    } else if (allowCollapse && settings.autoCollapse !== false && !hasActive) {
      update.collapsed = true;
    }
    await chromeApi.tabGroups.update(groupId, update).catch(() => {});
  }

  async function refreshAgentGroupsInWindow(windowId) {
    if (typeof windowId !== "number") return;
    const group = await findAgentGroupInWindow(windowId);
    if (group) await syncGroup(group.id, { allowCollapse: false });
  }

  async function refreshAllAgentGroups() {
    await knownGroupsReady;
    if (!chromeApi.tabGroups?.query) return;
    try {
      const groups = (await chromeApi.tabGroups.query({})) || [];
      const liveIds = new Set(groups.map((g) => g.id));
      let pruned = false;
      for (const id of [...knownGroupIds]) {
        if (!liveIds.has(id)) {
          knownGroupIds.delete(id);
          lastWritten.delete(id);
          pruned = true;
        }
      }
      if (pruned) await persistKnownGroups();
      for (const g of groups) {
        if (knownGroupIds.has(g.id)) {
          await syncGroup(g.id, { allowCollapse: false });
        }
      }
    } catch {
      /* ignore */
    }
  }

  async function addTabToAgentGroup(tabId, { preferredGroupId } = {}) {
    await knownGroupsReady;
    const settings = getSettings();
    if (settings.tabGroupMode === "none" || !chromeApi.tabGroups || typeof chromeApi.tabs?.group !== "function") {
      return null;
    }
    const tab = await chromeApi.tabs.get(tabId).catch(() => null);
    if (!tab || tab.pinned || typeof tab.windowId !== "number") return null;

    beginInternalGroupOp(tabId);
    try {
      // Queue find-or-create per window: a second call waits, finds the group the first made,
      // and joins it instead of creating a duplicate.
      const groupId = await runPerWindow(tab.windowId, async () => {
        let targetGroupId = null;
        if (
          typeof preferredGroupId === "number" &&
          preferredGroupId !== TAB_GROUP_ID_NONE &&
          knownGroupIds.has(preferredGroupId)
        ) {
          const winGroups = (await chromeApi.tabGroups.query?.({ windowId: tab.windowId }).catch(() => [])) || [];
          if (winGroups.some((g) => g.id === preferredGroupId)) {
            targetGroupId = preferredGroupId;
          }
        }
        if (targetGroupId === null) {
          const existing = await findAgentGroupInWindow(tab.windowId);
          if (existing) targetGroupId = existing.id;
        }

        const created =
          targetGroupId !== null
            ? await chromeApi.tabs.group({ groupId: targetGroupId, tabIds: [tabId] })
            : await chromeApi.tabs.group({ createProperties: { windowId: tab.windowId }, tabIds: [tabId] });

        if (!knownGroupIds.has(created)) {
          knownGroupIds.add(created);
          await persistKnownGroups();
        }
        return created;
      });
      groupedAgentTabs.add(tabId);

      // Position the agent group right after pinned tabs in this window.
      if (typeof chromeApi.tabGroups.move === "function") {
        try {
          const winTabs = (await chromeApi.tabs.query({ windowId: tab.windowId })) || [];
          const pinnedCount = winTabs.filter((t) => t.pinned).length;
          const groupTabs = winTabs.filter((t) => t.groupId === groupId);
          const minIndex = groupTabs.reduce((min, t) => Math.min(min, t.index ?? pinnedCount), Infinity);
          if (minIndex !== pinnedCount) {
            await chromeApi.tabGroups.move(groupId, { index: pinnedCount });
          }
        } catch {
          /* ignore transient Chrome tab-drag lock */
        }
      }

      await syncGroup(groupId, { allowCollapse: true });
      return groupId;
    } catch {
      return null;
    } finally {
      endInternalGroupOp(tabId);
    }
  }

  async function collapseAgentGroupInWindow(windowId, activatedTabId) {
    const settings = getSettings();
    if (settings.autoCollapse === false || !chromeApi.tabGroups?.update) return;
    const group = await findAgentGroupInWindow(windowId);
    if (!group) return;
    const groupTabs = (await chromeApi.tabs.query({ groupId: group.id }).catch(() => [])) || [];
    if (groupTabs.length === 0) {
      if (knownGroupIds.delete(group.id)) await persistKnownGroups();
      return;
    }
    // Chrome switches tabs when the active tab's group collapses, so check the live state too.
    if (groupTabs.some((t) => t.active || t.id === activatedTabId || isTabInHandoff(t.id))) return;
    await chromeApi.tabGroups.update(group.id, { collapsed: true }).catch(() => {});
  }

  async function expandGroupForTab(tabId) {
    await knownGroupsReady;
    const tab = await chromeApi.tabs.get(tabId).catch(() => null);
    if (!tab) return;
    if (
      chromeApi.tabGroups?.update &&
      typeof tab.groupId === "number" &&
      tab.groupId !== TAB_GROUP_ID_NONE &&
      knownGroupIds.has(tab.groupId)
    ) {
      await chromeApi.tabGroups.update(tab.groupId, { collapsed: false }).catch(() => {});
    }
    if (typeof tab.windowId === "number") {
      const win = await chromeApi.windows?.get?.(tab.windowId).catch(() => null);
      if (win?.state === "minimized") {
        await chromeApi.windows.update(tab.windowId, { state: "normal", focused: true }).catch(() => {});
      } else {
        await chromeApi.windows?.update?.(tab.windowId, { focused: true }).catch(() => {});
      }
    }
    await chromeApi.tabs.update(tabId, { active: true }).catch(() => {});
  }

  /**
   * Snapshot the tab the user currently has active before a handoff steals focus,
   * so `restoreAfterHandoff` can return them to it once the handoff ends.
   * Returns `null` when the user is already on the handoff tab (never captures an unrelated window).
   */
  async function captureActiveTabForRestore(handoffTabId) {
    const handoffTab = await chromeApi.tabs.get(handoffTabId).catch(() => null);
    if (!handoffTab || typeof handoffTab.windowId !== "number") return null;

    // Prefer the actually focused normal window so cross-window handoff returns to it,
    // but return null if that window's active tab is already the handoff tab.
    try {
      const allWins = (await chromeApi.windows?.getAll?.({ populate: false })) || [];
      const focusedWin = allWins.find((w) => w && w.type === "normal" && w.state !== "minimized" && w.focused);
      if (focusedWin && typeof focusedWin.id === "number") {
        const activeInFocused = (await chromeApi.tabs.query({ active: true, windowId: focusedWin.id })) || [];
        const activeTab = activeInFocused.find((t) => typeof t.id === "number");
        if (!activeTab || activeTab.id === handoffTabId) return null;
        return { tabId: activeTab.id, windowId: activeTab.windowId };
      }
    } catch {
      /* fall through to handoff tab's window */
    }

    // No focused normal window (e.g. backgrounded browser or headless): only capture the active tab
    // in the handoff tab's own window if it isn't the handoff tab itself.
    try {
      const activeInSame = (await chromeApi.tabs.query({ active: true, windowId: handoffTab.windowId })) || [];
      const activeTab = activeInSame.find((t) => typeof t.id === "number");
      if (!activeTab || activeTab.id === handoffTabId) return null;
      return { tabId: activeTab.id, windowId: activeTab.windowId };
    } catch {
      return null;
    }
  }

  /**
   * After a handoff ends (done, cleared, or timeout), reactivate the user's previously
   * active tab (and its window), then re-collapse the agent group. Stops as soon as the user
   * leaves the handoff tab or its window. Chrome has no atomic check-and-move, so a switch
   * made while a move call is already on its way to the browser can still be overridden.
   */
  async function restoreAfterHandoff(handoffTabId, previous = null) {
    const [handoffTab, prevTab] = await Promise.all(
      [handoffTabId, previous?.tabId].map((id) =>
        typeof id === "number" ? chromeApi.tabs.get(id).catch(() => null) : null,
      ),
    );
    const handoffWinId = handoffTab?.windowId;
    if (typeof handoffWinId !== "number") return null;

    let userMoved = false;
    // Never matches our own activation while a move is still pending: a same-window restore ends
    // with it, and a cross-window restore activates a tab outside the handoff window.
    const onActivated = ({ tabId, windowId }) => {
      if (windowId === handoffWinId && tabId !== handoffTabId) userMoved = true;
    };
    const onFocusChanged = (windowId) => {
      if (windowId !== handoffWinId) userMoved = true;
    };
    const userStillOnHandoff = async () => {
      const [tab, win] = await Promise.all([
        chromeApi.tabs.get(handoffTabId).catch(() => null),
        chromeApi.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null),
      ]);
      return (
        !userMoved &&
        tab?.active === true &&
        tab.windowId === handoffWinId &&
        win?.focused === true &&
        win.id === handoffWinId
      );
    };

    let restored = false;
    if (prevTab && prevTab.id !== handoffTabId) {
      chromeApi.tabs.onActivated?.addListener(onActivated);
      chromeApi.windows?.onFocusChanged?.addListener(onFocusChanged);
      try {
        if (await userStillOnHandoff()) {
          await chromeApi.tabs.update(prevTab.id, { active: true });
          restored = true;
          if (prevTab.windowId !== handoffWinId) {
            restored = await userStillOnHandoff();
            if (restored) await chromeApi.windows.update(prevTab.windowId, { focused: true });
          }
        }
      } catch {
        restored = false;
      } finally {
        chromeApi.tabs.onActivated?.removeListener(onActivated);
        chromeApi.windows?.onFocusChanged?.removeListener(onFocusChanged);
      }
    }

    await collapseAgentGroupInWindow(handoffWinId);
    return restored ? { restoredTabId: prevTab.id, restoredWindowId: prevTab.windowId } : null;
  }

  async function handleTabActivated({ tabId, windowId }) {
    if (typeof windowId === "number" && typeof tabId === "number") {
      const cur = currentActiveByWindow.get(windowId);
      if (cur !== undefined && cur !== tabId) {
        previousActiveByWindow.set(windowId, cur);
      }
      currentActiveByWindow.set(windowId, tabId);
      await collapseAgentGroupInWindow(windowId, tabId);
    }
  }

  async function handleTabUpdated(tabId, changeInfo, tab) {
    await Promise.resolve(stateReady()).catch(() => {});
    if (!isAgentTab(tabId)) return;

    if (changeInfo?.pinned === true) {
      groupedAgentTabs.delete(tabId);
      await onUserClaimTab(tabId);
      if (typeof tab?.windowId === "number") {
        await refreshAgentGroupsInWindow(tab.windowId);
      }
      return;
    }

    if (changeInfo && "groupId" in changeInfo && !internalGroupOps.has(tabId)) {
      await knownGroupsReady;
      const nextGroupId = changeInfo.groupId;
      // Membership in groupedAgentTabs is lost on a worker restart, so any user move of an agent
      // tab out of (or outside) our own groups claims it.
      if (!knownGroupIds.has(nextGroupId)) {
        groupedAgentTabs.delete(tabId);
        await onUserClaimTab(tabId);
        if (typeof tab?.windowId === "number") {
          await refreshAgentGroupsInWindow(tab.windowId);
        }
      }
    }
  }

  async function handleGroupUpdated(group) {
    await knownGroupsReady;
    if (!group || !knownGroupIds.has(group.id)) return null;
    // `lastWritten` is empty after a worker restart, so the settings are the fallback reference.
    // An untitled group is one Chrome just created with its own defaults, not a user edit.
    const ours = lastWritten.get(group.id);
    const title = String(group.title ?? "");
    const name = stripGroupCount(title);
    if (!name) return null;
    const settings = getSettings();
    const fromUs =
      (ours?.title === title && ours?.color === group.color) ||
      (name === groupNameOf(settings) && group.color === groupColorOf(settings));
    if (fromUs) return null;
    const patch = {};
    if (name !== groupNameOf(settings) && ours?.title !== title) patch.groupName = normalizeGroupName(name);
    if (GROUP_COLORS.includes(group.color) && group.color !== groupColorOf(settings) && ours?.color !== group.color) {
      patch.groupColor = group.color;
    }
    if (Object.keys(patch).length === 0) return null;
    await onUserEditGroup(patch);
    return patch;
  }

  function handleTabRemoved(tabId) {
    groupedAgentTabs.delete(tabId);
    internalGroupOps.delete(tabId);
    for (const [winId, cur] of currentActiveByWindow) {
      if (cur === tabId) currentActiveByWindow.delete(winId);
    }
    for (const [winId, prev] of previousActiveByWindow) {
      if (prev === tabId) previousActiveByWindow.delete(winId);
    }
    refreshAllAgentGroups().catch(() => {});
  }

  function getRestoreTabForWindow(windowId, popupTabId) {
    const cur = currentActiveByWindow.get(windowId);
    if (typeof cur === "number" && cur !== popupTabId) return cur;
    const prev = previousActiveByWindow.get(windowId);
    if (typeof prev === "number" && prev !== popupTabId) return prev;
    return undefined;
  }

  async function handleCreatedNavigationTarget(details) {
    const sourceTabId = details?.sourceTabId;
    const tabId = details?.tabId;
    if (typeof sourceTabId !== "number" || typeof tabId !== "number") return false;
    await Promise.resolve(stateReady()).catch(() => {});
    if (!isAgentTab(sourceTabId)) return false;
    if (isTabInHandoff(sourceTabId)) return false;

    const openerTab = await chromeApi.tabs.get(sourceTabId).catch(() => null);
    const popupTab = await chromeApi.tabs.get(tabId).catch(() => null);
    const targetWindowId = openerTab?.windowId ?? popupTab?.windowId;
    const restoreTabId =
      typeof targetWindowId === "number" ? getRestoreTabForWindow(targetWindowId, tabId) : undefined;

    // Absorb the popup without ever pulling the user back to a tab they have since
    // left. Same pattern as restoreAfterHandoff: watch for the user moving, and
    // re-check the live active tab before every restoring move. The popup itself
    // becoming active is Chrome's doing, not the user's, so it never counts as a move.
    let userMoved = false;
    const onActivated = ({ tabId: activatedId, windowId }) => {
      if (windowId !== targetWindowId) return;
      if (activatedId === tabId || activatedId === restoreTabId || activatedId === sourceTabId) return;
      userMoved = true;
    };
    const onFocusChanged = (windowId) => {
      if (typeof targetWindowId === "number" && windowId !== targetWindowId) userMoved = true;
    };
    const userStillRestoreTarget = async () => {
      if (userMoved) return false;
      if (typeof restoreTabId !== "number" || typeof targetWindowId !== "number") return true;
      const activeTabs = (await chromeApi.tabs.query({ active: true, windowId: targetWindowId }).catch(() => [])) || [];
      // The user can move while the query is in flight; the listener above records
      // it even though the query result is stale. Re-check after the await, before
      // the caller makes its restoring move in the same tick.
      if (userMoved) return false;
      const activeId = activeTabs.find((t) => typeof t.id === "number")?.id;
      return (
        activeId === undefined || activeId === restoreTabId || activeId === tabId || activeId === sourceTabId
      );
    };
    chromeApi.tabs.onActivated?.addListener(onActivated);
    chromeApi.windows?.onFocusChanged?.addListener(onFocusChanged);
    try {
      // Immediately restore the user's previous active tab so the popup never steals focus.
      if (popupTab && typeof openerTab?.windowId === "number" && popupTab.windowId !== openerTab.windowId) {
        await chromeApi.tabs.move?.(tabId, { windowId: openerTab.windowId, index: -1 }).catch(() => {});
        if (await userStillRestoreTarget()) {
          await chromeApi.windows?.update?.(openerTab.windowId, { focused: true }).catch(() => {});
        }
      }
      if (typeof restoreTabId === "number" && (await userStillRestoreTarget())) {
        await chromeApi.tabs.update(restoreTabId, { active: true }).catch(() => {});
      }

      const url = String(details.url || popupTab?.url || "");
      await onAdoptPopup({ openerTabId: sourceTabId, tabId, url });

      // Move the popup into the opener's group (or the shared agent group).
      const preferredGroupId =
        typeof openerTab?.groupId === "number" && openerTab.groupId !== TAB_GROUP_ID_NONE
          ? openerTab.groupId
          : undefined;
      if (preferredGroupId !== undefined || getSettings().tabGroupMode !== "none") {
        await addTabToAgentGroup(tabId, { preferredGroupId });
      }

      if (typeof restoreTabId === "number" && (await userStillRestoreTarget())) {
        await chromeApi.tabs.update(restoreTabId, { active: true }).catch(() => {});
        if (typeof targetWindowId === "number") {
          await collapseAgentGroupInWindow(targetWindowId, restoreTabId);
        }
      }

      onPopupAdoptedEvent({ openerTabId: sourceTabId, tabId, url });
      return true;
    } finally {
      chromeApi.tabs.onActivated?.removeListener(onActivated);
      chromeApi.windows?.onFocusChanged?.removeListener(onFocusChanged);
    }
  }

  return {
    openAgentTab: (opts) => openAgentTab(opts, chromeApi),
    findTargetWindow: () => findTargetWindow(chromeApi),
    seedActiveTabs,
    addTabToAgentGroup,
    syncGroup,
    refreshAgentGroupsInWindow,
    refreshAllAgentGroups,
    collapseAgentGroupInWindow,
    expandGroupForTab,
    captureActiveTabForRestore,
    restoreAfterHandoff,
    beginInternalGroupOp,
    endInternalGroupOp,
    handleTabActivated,
    handleTabUpdated,
    handleTabRemoved,
    handleGroupUpdated,
    handleCreatedNavigationTarget,
    knownGroupIds,
    groupedAgentTabs,
    knownGroupsReady,
    restoreKnownGroups,
  };
}
