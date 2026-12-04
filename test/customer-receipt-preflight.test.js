import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const migration = read('../supabase/migrations/20261124020000_customer_receipt_preflight.sql');
const edge = read('../supabase/functions/receipt-read/index.ts');
const orders = read('../api-handlers/orders.js');
const app = read('../assets/js/app.js');
const html = read('../index.html');
const formCss = read('../assets/css/exchange-form.css');

test('preflight stores server-owned route, amount, and configured recipient and validates the uploaded owner file', () => {
  assert.match(migration, /v_uid uuid:=auth\.uid\(\)/);
  assert.match(migration, /expected_receiver_account,receipt_url,receipt_hash/);
  assert.match(migration, /v_target\.wallet_number/);
  assert.match(migration, /o\.owner_id=v_uid::text or o\.owner=v_uid/);
  assert.match(migration, /p_receipt_url is null or p_receipt_hash is null/);
  assert.match(migration, /pg_advisory_xact_lock/);
});

test('OCR result accepts only confident complete fields and compares amount/currency and exact normalized destination', () => {
  assert.match(edge, /amount_confidence/);
  assert.match(edge, /receiver_account_confidence/);
  assert.match(edge, /amountConfidence >= 0\.8 && amountConfidence <= 1/);
  assert.match(edge, /receiverConfidence >= 0\.8 && receiverConfidence <= 1/);
  assert.match(migration, /v_amount_matches:=case when d\.expected_currency='USDT'/);
  assert.match(migration, /v_receiver_matches:=v_expected=v_receiver/);
  assert.match(migration, /left\(v_receiver,3\)='964'/);
  assert.match(migration, /length\(v_receiver\)=13/);
  assert.match(migration, /length\(v_receiver\)=10/);
  assert.match(migration, /v_amount_conf>1/);
  assert.match(migration, /v_receiver_conf>1/);
});

