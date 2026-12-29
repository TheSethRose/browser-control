// External script (MV3 extension-page CSP blocks inline scripts). Messaging the worker
// wakes an idle-terminated MV3 service worker so the test can find it as a CDP target.
chrome.runtime.sendMessage("bc-e2e-wake").catch(() => {});
