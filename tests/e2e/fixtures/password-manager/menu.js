document.getElementById("entry").addEventListener("click", async (ev) => {
  if (!ev.isTrusted) return;
  const tab = await chrome.tabs.getCurrent();
  chrome.tabs.sendMessage(tab.id, { type: "fill" });
});
