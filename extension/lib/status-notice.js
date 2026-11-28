// Close codes the relay sends (src/backends/extension.ts) and the extension uses itself.
export const CLOSE_VERSION_MISMATCH = 4003;
export const CLOSE_AUTH_REFUSED = 4006;

/** Map a relay socket close to a fault the user must act on, or "" for none. */
export function closeFault(code, reason = "") {
  if (code === CLOSE_VERSION_MISMATCH) return "version";
  if (code === CLOSE_AUTH_REFUSED && /auth refused|invalid relay proof/i.test(String(reason))) return "auth";
  return "";
}

/**
 * What the status card shows. Idle (paired, no relay running) is calm grey "Ready", never a fault.
 * Returns { kind: "fault", text, action } | { kind: "connected" | "idle", text, detail }.
 */
export function statusNotice({ connected = false, hasToken = false, fault = "" } = {}) {
  if (!hasToken) return { kind: "fault", text: "Not paired", action: "pair" };
  if (connected) return { kind: "connected", text: "Connected", detail: "Browser relay is active" };
  if (fault === "version") return { kind: "fault", text: "Reload needed", action: "reload" };
  if (fault === "auth") return { kind: "fault", text: "Pairing rejected", action: "pair" };
  return { kind: "idle", text: "Ready", detail: "Starts when an agent runs a command" };
}

/** The agent tab "View tabs" jumps to: the current window first, then tab-strip order. */
export function firstAgentTab(tabs, isAgentTab, preferWindowId) {
  const rank = (t) => (t.windowId === preferWindowId ? 0 : 1);
  return (
    tabs
      .filter((t) => typeof t?.id === "number" && isAgentTab(t.id))
      .sort((a, b) => rank(a) - rank(b) || (a.windowId ?? 0) - (b.windowId ?? 0) || (a.index ?? 0) - (b.index ?? 0))[0] ?? null
  );
}