test('result and queue RPCs stay authenticated owner-scoped and the claim server-only and one-use in the database', () => {
  assert.match(migration, /where id=p_check_id and user_id=v_uid/);
  assert.match(migration, /where id=p_check_id and user_id=auth\.uid\(\)/);
  assert.match(migration, /revoke all on function public\.ex_customer_receipt_preflight_claim\([\s\S]*?from public,anon,authenticated/);
  assert.match(migration, /grant execute on function public\.ex_customer_receipt_preflight_claim[\s\S]*?to service_role/);
  assert.match(migration, /d\.claimed_at is null and d\.linked_order_id is null/);
  assert.match(migration, /d\.status='complete' and d\.is_receipt=true and d\.amount_matches=true and d\.receiver_matches=true/);
});

test('the order API no longer asks for the receipt bot: no preflight id, no claim', () => {
  assert.doesNotMatch(orders, /preflight/i);
  assert.doesNotMatch(orders, /RECEIPT_PREFLIGHT_REQUIRED/);
});

test('same receipt OCR is promoted into admin history without invoking Gemini a second time', () => {
  assert.match(edge, /readCustomerReceiptPreflight/);
  assert.match(edge, /db\.rpc\('ex_customer_receipt_preflight_save'/);
  assert.match(migration, /insert into public\.ex_receipt_reads/);
  assert.match(migration, /tg_op='INSERT' and new\.receipt_url is not null and new\.receipt_preflight_id is not null/);
  assert.match(migration, /return null;\s+end if;\s+if new\.receipt_url is not null and \(tg_op='INSERT' or new\.receipt_url is distinct from old\.receipt_url\) then/);
  assert.match(migration, /perform public\.ex_receipt_read_queue\(new\.id\)/);
  assert.match(edge, /body\?\.customer_preflight_id/);
  assert.match(edge, /\[orderId, verificationId, identityDraftId, payoutVerificationId, customerPreflightId\]/);
});

test('sending an order: the receipt is uploaded and the order sent at once, with no automatic reading (bot) before it', () => {
  assert.doesNotMatch(app, /runCustomerReceiptPreflight/);
  assert.doesNotMatch(app, /receipt_preflight_id/);
  assert.doesNotMatch(app, /پشکنینی بڕ و ژمارەی وەرگر لەسەر پسووڵە/);
  const uploadAt = app.indexOf('receiptUrl=await uploadReceiptWithRetry(');
  const orderRequestAt = app.indexOf("orderResponse=await fetch('/api/orders'", uploadAt);
  assert.ok(uploadAt >= 0 && orderRequestAt > uploadAt);
  // a receipt that cannot be uploaded still shows on the field, in the existing error styling
  assert.match(html, /id="fileInputError"/);
  assert.match(formCss, /\.field-error\.show/);
});

test('the customer app neither starts nor polls a receipt reading, and the table stays closed to customers', () => {
  assert.doesNotMatch(app, /ex_customer_receipt_preflight_(?:start|queue|result)/);
  assert.match(migration, /revoke all on public\.ex_customer_receipt_preflights from public, anon, authenticated/);
  assert.match(migration, /grant all on public\.ex_customer_receipt_preflights to service_role/);
  assert.doesNotMatch(app, /from\('ex_customer_receipt_preflights'\)/);
});

async function callOrders(body) {
  process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-key';
  process.env.SECURITY_FINGERPRINT_SALT ||= 'test-fingerprint-salt';
  process.env.TRUSTED_PROXY ||= 'direct';
  const { default: ordersHandler } = await import('../api-handlers/orders.js');
  const originalFetch = globalThis.fetch;
  const inserted = [];
  const claims = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.pathname === '/rest/v1/rpc/ex_ip_check') return new Response(JSON.stringify([{ banned: false }]), { status: 200 });
    if (url.pathname === '/auth/v1/user') return new Response(JSON.stringify({ id: 'preflight-test-user' }), { status: 200 });
    if (url.pathname === '/rest/v1/rpc/ex_record_event') return new Response(null, { status: 200 });
    if (url.pathname === '/rest/v1/rpc/security_log_event') return new Response(null, { status: 200 });
    if (url.pathname === '/rest/v1/ex_wallets') return new Response(JSON.stringify([
      { key: 'NassWallet', is_locked: false, allow_from: true, recipient_format: 'phone', sender_phone_required: false },
      { key: 'FIB', is_locked: false, allow_receive: true, recipient_format: 'phone', sender_phone_required: false }
    ]), { status: 200 });
    if (url.pathname === '/rest/v1/ex_rates') return new Response(JSON.stringify([{ rate_type: 'multiplier', rate_value: 1 }]), { status: 200 });
    if (url.pathname === '/rest/v1/ex_profiles') return new Response(JSON.stringify([{ id: 'preflight-test-user', is_banned: false }]), { status: 200 });
    if (url.pathname === '/rest/v1/rpc/security_record_order_attempt') return new Response(JSON.stringify({ banned: false }), { status: 200 });
    if (url.pathname === '/rest/v1/ex_orders' && (options.method || 'GET') === 'GET') return new Response('[]', { status: 200 });
    if (url.pathname === '/rest/v1/rpc/ex_customer_receipt_preflight_claim') {
      claims.push(options.body);
      return new Response('true', { status: 200 });
    }
    if (url.pathname === '/rest/v1/ex_orders' && options.method === 'POST') {
      inserted.push(JSON.parse(options.body));
      return new Response(JSON.stringify([{ id: 'created', ...JSON.parse(options.body) }]), { status: 201 });
    }
    throw new Error(`Unexpected request: ${options.method || 'GET'} ${url.pathname}`);
  };
  try {
    let payload;
    const res = { statusCode: 0, setHeader() {}, end(text = '') { payload = JSON.parse(text); } };
    await ordersHandler({
      method: 'POST', url: '/api/orders', headers: { authorization: 'Bearer fixture', 'user-agent': 'Test Browser' },
      socket: { remoteAddress: '127.0.0.1' }, body: {
        from_method: 'NassWallet', to_method: 'FIB', amount: 10000, phone: '07510070000',
        receipt_url: 'https://pycxuugoblkslvwebxuu.supabase.co/storage/v1/object/public/receipts/preflight-test-user/a.jpg',
        receipt_hash: 'd'.repeat(64), ...body
      }
    }, res);
    return { status: res.statusCode, payload, inserted, claims };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('a receipt-backed order is saved without any receipt reading first', async () => {
  const out = await callOrders({});
  assert.equal(out.status, 201, JSON.stringify(out.payload));
  assert.equal(out.inserted.length, 1);
  assert.equal('receipt_preflight_id' in out.inserted[0], false);
  assert.equal(out.claims.length, 0);
});

test('an old client that still sends receipt_preflight_id is neither checked nor blocked', async () => {
  const out = await callOrders({ receipt_preflight_id: '33333333-3333-4333-8333-333333333333' });
  assert.equal(out.status, 201, JSON.stringify(out.payload));
  assert.equal(out.inserted.length, 1);
  assert.equal('receipt_preflight_id' in out.inserted[0], false);
  assert.equal(out.claims.length, 0);
});
