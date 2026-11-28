// Site pacing in the popup: the daemon's summary in, the user's decisions out (src/pacing.ts on the daemon side).

export const DECISIONS = ["approveFast", "denyFast", "setNatural", "clearWall"];
export const MAX_REQUEST_CARDS = 3;
const HOST_RE = /^[a-z0-9.-]+(?::\d{1,5})?$/;

const host = (v) => (typeof v === "string" && HOST_RE.test(v) ? v : "");
// The background normalises the daemon's reply and the popup normalises it again, so both forms count.
const time = (v) => {
  const t = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) && t > 0 ? t : 0;
};

/** The summary the popup renders; anything malformed is dropped. Requests newest first, at most 3. */
export function normalizePacingSummary(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const list = (v) => (Array.isArray(v) ? v : []);
  const requests = list(s.requests)
    .map((r) => ({ host: host(r?.host), at: time(r?.at) }))
    .filter((r) => r.host && r.at)
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_REQUEST_CARDS);
  const fast = list(s.fast).map(host).filter(Boolean);
  const careful = list(s.careful)
    .map((c) => ({ host: host(c?.host), until: time(c?.until) }))
    .filter((c) => c.host && c.until);
  return { requests, fast, careful };
}

/** "Slowed until 3:40 PM", with the date when it is not today. */
export function slowedUntilText(untilMs, nowMs = Date.now(), locale = undefined) {
  const until = new Date(untilMs);
  const sameDay = until.toDateString() === new Date(nowMs).toDateString();
  const clock = until.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  return `Slowed until ${sameDay ? clock : `${until.toLocaleDateString(locale, { month: "short", day: "numeric" })}, ${clock}`}`;
}

/** What the popup draws: request cards for the Main view, non-default site rows for Settings. */
export function pacingView(summary, nowMs = Date.now(), locale = undefined) {
  const s = normalizePacingSummary(summary);
  const slowed = new Set(s.careful.map((c) => c.host));
  return {
    cards: s.requests.map((r) => ({ host: r.host, text: `Agent asks: fast mode on ${r.host}` })),
    rows: [
      ...s.fast.filter((h) => !slowed.has(h)).map((h) => ({ host: h, status: "Fast", button: "Remove", action: "setNatural" })),
      ...s.careful.map((c) => ({ host: c.host, status: slowedUntilText(c.until, nowMs, locale), button: "Clear", action: "clearWall" })),
    ],
  };
}

/** Decisions count only from the extension's own popup page, never from a content script in a tab. */
export function isPopupSender(sender, popupUrl) {
  const url = typeof sender?.url === "string" ? sender.url : "";
  return Boolean(popupUrl) && (url === popupUrl || url.startsWith(`${popupUrl}#`) || url.startsWith(`${popupUrl}?`));
}

/**
 * One request/reply exchange per call over the relay: `send(obj)` puts a frame on the socket and returns
 * false when no daemon is connected. `handle(msg)` takes the daemon's `pacing.summary` replies.
 */
export function createPacingClient({ send, timeoutMs = 2_000, onSummary = () => {} }) {
  let nextId = 1;
  const pending = new Map();
  return {
    request(action, siteHost) {
      if (action !== "summary" && !(DECISIONS.includes(action) && host(siteHost))) return Promise.resolve(null);
      const id = nextId++;
      const msg = { type: "pacing", id, action, ...(action === "summary" ? {} : { host: siteHost }) };
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve(null);
        }, timeoutMs);
        pending.set(id, (summary) => {
          clearTimeout(timer);
          resolve(summary);
        });
        if (!send(msg)) {
          clearTimeout(timer);
          pending.delete(id);
          resolve(null);
        }
      });
    },
    // Replies carry the request's id; the daemon also pushes a summary without one whenever pacing changes.
    handle(msg) {
      if (msg?.type !== "pacing.summary") return false;
      const summary = msg.ok === true ? normalizePacingSummary(msg.summary) : null;
      if (summary) onSummary(summary);
      const done = pending.get(msg.id);
      if (done) {
        pending.delete(msg.id);
        done(summary);
      }
      return true;
    },
  };
}
