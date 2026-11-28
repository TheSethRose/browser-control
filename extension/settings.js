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
const main = document.querySelector("main");
const pairing = $("pairing");
const swatches = $("swatches");
const idleCleanup = $("idleCleanup");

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

async function refresh() {
  const s = await chrome.runtime.sendMessage({ type: "status" });
  const notice = s.notice || { kind: "none" };
  $("connected").hidden = notice.kind !== "connected";
  $("notice").hidden = notice.kind !== "fault";
  $("noticeText").textContent = notice.text || "";
  $("reloadBtn").hidden = notice.action !== "reload";
  $("setupCmd").hidden = s.hasToken;
  if (!s.hasToken && pairing.previousElementSibling !== $("notice")) $("notice").after(pairing);
  else if (s.hasToken && main.lastElementChild !== pairing) main.appendChild(pairing);

  $("modeAll").setAttribute("aria-pressed", String(s.mode === "all"));
  $("modeLent").setAttribute("aria-pressed", String(s.mode === "lent"));
  setValue($("portInput"), String(s.port || 49222));

  const cfg = s.settings || {};
  $("groupTabs").checked = cfg.tabGroupMode !== "none";
  setValue($("groupName"), cfg.groupName || "Agents");
  for (const input of swatches.querySelectorAll("input")) input.checked = input.value === (cfg.groupColor || "blue");
  $("autoCollapse").checked = cfg.autoCollapse !== false;
  setIdleSelectValue(cfg.idleCleanupMinutes ?? 30);
  $("muteAgentTabs").checked = cfg.muteAgentTabs === true;
}

async function send(msg) {
  await chrome.runtime.sendMessage(msg);
  await refresh();
}

function saveSettings(patch) {
  return send({ type: "setSettings", settings: patch });
}

$("modeAll").addEventListener("click", () => send({ type: "setMode", mode: "all" }));
$("modeLent").addEventListener("click", () => send({ type: "setMode", mode: "lent" }));
$("groupTabs").addEventListener("change", (ev) => saveSettings({ tabGroupMode: ev.target.checked ? "shared" : "none" }));
$("groupName").addEventListener("change", (ev) => saveSettings({ groupName: ev.target.value }));
$("autoCollapse").addEventListener("change", (ev) => saveSettings({ autoCollapse: ev.target.checked }));
idleCleanup.addEventListener("change", () => saveSettings({ idleCleanupMinutes: Number(idleCleanup.value) }));
$("muteAgentTabs").addEventListener("change", (ev) => saveSettings({ muteAgentTabs: ev.target.checked }));
$("closeTabsBtn").addEventListener("click", () => send({ type: "closeAgentTabs" }));
$("detachBtn").addEventListener("click", () => send({ type: "detachAll" }));
$("reconnectBtn").addEventListener("click", () => send({ type: "reconnect" }));
$("reloadBtn").addEventListener("click", () => chrome.runtime.reload());
$("pairBtn").addEventListener("click", async () => {
  const token = $("tokenInput");
  await send({ type: "pair", port: Number($("portInput").value) || 49222, token: token.value.trim() });
  token.value = "";
});

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === "local") refresh();
});
setInterval(refresh, 2000);
refresh();
