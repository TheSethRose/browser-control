// E2E only. The tab-ownership-reload section finds this worker by manifest name and
// evaluates chrome.management.setEnabled(<Browser Control id>, false|true) inside it.
// A listener is registered so Chrome keeps this worker discoverable as a SW target.
chrome.runtime.onMessage.addListener(() => true);
