import { json, readJson, serviceFetch, withSecurity } from './_lib/security.js';
import { payoutPlan } from './_lib/payout-rounding.js';

const UNSETTLED_STATUSES = new Set(['چاوەڕوانە', 'لەژێر پێداچوونەوەدایە', 'ڕاستکراوەتەوە', 'پێویستی بە ڕاستکردنەوەیە']);

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[char]));

const fmt = value => {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString('en-US') : String(value ?? '');
};

// Telegram answers 200 with {"ok":false,"description":"..."} for some failures,
// so the HTTP status alone is not enough to know whether it was delivered.
async function telegram(method, payload) {
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }
    );
    let data = null;
    try { data = await response.json(); } catch { /* non-JSON body */ }
    return { ok: response.ok && data?.ok === true, description: data?.description || null };
  } catch (error) {
    return { ok: false, description: error.message };
  }
}

// Stored receipt address → signed link (null when it cannot be made).
const RECEIPT_MARK = '/storage/v1/object/public/receipts/';
async function signedReceiptUrl(address) {
  const at = typeof address === 'string' ? address.indexOf(RECEIPT_MARK) : -1;
  if (at < 0) return null;
  const path = address.slice(at + RECEIPT_MARK.length).split(/[?#]/)[0];
  try {
    const signed = await serviceFetch('/storage/v1/object/sign/receipts/' + path, {
      method: 'POST', body: JSON.stringify({ expiresIn: 7 * 24 * 3600 })
    });
    const rel = signed?.signedURL || signed?.signedUrl;
    if (!rel) return null;
    return address.slice(0, at) + '/storage/v1' + (rel.startsWith('/') ? rel : '/' + rel);
  } catch (_) {
    return null;
  }
}

// Delivery failures go to the admin error log. Loaded on first use so this
// file still runs on its own (the tests load it as a plain script).
async function logTelegramFailure(context, options) {
  try {
    const { recordAppError } = await import('./_lib/security.js');
    await recordAppError(context, options);
  } catch { /* logging must never change the answer */ }
}

export default withSecurity(async (req, res, { user, context }) => {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) {
    return json(res, 202, { ok: true, delivered: false, reason: 'not_configured' });
  }

  const body = await readJson(req, 8 * 1024);
  const orderId = String(body.order_id || '').slice(0, 80);

  // receipt_url added — without it there was nothing to attach.
  const rows = await serviceFetch(
    `/rest/v1/ex_orders?id=eq.${encodeURIComponent(orderId)}&user_id=eq.${encodeURIComponent(user.id)}` +
    `&select=id,order_code,from_method,to_method,amount,total,phone,status,receipt_url,payout_policy,payout_iqd,payout_rounding_iqd,payout_settlement_id&limit=1`
  );
  const order = rows?.[0];
  if (!order) return json(res, 404, { error: 'Not Found' });

  const plan = payoutPlan(order.total, order.to_method, order.payout_policy);
  // an order paid out in full has no refunded amount to announce
  const exact = order.payout_policy === 'iqd_exact_v1';
  const recordedPayout = payoutPlan(order.payout_iqd, order.to_method);
  const recordedRemainder = payoutPlan(order.payout_rounding_iqd, order.to_method);
  const payoutLines = [];
  if (plan.applies && UNSETTLED_STATUSES.has(order.status)) {
    if (plan.valid) {
      payoutLines.push(`Planned recipient payout: ${esc(fmt(plan.payout_iqd))} IQD`);
      if (!exact) payoutLines.push(`Planned account refund on approval: ${esc(fmt(plan.remainder_iqd))} IQD`);
    } else {
      payoutLines.push('Payout plan: invalid IQD amount; review required');
    }
  } else if (plan.valid && order.status === 'پەسەندکرا' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(order.payout_settlement_id || '')) &&
      recordedPayout.valid && recordedRemainder.valid &&
      recordedPayout.expected_iqd === plan.payout_iqd && recordedRemainder.expected_iqd === plan.remainder_iqd) {
    payoutLines.push(`Confirmed recipient payout: ${esc(fmt(order.payout_iqd))} IQD`);
    if (!exact) payoutLines.push(`Automatic account refund: ${esc(fmt(order.payout_rounding_iqd))} IQD`);
  }
  const caption = [
    '<b>New Exchange Order</b>',
    `ID: <code>${esc(order.order_code || order.id)}</code>`,
    `Route: ${esc(order.from_method)} → ${esc(order.to_method)}`,
    `Amount: ${esc(fmt(order.amount))} ${order.from_method === 'USDT' ? 'USDT' : 'IQD'}`,
    `Net after fees${exact ? '' : ' (before account refund)'}: ${esc(fmt(order.total))} ${order.to_method === 'USDT' ? 'USDT' : 'IQD'}`,
    ...payoutLines,
    `Phone: <code>${esc(order.phone)}</code>`,
    `Status: ${esc(order.status)}`
  ].join('\n');

  const threadId = process.env.TELEGRAM_THREAD_ID
    ? Number(process.env.TELEGRAM_THREAD_ID)
    : undefined;

  // Preferred path: the receipt itself, with the details as its caption.
  // The receipts bucket is private: Telegram gets a signed link (7 days).
  // Captions cap at 1024 characters — this is far under.
  const receiptLink = await signedReceiptUrl(order.receipt_url);
  if (receiptLink) {
    const photo = await telegram('sendPhoto', {
      chat_id: process.env.TELEGRAM_CHAT_ID,
      message_thread_id: threadId,
      photo: receiptLink,
      caption,
      parse_mode: 'HTML'
    });
    if (photo.ok) {
      return json(res, 200, { ok: true, delivered: true, with_photo: true });
    }
    // Telegram could not fetch or render the file (oversized, unreachable,
    // unsupported format). Do not lose the order — fall through to text and
    // include the link so the receipt is still one tap away.
  }

  const text = receiptLink
    ? `${caption}\n\n<a href="${esc(receiptLink)}">وەسڵ / Receipt</a>`
    : caption;

  const sent = await telegram('sendMessage', {
    chat_id: process.env.TELEGRAM_CHAT_ID,
    message_thread_id: threadId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: false
  });

  if (!sent.ok) {
    // the team did not hear about this order: worth a line in the error log
    await logTelegramFailure(context, {
      source: 'server', severity: 'error', operation: 'telegram_notify', code: 'TELEGRAM_FAILED', status: 502,
      message: sent.description || 'Telegram did not accept the message', user,
      metadata: { order_code: String(order.order_code || '').slice(0, 40) }
    });
    return json(res, 502, { error: 'Notification delivery failed', detail: sent.description });
  }
  return json(res, 200, { ok: true, delivered: true, with_photo: false });
}, { auth: 'required', methods: ['POST'] });
