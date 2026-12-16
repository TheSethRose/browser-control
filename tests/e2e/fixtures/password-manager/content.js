// Stand-in for a password manager's inline menu, written from scratch to behave like Bitwarden's:
// a manual popover with a random tag name, a closed shadow root and the extension's own iframe, placed in
// the field's modal dialog or in <body>. It goes back on top 100 ms after another popover opens, and gives
// up for good when that happens too often, because it then treats the page as hostile.
(() => {
  const MAX_REFRESHES = 6;
  const WINDOW_MS = 5000;
  const fields = () => ["username", "password"].map((id) => document.getElementById(id));
  const report = (key, value) => (document.documentElement.dataset[key] = String(value));

  const menu = document.createElement(`pm-${Math.random().toString(36).slice(2)}`);
  menu.setAttribute("popover", "manual");
  const frame = document.createElement("iframe");
  frame.src = chrome.runtime.getURL("menu.html");
  frame.tabIndex = -1;
  frame.style.cssText = "all: initial; display: block; width: 100%; height: 100%; border: 0";
  menu.attachShadow({ mode: "closed" }).append(frame);

  let disabled = false;
  let total = 0;
  let windowStart = 0;
  let windowCount = 0;

  function refresh() {
    if (disabled || !menu.isConnected || !document.querySelector(":modal, [popover]:popover-open")) return;
    menu.hidePopover();
    menu.showPopover();
    report("pmRefreshes", ++total);
    if (Date.now() - windowStart > WINDOW_MS) {
      windowStart = Date.now();
      windowCount = 0;
    }
    if (++windowCount > MAX_REFRESHES) {
      disabled = true;
      menu.remove();
      report("pmGaveUp", true);
    }
  }

  const watched = new WeakSet();
  function watch(el) {
    if (el === menu) return;
    if (!watched.has(el)) {
      watched.add(el);
      el.addEventListener("toggle", (ev) => ev.newState === "open" && setTimeout(refresh, 100));
    }
    refresh();
  }
  new MutationObserver((mutations) => {
    for (const { addedNodes } of mutations) {
      for (const node of addedNodes) if (node.nodeType === 1 && node.matches("[popover], dialog")) watch(node);
    }
  }).observe(document, { childList: true, subtree: true });

  for (const field of fields()) {
    const open = () => {
      if (disabled) return;
      const r = field.getBoundingClientRect();
      menu.style.cssText = `all: initial; position: fixed; display: block; z-index: 2147483647; left: ${r.left}px; top: ${r.bottom}px; width: ${r.width}px; height: 170px`;
      if (menu.isConnected) return;
      (field.closest("dialog:modal") ?? document.body).append(menu);
      menu.showPopover();
    };
    field.addEventListener("focus", open);
    // A dialog can focus the field before this script runs, so a click then fires no focus event.
    field.addEventListener("click", open);
    field.addEventListener("blur", () =>
      setTimeout(() => {
        if (![...fields(), menu].includes(document.activeElement)) menu.remove();
      }, 50),
    );
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type !== "fill") return;
    const [username, password] = fields();
    for (const [field, value] of [[username, "e2e-user"], [password, "e2e-made-up-pass"]]) {
      field.focus();
      field.value = value;
      for (const type of ["input", "change"]) field.dispatchEvent(new Event(type, { bubbles: true }));
    }
    menu.remove();
  });
})();
