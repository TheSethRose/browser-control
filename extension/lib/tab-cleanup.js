// Agent tab lifecycle hygiene: autoDiscardable:false, optional mute/unmute, leaveLastWindowOpen,
// idle cleanup for agent-opened tabs, and onRemoved/onReplaced purging.

export const TAB_STATE_STORAGE_KEYS = ["lentTabs", "agentTabs", "agentTabLastUsed", "keepOpenTabs"];

// Durable agent-tab ownership records, kept in chrome.storage.local so they survive an
// extension reload (which wipes storage.session). A record is only trusted again after
// validation against the live tab: tabId + windowId + groupId + url + title must all match
// exactly, and the live tab must not be pinned. Tab ids are never reused within a browser
// session, and across sessions the window/group ids change too, so a recycled id landing on
// a user tab fails validation instead of being adopted as ours.
export const AGENT_TAB_RECORDS_STORAGE_KEY = "agentTabRecords";
const TAB_GROUP_ID_NONE = -1;

let closeQueueTail = Promise.resolve();
function enqueueClose(fn) {
  const next = closeQueueTail.then(fn, fn);
  closeQueueTail = next.catch(() => {});
  return next;
}

/** Mark an agent-opened tab non-discardable and optionally mute it. */
export async function protectAgentTab(tabId, { mute = false } = {}, chromeApi = globalThis.chrome) {
  await chromeApi.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
  if (mute === true) {
    await chromeApi.tabs.update(tabId, { muted: true }).catch(() => {});
  }
}

/**
 * Unmute a tab ONLY if this extension muted it (`mutedInfo.reason === "extension"` and
 * `mutedInfo.extensionId === chrome.runtime.id`). Never override a user's own mute.
 */
export async function unmuteIfOurs(tabId, chromeApi = globalThis.chrome) {
  const tab = await chromeApi.tabs.get(tabId).catch(() => null);
  if (!tab?.mutedInfo?.muted) return false;
  if (tab.mutedInfo.reason !== "extension" || tab.mutedInfo.extensionId !== chromeApi.runtime?.id) {
    return false;
  }
  await chromeApi.tabs.update(tabId, { muted: false }).catch(() => {});
  return true;
}

/** Release an agent tab claimed by the user: unmute if ours and re-allow Memory Saver. */
export async function releaseAgentTab(tabId, chromeApi = globalThis.chrome) {
  const unmuted = await unmuteIfOurs(tabId, chromeApi);
  await chromeApi.tabs.update(tabId, { autoDiscardable: true }).catch(() => {});
  return { unmuted };
}

/**
 * Ensure removing `tabId` never closes the user's last browser window, and ungroup before removing
 * so Chrome does not leave orphaned saved tab groups.
 */
export async function leaveLastWindowOpen(tab, chromeApi = globalThis.chrome) {
  const allWindows = (await chromeApi.windows?.getAll?.({ populate: true }).catch(() => [])) || [];
  const normalWindows = allWindows.filter((w) => w && w.type === "normal");

  if (normalWindows.length === 1 && normalWindows[0].id === tab.windowId) {
    const tabsInWin = normalWindows[0].tabs || [];
    if (tabsInWin.length <= 1) {
      // Inactive on purpose: the replacement must not pull the user anywhere. Chrome
      // activates it itself once it is the window's only tab.
      await chromeApi.tabs.create({ windowId: tab.windowId, url: "about:blank", active: false });
      return { created: "tab" };
    }
  } else if (normalWindows.length === 0 && allWindows.length === 1 && allWindows[0].id === tab.windowId) {
    const tabsInWin = allWindows[0].tabs || [];
    if (tabsInWin.length <= 1) {
      await chromeApi.windows.create({ url: "about:blank", type: "normal", focused: false });
      return { created: "window" };
    }
  }
  return { created: null };
}

/** Safely close a tab: preserve the last open window, ungroup first, then remove. */
export function closeTabSafely(tabId, { beforeUngroup, afterUngroup, onlyIf } = {}, chromeApi = globalThis.chrome) {
  return enqueueClose(async () => {
    // `onlyIf` is rechecked inside the queue: a tab the user claimed while this close waited stays open.
    if (onlyIf && !onlyIf()) return { closed: false, replacement: null };
    const tab = await chromeApi.tabs.get(tabId).catch(() => null);
    if (!tab) return { closed: false, replacement: null };

    const { created } = await leaveLastWindowOpen(tab, chromeApi);
    if (onlyIf && !onlyIf()) return { closed: false, replacement: created };

    if (typeof tab.groupId === "number" && tab.groupId !== TAB_GROUP_ID_NONE && typeof chromeApi.tabs?.ungroup === "function") {
      beforeUngroup?.(tabId);
      try {
        await chromeApi.tabs.ungroup(tabId).catch(() => {});
      } finally {
        afterUngroup?.(tabId);
      }
    }

    if (onlyIf && !onlyIf()) return { closed: false, replacement: created };
    await chromeApi.tabs.remove(tabId);
    return { closed: true, replacement: created };
  });
}

