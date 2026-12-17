import { pacingView } from "./lib/pacing.js";
import { GROUP_COLORS } from "./lib/settings.js";

const SWATCH_CSS = {
  grey: "#5f6368",
  blue: "#1a73e8",
  red: "#d93025",
  yellow: "#f9ab00",
  green: "#188038",
  pink: "#d01884",
  purple: "#a142f4",
  cyan: "#007b83",
  orange: "#fa903e",
};

const $ = (id) => document.getElementById(id);
const views = { main: $("viewMain"), settings: $("viewSettings"), connection: $("viewConnection") };
const swatches = $("swatches");
const idleCleanup = $("idleCleanup");
const tokenInput = $("tokenInput");

let current = "main";
let connectionReturn = "main";
let last = {};
// Set when opened as a full tab (Options); undefined inside the toolbar popup.
const ownTab = await chrome.tabs.getCurrent?.().catch(() => undefined);

function show(name, { focus = true } = {}) {
  if (name === current) return;
  if (name === "connection") connectionReturn = current;
  views[current].hidden = true;
  views[name].hidden = false;
  current = name;
  views[name].querySelector(".status-slot")?.append($("status"));
  renderStatus(last.notice);
  if (focus) views[name].querySelector("button")?.focus({ preventScroll: true });
}

for (const color of GROUP_COLORS) {
  const input = document.createElement("input");
  input.type = "radio";
  input.name = "groupColor";
  input.value = color;
  input.title = color;
  input.setAttribute("aria-label", color);
  input.style.setProperty("--c", SWATCH_CSS[color]);
  input.addEventListener("change", () => saveSettings({ groupColor: color }));
  swatches.appendChild(input);
}

function setValue(el, value) {
  if (document.activeElement !== el) el.value = value;
}

function setIdleSelectValue(minutes) {
  const val = String(minutes === 0 ? 0 : minutes || 30);
  if (![...idleCleanup.options].some((o) => o.value === val)) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = `${val} min`;
    idleCleanup.appendChild(opt);
  }
  idleCleanup.value = val;
}

function renderStatus(notice = { kind: "none" }) {
  const dot = notice.kind === "connected" ? "ok" : notice.kind === "fault" ? "fault" : "";
  $("statusDot").className = `dot ${dot}`;
  $("statusText").textContent = notice.text || "Ready";
  $("statusDetail").textContent = notice.detail || "";
  $("statusDetail").hidden = !notice.detail;
  $("reloadBtn").hidden = notice.action !== "reload";
  $("pairLink").hidden = notice.action !== "pair" || current === "connection";
}

function renderMain(s) {
  const handoffs = Array.isArray(s.handoffs) ? s.handoffs : [];
  const handoff = handoffs.find((h) => h.tabId === s.activeTabId) || handoffs[0] || null;
  $("handoffMsg").textContent = handoff?.message || "Complete this step, then click Continue.";
  $("handoffBox").hidden = !handoff;

  const lent = s.mode === "lent";
  $("modeAll").setAttribute("aria-pressed", String(!lent));
  $("modeLent").setAttribute("aria-pressed", String(lent));
  $("accessHint").textContent = lent
    ? "Agents can access only tabs you explicitly share."
    : "Agents can access every open tab.";
  $("lendBtn").hidden = !lent || typeof s.activeTabId !== "number" || s.activeTabId === ownTab?.id;
  $("lendBtn").textContent = s.activeTabLent ? "Stop sharing this tab" : "Share this tab";

  const cfg = s.settings || {};
  const count = Number(s.agentTabCount) || 0;
  $("groupDot").style.background = SWATCH_CSS[cfg.groupColor] || SWATCH_CSS.blue;
  $("groupLabel").textContent = cfg.groupName || "Agents";
  $("tabCount").textContent = count === 0 ? "No open tabs" : `${count} open tab${count === 1 ? "" : "s"}`;
  $("viewTabsBtn").hidden = count === 0;
  $("closeTabsBtn").disabled = count === 0;
}

function renderSettings(cfg = {}) {
  setValue($("profileName"), cfg.profileName || "");
  const grouped = cfg.tabGroupMode !== "none";
  $("groupTabs").checked = grouped;
  setValue($("groupName"), cfg.groupName || "Agents");
  for (const input of swatches.querySelectorAll("input")) input.checked = input.value === (cfg.groupColor || "blue");
  $("autoCollapse").checked = cfg.autoCollapse !== false;
  for (const row of document.querySelectorAll(".row.grouped")) {
    row.classList.toggle("off", !grouped);
    for (const el of row.querySelectorAll("input")) el.disabled = !grouped;
  }
  $("approvals").value = cfg.approvals === "auto" ? "auto" : "ask";
  setIdleSelectValue(cfg.idleCleanupMinutes ?? 30);
  $("muteAgentTabs").checked = cfg.muteAgentTabs === true;
  $("returnToTab").checked = cfg.returnToTab !== false;
}

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function decisionButton(label, className, action, host) {
  const btn = node("button", className, label);
  btn.addEventListener("click", () => decidePacing(action, host));
  return btn;
}

