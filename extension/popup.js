const handoffBox = document.getElementById("handoffBox");
const handoffMsg = document.getElementById("handoffMsg");
const handoffDoneBtn = document.getElementById("handoffDoneBtn");
const noticeEl = document.getElementById("notice");
const noticeText = document.getElementById("noticeText");
const reloadBtn = document.getElementById("reloadBtn");
const settingsLink = document.getElementById("settingsLink");

let activeHandoffTabId = null;
let activeHandoffId;

async function refresh() {
  const s = await chrome.runtime.sendMessage({ type: "status" });
  const handoffs = Array.isArray(s.handoffs) ? s.handoffs : [];
  const handoff = handoffs.find((h) => h.tabId === s.activeTabId) || handoffs[0] || null;
  activeHandoffTabId = handoff ? handoff.tabId : null;
  activeHandoffId = handoff?.handoffId;
  handoffMsg.textContent = handoff?.message || "Complete this step, then click Continue.";
  handoffBox.hidden = !handoff;

  const notice = s.notice || { kind: "none" };
  noticeEl.hidden = notice.kind !== "fault";
  noticeText.textContent = notice.text || "";
  reloadBtn.hidden = notice.action !== "reload";
}

handoffDoneBtn.addEventListener("click", async () => {
  if (typeof activeHandoffTabId !== "number" || typeof activeHandoffId !== "string") return;
  await chrome.runtime.sendMessage({ type: "completeHandoff", tabId: activeHandoffTabId, handoffId: activeHandoffId });
  await refresh();
  if (handoffBox.hidden && noticeEl.hidden) window.close();
});

reloadBtn.addEventListener("click", () => chrome.runtime.reload());

settingsLink.addEventListener("click", (ev) => {
  ev.preventDefault();
  chrome.runtime.openOptionsPage();
  window.close();
});

refresh();