/**
 * Close agent-opened tabs that no socket has used for `idleCleanupMinutes` minutes.
 * Never closes user tabs, `keepOpen` tabs, or tabs currently in handoff.
 */
export async function sweepIdleAgentTabs({
  agentTabs,
  keepOpenTabs = new Set(),
  lastUsedAt = new Map(),
  idleCleanupMinutes = 30,
  isTabInHandoff = () => false,
  isTabBusy = () => false,
  closeTab,
  now = Date.now(),
}) {
  const minutes = Number(idleCleanupMinutes);
  if (!Number.isFinite(minutes) || minutes <= 0) return [];
  const thresholdMs = minutes * 60_000;
  const closed = [];

  for (const tabId of [...agentTabs]) {
    if (!agentTabs.has(tabId)) continue;
    if (keepOpenTabs.has(tabId)) continue;
    if (isTabInHandoff(tabId)) continue;
    if (isTabBusy(tabId)) continue;
    if (!lastUsedAt.has(tabId)) {
      lastUsedAt.set(tabId, now);
      continue;
    }
    const last = lastUsedAt.get(tabId);
    if (now - last >= thresholdMs) {
      const stillIdle = () => agentTabs.has(tabId) && !keepOpenTabs.has(tabId) && !isTabInHandoff(tabId);
      try {
        const res = await closeTab(tabId, { onlyIf: stillIdle });
        if (res?.closed !== false) closed.push(tabId);
      } catch {
        /* tab may already be closed */
      }
    }
  }
  return closed;
}

/** Agent tabs "Close agent tabs" may close: never a tab the user shared or one in a handoff. */
export function selectAgentTabsToClose({ agentTabs, lentTabs = new Set(), isTabInHandoff = () => false }) {
  return [...agentTabs].filter((tabId) => !lentTabs.has(tabId) && !isTabInHandoff(tabId));
}

/**
 * Stateful tab-cleanup coordinator tracking `lastUsedAt`, `keepOpenTabs`, safe closes,
 * idle sweeps, session persistence across SW restarts, and uniform `onRemoved` / `onReplaced` purging.
 */
