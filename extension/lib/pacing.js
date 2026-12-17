// Site pacing in the popup: the daemon's summary in, the user's decisions out (src/pacing.ts on the daemon side).

export const DECISIONS = ["approveFast", "denyFast", "setNatural", "clearWall", "approvePayment", "denyPayment"];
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
  const paymentRequests = list(s.paymentRequests)
    .map((r) => ({ host: host(r?.host), at: time(r?.at) }))
    .filter((r) => r.host && r.at)
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_REQUEST_CARDS);
  const payments = list(s.payments)
    .map((p) => ({ host: host(p?.host), until: time(p?.until) }))
    .filter((p) => p.host && p.until);
  return { requests, fast, careful, paymentRequests, payments };
}

function clockText(untilMs, nowMs, locale) {
  const until = new Date(untilMs);
  const sameDay = until.toDateString() === new Date(nowMs).toDateString();
  const clock = until.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  return sameDay ? clock : `${until.toLocaleDateString(locale, { month: "short", day: "numeric" })}, ${clock}`;
}

/** "Slowed until 3:40 PM", with the date when it is not today. */
export function slowedUntilText(untilMs, nowMs = Date.now(), locale = undefined) {
  return `Slowed until ${clockText(untilMs, nowMs, locale)}`;
}

/** What the popup draws: request cards for the Main view, non-default site rows for Settings. */
export function pacingView(summary, nowMs = Date.now(), locale = undefined) {
  const s = normalizePacingSummary(summary);
  const slowed = new Set(s.careful.map((c) => c.host));
  return {
    cards: [
      ...s.paymentRequests.map((r) => ({ host: r.host, text: `Agent asks: fill in payment details on ${r.host} (10 minutes)`, allow: "approvePayment", deny: "denyPayment" })),
      ...s.requests.map((r) => ({ host: r.host, text: `Agent asks: fast mode on ${r.host}`, allow: "approveFast", deny: "denyFast" })),
    ],
    rows: [
      ...s.payments
        .filter((p) => p.until > nowMs)
        .map((p) => ({ host: p.host, status: `Payment details allowed until ${clockText(p.until, nowMs, locale)}`, button: "Stop", action: "denyPayment" })),
      ...s.fast.filter((h) => !slowed.has(h)).map((h) => ({ host: h, status: "Fast", button: "Remove", action: "setNatural" })),
      ...s.careful.map((c) => ({ host: c.host, status: slowedUntilText(c.until, nowMs, locale), button: "Clear", action: "clearWall" })),
    ],
  };
}

/** Popup decisions count only from the extension's own popup page. The on-page card has its own check below. */
export function isPopupSender(sender, popupUrl) {
  const url = typeof sender?.url === "string" ? sender.url : "";
  return Boolean(popupUrl) && (url === popupUrl || url.startsWith(`${popupUrl}#`) || url.startsWith(`${popupUrl}?`));
}

/** The one content-script sender that may decide: the approval card in the tab's top frame, still on the site it names. */
export function isApprovalCardSender(sender, siteHost) {
  if (typeof sender?.tab?.id !== "number" || sender.frameId !== 0) return false;
  try {
    return new URL(sender.url).host === siteHost;
  } catch {
    return false;
  }
}

/** The decisions Auto makes for the user: every request still waiting. */
export function autoApprovals(summary) {
  const s = normalizePacingSummary(summary);
  return [
    ...s.paymentRequests.map((r) => ({ action: "approvePayment", host: r.host })),
    ...s.requests.map((r) => ({ action: "approveFast", host: r.host })),
  ];
}

// While an approval card is up, agent commands that could click, script or replace it are refused.
const CARD_BLOCKED_OPS = new Set(["cdp", "eval", "bc_call", "resolve_bc_node", "navigate", "reload"]);
export const blockedByApprovalCard = (op) => CARD_BLOCKED_OPS.has(op);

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
