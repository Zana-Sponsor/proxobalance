// The log of balance credits and debits that failed (table ex_balance_failures, panel → «هەڵەکانی باڵانس»).
// A failed database call rolls back everything it wrote, so the server records the failure afterwards.
import { rpc } from './security.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = value => typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
const iqd = value => {
  const n = typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const line = (value, max) => value == null || typeof value === 'object' ? null
  : String(value).replace(/\s+/g, ' ').trim().slice(0, max) || null;

// Which panel actions move a customer's balance, in which direction, and what they say about it.
const MANUAL = { add: ['manual_add', 'credit'], refund: ['manual_refund', 'credit'], deduct: ['manual_deduct', 'debit'] };
// the part of an approved order that goes back to the balance
const returned = p => iqd(Number(p.expected_total) - Number(p.confirmed_payout_iqd));
const PANEL_ACTIONS = {
  balance_manual_adjust: p => Object.hasOwn(MANUAL, p.mode) ? {
    action: MANUAL[p.mode][0], direction: MANUAL[p.mode][1], amount: p.amount_iqd, user_id: p.user_id, order_code: p.order_code, note: p.note } : null,
  order_refund: p => ({ action: 'order_refund', direction: 'credit', amount: p.refund_iqd, order_id: p.order_id, note: p.reason }),
  balance_credit_refund: p => ({ action: 'order_full_refund', direction: 'credit', order_id: p.order_id, note: p.reason || p.failure_reason }),
  order_cancel_refund: p => ({ action: 'cancel_refund', direction: 'credit', order_id: p.order_id }),
  balance_credit_shortfall: p => ({ action: 'approved_refund', direction: 'credit', amount: p.amount_iqd, order_id: p.order_id, note: p.reason }),
  approve_order: p => returned(p) ? { action: 'approval_credit', direction: 'credit', amount: returned(p), order_id: p.order_id } : null,
  // approving with a refund goes through its own function; the panel reports it (balance_failure_report)
  approve_order_refund: p => ({ action: 'approval_credit', direction: 'credit', amount: returned(p), order_id: p.order_id, note: p.approval_refund_note }),
  order_update: p => iqd(p.fields?.amount) ? { action: 'amount_correction', order_id: p.order_id, new_amount: p.fields.amount, note: p.reason } : null,
  balance_cancel_payout: p => ({ action: 'payout_release', direction: 'credit', payout_id: p.payout_id, note: p.reason }),
  balance_abort_processing: p => ({ action: 'payout_release', direction: 'credit', payout_id: p.payout_id, note: p.reason }),
  balance_mark_payout_paid: p => ({ action: 'payout_paid', direction: 'debit', payout_id: p.payout_id, note: p.note })
};

// null: this panel action does not move a balance
export function panelAttempt(action, payload) {
  if (!Object.hasOwn(PANEL_ACTIONS, action) || !payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const attempt = PANEL_ACTIONS[action](payload);
  return attempt && { source: 'panel', request_key: payload.request_key, ...attempt };
}

// What the customer's own device may report when the server never saw the request, or the app spoke to the database directly.
const APP_ACTIONS = { balance_order: 'debit', payout_request: 'debit', payout_cancel: 'credit', order_cancel: 'credit' };
export function deviceAttempt(report) {
  if (!report || typeof report !== 'object' || !Object.hasOwn(APP_ACTIONS, report.action)) return null;
  return { source: 'app', action: report.action, direction: APP_ACTIONS[report.action], amount: report.amount_iqd, order_id: report.order_id,
    payout_id: report.payout_id, request_key: report.request_key, to_method: report.to_method, recipient: report.recipient,
    occurred_at: report.occurred_at, device_report: true, blocked: report.blocked === true };
}

// The database refuses with a code of its own: INSUFFICIENT_BALANCE, ORDER_NOT_FOUND, FIELD_INVALID:amount …
const RULE = /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)/;
const NO_ANSWER = /fetch failed|failed to fetch|load failed|network|timed? ?out|econn|socket|terminated|aborted/i;

/* Why it failed.
   problem: { status, code, message } as answered, db: the database's own error when there was one,
   network: no answer came, blocked: a form stopped it before anything was sent.
   outcome: refused — a rule said no; error — the system failed; unknown — no answer, so it may have happened. */
export function failureReason(problem) {
  const p = problem || {};
  // an error thrown as the database gave it has no HTTP status of its own
  const db = p.db && typeof p.db === 'object' ? p.db : !p.status && /^([0-9A-Z]{5}|PGRST\d+)$/.test(p.code) ? p : null;
  const raw = line(db?.message, 1800) || '';
  const dbCode = line(db?.code, 20);
  const status = Number.isInteger(p.status) && p.status >= 100 && p.status <= 599 ? p.status : null;
  const rule = RULE.exec(raw)?.[1] || null;
  const given = String(p.code || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 120);
  const resultLost = !db && /RESULT_(MISSING|UNKNOWN)$/.test(given);
  const unknown = p.network === true || resultLost || (!rule && !dbCode && NO_ANSWER.test(raw));
  const outcome = p.blocked === true ? 'refused' : unknown ? 'unknown' : status >= 500 || (db ? !rule : !status) ? 'error' : 'refused';
  const ownCode = given && !/^[0-9A-Z]{5}$/.test(given) ? given : '';   // a bare SQLSTATE names nothing
  return {
    outcome,
    reason_code: rule || (unknown ? (resultLost ? given : 'NO_ANSWER') : db ? 'DATABASE_ERROR' : ownCode || (outcome === 'error' ? 'SERVER_ERROR' : 'REFUSED')),
    // an unexpected error is not what the person saw
    message: p === db || (!status && typeof p.stack === 'string') ? null : line(p.message, 1000),
    // the cause in the system's own words (never the database's "failing row", which holds private data)
    detail: raw || (outcome === 'error' ? line(p.message, 1800) : null),
    db_code: dbCode,
    http_status: status
  };
}

// The same for an error of rpc() in security.js: the database's answer, or no answer at all.
export function databaseProblem(error) {
  const code = error?.details && typeof error.details === 'object' ? error.details.code : null;
  return { db: { message: error?.message, code }, network: !code && !(error?.status < 500) };
}

// Returns the entry's id, or null. Logging never changes the answer to the request.
export async function recordBalanceFailure(context, attempt, problem) {
  if (!attempt) return null;
  try {
    const amount = iqd(attempt.amount);
    const extra = {
      note: line(attempt.note, 300), to_method: line(attempt.to_method, 40), recipient: line(attempt.recipient, 40),
      // an amount that is not a whole number of dinars is kept as it was sent
      entered_amount: amount === null ? line(attempt.amount, 40) : null,
      occurred_at: Number.isFinite(Date.parse(attempt.occurred_at)) ? new Date(attempt.occurred_at).toISOString() : null,
      device_report: attempt.device_report === true || null, blocked: attempt.blocked === true || null
    };
    const id = await rpc('ex_balance_failure_record', { p_failure: {
      source: attempt.source, action: attempt.action, direction: attempt.direction || null,
      amount_iqd: amount, new_amount_iqd: iqd(attempt.new_amount),
      user_id: uuid(attempt.user_id), actor_id: uuid(attempt.actor_id), order_id: uuid(attempt.order_id),
      order_code: line(attempt.order_code, 40), payout_id: uuid(attempt.payout_id), request_key: line(attempt.request_key, 64),
      ...failureReason(problem),
      context: Object.fromEntries(Object.entries(extra).filter(([, value]) => value !== null)),
      ip_address: context?.ip || null, browser: context?.browser || null, os: context?.os || null, device: context?.device || null
    } });
    return uuid(id);
  } catch (error) {
    console.error('[balance-failures]', attempt.action, error?.message);
    return null;
  }
}