export function createTabCleanup({
  chrome: chromeApi = globalThis.chrome,
  agentTabs,
  lentTabs,
  getSettings = () => ({ idleCleanupMinutes: 30, muteAgentTabs: false }),
  isTabInHandoff = () => false,
  isTabBusy = () => false,
  beforeUngroup,
  afterUngroup,
  onCloseTab,
  onPurgeTab,
} = {}) {
  const lastUsedAt = new Map();
  const keepOpenTabs = new Set();
  const agentTabRecords = new Map();
  const purgedBeforeRestore = new Set();
  const keepOpenBeforeRestore = new Map();
  let restored = false;

  let persistTail = Promise.resolve();
  function enqueuePersist(fn) {
    const next = persistTail.then(fn, fn);
    persistTail = next.catch(() => {});
    return next;
  }

  function fingerprintOf(tab) {
    if (!tab || typeof tab.id !== "number" || typeof tab.url !== "string" || typeof tab.windowId !== "number") return null;
    return {
      tabId: tab.id,
      url: tab.url,
      title: typeof tab.title === "string" ? tab.title : "",
      windowId: tab.windowId,
      groupId: typeof tab.groupId === "number" ? tab.groupId : TAB_GROUP_ID_NONE,
    };
  }

  function sameFingerprint(a, b) {
    return a.tabId === b.tabId && a.url === b.url && a.title === b.title && a.windowId === b.windowId && a.groupId === b.groupId;
  }

  function parseStoredRecord(raw) {
    if (!raw || typeof raw !== "object") return null;
    const tabId = Number(raw.tabId);
    if (!Number.isInteger(tabId) || typeof raw.url !== "string" || typeof raw.title !== "string") return null;
    if (typeof raw.windowId !== "number" || typeof raw.groupId !== "number") return null;
    return { tabId, url: raw.url, title: raw.title, windowId: raw.windowId, groupId: raw.groupId, keepOpen: raw.keepOpen === true };
  }

  function writeRecordsNow() {
    const storage = chromeApi?.storage?.local;
    if (!storage || typeof storage.set !== "function") return Promise.resolve();
    // Build the payload when the queued write executes, not when it is queued, so a
    // takeover/purge that lands in between always wins over an earlier queued snapshot.
    return enqueuePersist(async () => {
      const payload = [...agentTabRecords.values()]
        .filter((rec) => !agentTabs || agentTabs.has(rec.tabId))
        .map((rec) => ({ ...rec }));
      try {
        await storage.set({ [AGENT_TAB_RECORDS_STORAGE_KEY]: payload });
      } catch {
        /* ignore storage errors */
      }
    });
  }

  async function persistRecords() {
    await stateReady;
    return writeRecordsNow();
  }

  // Record (or refresh) the live fingerprint of an agent tab we just opened, adopted, or saw
  // update. While this worker lives, every navigation/group/window change refreshes the
  // record, so the last persisted fingerprint is the tab's state right before any reload.
  async function syncAgentTabFingerprint(tabId, snapshot) {
    if (typeof tabId !== "number") return false;
    await stateReady;
    if (agentTabs && !agentTabs.has(tabId)) return false;
    const trusted =
      snapshot &&
      snapshot.id === tabId &&
      typeof snapshot.url === "string" &&
      typeof snapshot.title === "string" &&
      typeof snapshot.windowId === "number" &&
      typeof snapshot.groupId === "number";
    const tab = trusted ? snapshot : await chromeApi.tabs?.get?.(tabId).catch(() => null);
    const fp = fingerprintOf(tab);
    if (!fp || fp.tabId !== tabId || tab.pinned === true) return false;
    // Re-check after the fetch: a takeover (claim) or purge that landed while we waited wins.
    if (agentTabs && !agentTabs.has(tabId)) return false;
    if (purgedBeforeRestore.has(tabId)) return false;
    const rec = { ...fp, keepOpen: keepOpenTabs.has(tabId) };
    const existing = agentTabRecords.get(tabId);
    if (existing && sameFingerprint(existing, fp) && existing.keepOpen === rec.keepOpen) return false;
    agentTabRecords.set(tabId, rec);
    persistRecords().catch(() => {});
    return true;
  }

  async function restoreState(now = Date.now()) {
    const storage = chromeApi?.storage?.session;
    if (!storage || typeof storage.get !== "function") {
      restored = true;
      return;
    }
    try {
      const stored = (await storage.get(TAB_STATE_STORAGE_KEYS)) || {};
      let storedRecords = [];
      try {
        const localStored = (await chromeApi?.storage?.local?.get?.([AGENT_TAB_RECORDS_STORAGE_KEY])) || {};
        storedRecords = Array.isArray(localStored[AGENT_TAB_RECORDS_STORAGE_KEY]) ? localStored[AGENT_TAB_RECORDS_STORAGE_KEY] : [];
      } catch {
        /* durable records are best-effort; session restore below still applies */
      }
      const recordById = new Map();
      for (const raw of storedRecords) {
        const rec = parseStoredRecord(raw);
        if (rec && !purgedBeforeRestore.has(rec.tabId) && keepOpenBeforeRestore.get(rec.tabId) !== false) {
          recordById.set(rec.tabId, rec);
        }
      }
      for (const raw of stored.lentTabs || []) {
        const id = Number(raw);
        if (Number.isInteger(id) && !purgedBeforeRestore.has(id)) lentTabs?.add(id);
      }
      const sessionAgentIds = new Set();
      for (const raw of stored.agentTabs || []) {
        const id = Number(raw);
        if (Number.isInteger(id) && !purgedBeforeRestore.has(id)) sessionAgentIds.add(id);
      }
      // Same-run session state (survives a worker restart, wiped by an extension reload and by
      // a browser restart) is authoritative when present: live same-session ownership wins over
      // durable records, so a record for a tab the session does not list is a stale leftover and
      // is dropped, never resurrected. Only when no session state survives (post-reload or
      // post-browser-restart) do durable records decide, and then fail-closed: the live tab,
      // its window and its group must still exist in this browser run and match exactly.
      const sessionPresent = TAB_STATE_STORAGE_KEYS.some((k) => k in stored);
      let recordsDirty = recordById.size !== storedRecords.length;
      const liveCache = new Map();
      const liveTab = async (id) => {
        if (!liveCache.has(id)) liveCache.set(id, await chromeApi.tabs?.get?.(id).catch(() => null));
        return liveCache.get(id);
      };
      const recordValidates = async (rec) => {
        const live = await liveTab(rec.tabId);
        const fp = fingerprintOf(live);
        if (!fp || live.pinned === true || !sameFingerprint(rec, fp)) return false;
        // Current-run proof: window (and group, when grouped and the API exists) must be live now.
        if (typeof chromeApi.windows?.get !== "function") return false;
        if ((await chromeApi.windows.get(rec.windowId).catch(() => null)) === null) return false;
        if (rec.groupId !== TAB_GROUP_ID_NONE && typeof chromeApi.tabGroups?.get === "function") {
          const group = await chromeApi.tabGroups.get(rec.groupId).catch(() => null);
          if (!group || group.windowId !== rec.windowId) return false;
        }
        return true;
      };
      if (sessionPresent) {
        for (const id of recordById.keys()) {
          if (!sessionAgentIds.has(id)) recordsDirty = true;
        }
        for (const id of sessionAgentIds) {
          if (purgedBeforeRestore.has(id)) continue;
          const live = await liveTab(id);
          if (live?.pinned === true) {
            if (recordById.has(id)) recordsDirty = true; // user pinned = claimed; record dies with it
            continue;
          }
          // Session wins even when the live tab is momentarily gone (startup tab replacement
          // still needs this id so onReplaced can transfer ownership to the added tab).
          agentTabs?.add(id);
          const rec = recordById.get(id);
          if (rec) {
            if ((await recordValidates(rec)) && !purgedBeforeRestore.has(id)) agentTabRecords.set(id, rec);
            else recordsDirty = true;
          }
        }
      } else {
        for (const id of recordById.keys()) {
          if (purgedBeforeRestore.has(id)) {
            recordsDirty = true;
            continue;
          }
          const rec = recordById.get(id);
          if (!(await recordValidates(rec)) || purgedBeforeRestore.has(id)) {
            recordsDirty = true;
            continue;
          }
          agentTabs?.add(id);
          agentTabRecords.set(id, rec);
        }
      }
      for (const raw of stored.keepOpenTabs || []) {
        const id = Number(raw);
        if (Number.isInteger(id) && !purgedBeforeRestore.has(id) && !keepOpenBeforeRestore.has(id)) {
          keepOpenTabs.add(id);
        }
      }
      for (const rec of agentTabRecords.values()) {
        if (rec.keepOpen && !keepOpenBeforeRestore.has(rec.tabId)) keepOpenTabs.add(rec.tabId);
        const wantKeepOpen = keepOpenTabs.has(rec.tabId);
        if (rec.keepOpen !== wantKeepOpen) {
          rec.keepOpen = wantKeepOpen;
          recordsDirty = true;
        }
      }
      if (recordsDirty) await writeRecordsNow().catch(() => {});
      // Legacy session-only tabs get a durable record now, so the next reload finds one.
      for (const id of agentTabs || []) {
        if (!agentTabRecords.has(id)) syncAgentTabFingerprint(id).catch(() => {});
      }
      if (stored.agentTabLastUsed && typeof stored.agentTabLastUsed === "object") {
        for (const [rawId, rawTs] of Object.entries(stored.agentTabLastUsed)) {
          const id = Number(rawId);
          const ts = Number(rawTs);
          if (Number.isInteger(id) && Number.isFinite(ts) && !purgedBeforeRestore.has(id)) {
            const cur = lastUsedAt.get(id);
            if (cur === undefined || ts > cur) lastUsedAt.set(id, ts);
          }
        }
      }
      for (const id of agentTabs || []) {
        if (!lastUsedAt.has(id)) {
          lastUsedAt.set(id, now);
        }
      }
    } catch {
      /* ignore storage errors */
    } finally {
      restored = true;
      purgedBeforeRestore.clear();
      keepOpenBeforeRestore.clear();
    }
  }

  const stateReady = restoreState().catch(() => {});

  async function persistState() {
    await stateReady;
    const storage = chromeApi?.storage?.session;
    if (!storage || typeof storage.set !== "function") return;
    const lastUsedObj = {};
    for (const [id, ts] of lastUsedAt) {
      if (!agentTabs || agentTabs.has(id)) {
        lastUsedObj[String(id)] = ts;
      }
    }
    const payload = {
      lentTabs: lentTabs ? [...lentTabs] : [],
      agentTabs: agentTabs ? [...agentTabs] : [],
      agentTabLastUsed: lastUsedObj,
      keepOpenTabs: [...keepOpenTabs],
    };
    return enqueuePersist(async () => {
      try {
        await storage.set(payload);
      } catch {
        /* ignore storage errors */
      }
    });
  }

  function touchTab(tabId, now = Date.now()) {
    if (typeof tabId === "number") {
      lastUsedAt.set(tabId, now);
      if (!agentTabs || agentTabs.has(tabId)) {
        persistState().catch(() => {});
      }
    }
  }

  function markKeepOpen(tabId, keepOpen) {
    if (!restored) keepOpenBeforeRestore.set(tabId, Boolean(keepOpen));
    if (keepOpen) keepOpenTabs.add(tabId);
    else keepOpenTabs.delete(tabId);
    const rec = agentTabRecords.get(tabId);
    if (rec && rec.keepOpen !== Boolean(keepOpen)) {
      rec.keepOpen = Boolean(keepOpen);
      persistRecords().catch(() => {});
    }
    persistState().catch(() => {});
  }

  async function protect(tabId) {
    const settings = getSettings();
    await protectAgentTab(tabId, { mute: settings.muteAgentTabs === true }, chromeApi);
  }

  async function release(tabId) {
    if (!restored) {
      keepOpenBeforeRestore.set(tabId, false);
      purgedBeforeRestore.add(tabId);
    }
    keepOpenTabs.delete(tabId);
    lastUsedAt.delete(tabId);
    if (agentTabRecords.delete(tabId)) persistRecords().catch(() => {});
    persistState().catch(() => {});
    return releaseAgentTab(tabId, chromeApi);
  }

  async function closeSafely(tabId, { onlyIf } = {}) {
    return closeTabSafely(tabId, { beforeUngroup, afterUngroup, onlyIf }, chromeApi);
  }

  function purge(tabId) {
    if (!restored) purgedBeforeRestore.add(tabId);
    const hadLastUsed = lastUsedAt.delete(tabId);
    const hadKeepOpen = keepOpenTabs.delete(tabId);
    const wasAgent = agentTabs?.delete(tabId) ?? false;
    const wasLent = lentTabs?.delete(tabId) ?? false;
    const hadRecord = agentTabRecords.delete(tabId);
    if (hadLastUsed || hadKeepOpen || wasAgent || wasLent || hadRecord) {
      persistState().catch(() => {});
      if (hadRecord) persistRecords().catch(() => {});
    }
    onPurgeTab?.(tabId, { wasAgent, wasLent });
    return { wasAgent, wasLent };
  }

  function handleTabRemoved(tabId) {
    return purge(tabId);
  }

  function handleTabReplaced(_addedTabId, removedTabId) {
    return purge(removedTabId);
  }

  async function closeOne(tabId, opts) {
    if (onCloseTab) return onCloseTab(tabId, opts);
    const res = await closeSafely(tabId, opts);
    if (res.closed) purge(tabId);
    return res;
  }

  async function runIdleSweep(now = Date.now()) {
    await stateReady;
    const settings = getSettings();
    return sweepIdleAgentTabs({
      agentTabs,
      keepOpenTabs,
      lastUsedAt,
      idleCleanupMinutes: settings.idleCleanupMinutes,
      isTabInHandoff,
      isTabBusy,
      closeTab: closeOne,
      now,
    });
  }

  async function closeAllAgentTabs() {
    await stateReady;
    const closed = [];
    for (const tabId of selectAgentTabsToClose({ agentTabs, lentTabs, isTabInHandoff })) {
      const stillClosable = () => agentTabs.has(tabId) && !lentTabs?.has(tabId) && !isTabInHandoff(tabId);
      try {
        const res = await closeOne(tabId, { onlyIf: stillClosable });
        if (res?.closed !== false) closed.push(tabId);
      } catch {
        /* tab may already be closed */
      }
    }
    return closed;
  }

  return {
    lastUsedAt,
    keepOpenTabs,
    agentTabRecords,
    syncAgentTabFingerprint,
    stateReady,
    restoreState,
    persistState,
    touchTab,
    markKeepOpen,
    protect,
    release,
    closeSafely,
    purge,
    handleTabRemoved,
    handleTabReplaced,
    runIdleSweep,
    closeAllAgentTabs,
  };
}