let pacingKey = "";
function renderPacing(summary) {
  const key = JSON.stringify(summary ?? null);
  if (key === pacingKey) return;
  pacingKey = key;
  const view = pacingView(summary);
  $("pacingRequests").replaceChildren(
    ...view.cards.map((c) => {
      const card = node("div", "card");
      const actions = node("div", "actions");
      actions.append(decisionButton("Allow", "primary", c.allow, c.host), decisionButton("Deny", "", c.deny, c.host));
      card.append(node("div", "grow title host", c.text), actions);
      return card;
    }),
  );
  $("pacingRequests").hidden = view.cards.length === 0;
  $("pacingRows").replaceChildren(
    ...view.rows.map((r) => {
      const row = node("div", "row");
      const text = node("div", "grow");
      text.append(node("div", "host", r.host), node("p", "sub", r.status));
      row.append(text, decisionButton(r.button, "link", r.action, r.host));
      return row;
    }),
  );
  $("pacingSection").hidden = view.rows.length === 0;
}

async function refreshPacing() {
  const res = await chrome.runtime.sendMessage({ type: "pacing", action: "summary" }).catch(() => null);
  renderPacing(res?.summary ?? null);
}

async function decidePacing(action, host) {
  const res = await chrome.runtime.sendMessage({ type: "pacing", action, host }).catch(() => null);
  if (res?.summary) renderPacing(res.summary);
  else await refreshPacing();
}

async function refresh() {
  const s = await chrome.runtime.sendMessage({ type: "status" });
  last = s || {};
  renderStatus(last.notice);
  renderMain(last);
  renderSettings(last.settings);
  $("setupCmd").hidden = Boolean(last.hasToken);
  setValue($("portInput"), String(last.port || 49222));
  refreshPacing();
  return last;
}

async function send(msg) {
  const res = await chrome.runtime.sendMessage(msg);
  await refresh();
  return res;
}

function saveSettings(patch) {
  return send({ type: "setSettings", settings: patch });
}

$("toSettings").addEventListener("click", () => show("settings"));
$("toConnection").addEventListener("click", () => show("connection"));
$("toConnection2").addEventListener("click", () => show("connection"));
$("pairLink").addEventListener("click", () => show("connection"));
views.settings.querySelector(".back").addEventListener("click", () => show("main"));
views.connection.querySelector(".back").addEventListener("click", () => show(connectionReturn));

$("handoffDoneBtn").addEventListener("click", async () => {
  const handoffs = Array.isArray(last.handoffs) ? last.handoffs : [];
  const handoff = handoffs.find((h) => h.tabId === last.activeTabId) || handoffs[0];
  if (typeof handoff?.tabId !== "number" || typeof handoff.handoffId !== "string") return;
  await send({ type: "completeHandoff", tabId: handoff.tabId, handoffId: handoff.handoffId });
  if (!ownTab && $("handoffBox").hidden && last.notice?.kind !== "fault") window.close();
});
$("reloadBtn").addEventListener("click", () => chrome.runtime.reload());

$("modeAll").addEventListener("click", () => send({ type: "setMode", mode: "all" }));
$("modeLent").addEventListener("click", () => send({ type: "setMode", mode: "lent" }));
$("lendBtn").addEventListener("click", () => {
  if (typeof last.activeTabId === "number") send({ type: "toggleLend", tabId: last.activeTabId });
});
$("viewTabsBtn").addEventListener("click", async () => {
  const res = await send({ type: "viewAgentTabs" });
  if (!ownTab && typeof res?.tabId === "number") window.close();
});
$("closeTabsBtn").addEventListener("click", () => send({ type: "closeAgentTabs" }));

$("profileName").addEventListener("change", (ev) => saveSettings({ profileName: ev.target.value }));
$("groupTabs").addEventListener("change", (ev) => saveSettings({ tabGroupMode: ev.target.checked ? "shared" : "none" }));
$("groupName").addEventListener("change", (ev) => saveSettings({ groupName: ev.target.value }));
$("autoCollapse").addEventListener("change", (ev) => saveSettings({ autoCollapse: ev.target.checked }));
idleCleanup.addEventListener("change", () => saveSettings({ idleCleanupMinutes: Number(idleCleanup.value) }));
$("approvals").addEventListener("change", (ev) => saveSettings({ approvals: ev.target.value }));
$("muteAgentTabs").addEventListener("change", (ev) => saveSettings({ muteAgentTabs: ev.target.checked }));
$("returnToTab").addEventListener("change", (ev) => saveSettings({ returnToTab: ev.target.checked }));

$("eyeBtn").addEventListener("click", (ev) => {
  const reveal = tokenInput.type === "password";
  tokenInput.type = reveal ? "text" : "password";
  const label = reveal ? "Hide token" : "Show token";
  ev.currentTarget.setAttribute("aria-pressed", String(reveal));
  ev.currentTarget.setAttribute("aria-label", label);
  ev.currentTarget.title = label;
});
$("pairBtn").addEventListener("click", async () => {
  await send({ type: "pair", port: Number($("portInput").value) || 49222, token: tokenInput.value.trim() });
  tokenInput.value = "";
});
$("reconnectBtn").addEventListener("click", () => send({ type: "reconnect" }));
$("detachBtn").addEventListener("click", () => send({ type: "detachAll" }));

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === "local") refresh();
});
setInterval(refresh, 2000);

const first = await refresh();
const unpaired = !first.hasToken && first.notice?.kind === "fault";
if (unpaired || location.hash === "#connection") show("connection", { focus: false });
