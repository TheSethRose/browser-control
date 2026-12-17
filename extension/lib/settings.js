export const GROUP_COLORS = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];
export const GROUP_NAME_MAX = 40;
export const PROFILE_NAME_MAX = 40;

export const DEFAULT_SETTINGS = {
  approvals: "ask", // "ask" | "auto": who answers payment and fast-mode requests
  profileName: "", // shown by `extension browsers`; empty = none
  tabGroupMode: "shared", // "shared" | "none"
  groupName: "Agents",
  groupColor: "blue",
  autoCollapse: true,
  idleCleanupMinutes: 30, // 0 = Never
  muteAgentTabs: false,
  returnToTab: true, // after a handoff, go back to the tab the user was on
};

export const SETTINGS_KEYS = Object.keys(DEFAULT_SETTINGS);

/** `Research · 3` -> `Research`. */
export function stripGroupCount(title) {
  return String(title ?? "").replace(/\s*·\s*\d+\s*$/, "").trim();
}

export function normalizeGroupName(raw) {
  const name = stripGroupCount(raw).slice(0, GROUP_NAME_MAX).trim();
  return name || DEFAULT_SETTINGS.groupName;
}

/** Same rules as `cleanProfileName` in src/backends/extension.ts. */
export function normalizeProfileName(raw) {
  if (typeof raw !== "string") return "";
  const clean = raw.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "").trim();
  return [...clean].slice(0, PROFILE_NAME_MAX).join("").trim();
}

export function normalizeSettings(raw = {}) {
  const approvals = raw.approvals === "auto" ? "auto" : "ask";
  const profileName = normalizeProfileName(raw.profileName);
  const tabGroupMode = raw.tabGroupMode === "none" ? "none" : "shared";
  const groupName = normalizeGroupName(raw.groupName);
  const groupColor = GROUP_COLORS.includes(raw.groupColor) ? raw.groupColor : DEFAULT_SETTINGS.groupColor;
  const autoCollapse = raw.autoCollapse !== false;
  const rawIdle = raw.idleCleanupMinutes;
  const idleCleanupMinutes =
    rawIdle === 0 || rawIdle === "0" || rawIdle === "never" || rawIdle === null
      ? 0
      : Number.isFinite(Number(rawIdle)) && Number(rawIdle) > 0
        ? Number(rawIdle)
        : DEFAULT_SETTINGS.idleCleanupMinutes;
  const muteAgentTabs = raw.muteAgentTabs === true;
  const returnToTab = raw.returnToTab !== false;
  return { approvals, profileName, tabGroupMode, groupName, groupColor, autoCollapse, idleCleanupMinutes, muteAgentTabs, returnToTab };
}
