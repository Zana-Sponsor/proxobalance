import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

// supabase/functions/whatsapp: codes and the order-message queue, against a fake database and a
// fake Wevlix. The migration and the one-time copy of the Wevlix key into Vault are checked too.
import { handleCode, handleQueue, queueComponents, sendTemplate, otpComponents } from '../supabase/functions/whatsapp/core.js';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const KEY = 'wevlix-vault-key';
const TPL = 'fcb360b0-6bee-499c-990b-8fc181dccfbd';
const U = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// A fake Wevlix. answer(body, n) → Response | 'timeout' | 'down'
function wevlix(answer = () => reply(202, { success: true, data: { messageId: 'wm-1' } })) {
  const calls = [];
  const fetchFn = async (url, options = {}) => {
    const call = { url: String(url), method: options.method || 'GET', headers: options.headers, body: options.body ? JSON.parse(options.body) : null };
    calls.push(call);
    const out = await answer(call, calls.length);
    if (out === 'timeout') throw Object.assign(new Error('The signal has been aborted'), { name: 'TimeoutError' });
    if (out === 'down') throw new TypeError('fetch failed');
    return out;
  };
  return { calls, fetchFn };
}
// A fake database with the functions the edge function calls.
function database({ key = KEY, template = TPL, queue = [], workerKey = 'worker-key' } = {}) {
  const log = [], codes = [], reports = [], errors = [], synced = [];
  const rpcs = {
    ex_whatsapp_provider: () => ({ api_key: key, otp_template_id: template }),
    ex_wa_key_ok: ({ p_key }) => p_key === workerKey,
    ex_auth_code_issue: ({ p_phone, p_purpose }) => {
      const live = codes.find(c => c.phone === p_phone && c.purpose === p_purpose && !c.used);
      if (live) return { id: null, code: null, active: true, expires_at: live.expires_at };
      const c = { id: U(codes.length + 1), phone: p_phone, purpose: p_purpose, code: String(123450 + codes.length), used: false, expires_at: '2026-12-09T20:00:00Z' };
      codes.push(c);
      return { id: c.id, code: c.code, active: false, expires_at: c.expires_at };
    },
    ex_auth_code_delivery: ({ p_id, p_ok, p_message_id, p_error }) => {
      const c = codes.find(x => x.id === p_id);
      c.delivery = p_ok ? { messageId: p_message_id } : { error: p_error };
      if (!p_ok) c.used = true;
      return { ok: true };
    },
    ex_wa_claim: ({ p_limit }) => {
      const rows = queue.filter(m => m.status === 'queued').slice(0, p_limit);
      rows.forEach(m => { m.status = 'sending'; m.attempts += 1; m.client_ref ||= `wa_${m.id.replace(/-/g, '')}_${m.attempts}`; });
      return rows.map(m => ({ ...m }));
    },
    ex_wa_report: ({ p_id, p_ok, p_message_id, p_error, p_rejected }) => {
      reports.push({ id: p_id, ok: p_ok, message_id: p_message_id, error: p_error, rejected: p_rejected });
      const m = queue.find(x => x.id === p_id);
      m.status = p_ok ? 'sent' : m.attempts >= 5 ? 'failed' : 'queued';
      if (!p_ok && p_rejected) m.client_ref = null;
      return { ok: true };
    },
    ex_error_log_upsert: args => { errors.push(args); return null; },
    ex_wa_sync_templates: ({ p_templates }) => { synced.push(p_templates); return { ok: true, updated: 2 }; }
  };
  const db = {
    async rpc(name, args) {
      log.push(name);
      const out = rpcs[name](args);
      if (out && out.__error) return { data: null, status: 400, error: { message: out.__error, details: out.details ?? null } };
      return { data: out, status: 200, error: null };
    }
  };
  return { db, rpcs, log, codes, queue, reports, errors, synced };
}
const order = (n, extra = {}) => ({
  id: U(n), kind: 'order_approved', phone: '+9647501234567', template_id: '85a354fb-07e4-4f83-a91b-8ceeb5740045', status: 'queued', attempts: 0, client_ref: null,
  params: { body: ['Zana', 'PMWMGKQ9G4XT'], button: ['5f1c-token'], customer_name: 'Zana', order_code: 'PMWMGKQ9G4XT', summary_token: '5f1c-token' }, ...extra
});

test('the template components n8n used to build: body in order, link buttons, marketing as given', () => {
  assert.deepEqual(queueComponents(order(1).params), [
    { type: 'body', parameters: [{ type: 'text', text: 'Zana' }, { type: 'text', text: 'PMWMGKQ9G4XT' }] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '5f1c-token' }] }
  ]);
  // rejected orders carry the reason; the admin alert carries the order code in its button
  assert.equal(queueComponents({ body: ['Zana', 'X1', 'نرخ هەڵەیە'], button: ['t'] })[0].parameters[2].text, 'نرخ هەڵەیە');
  assert.deepEqual(queueComponents({ body: ['X1', '17', '250,000 IQD'], button: ['X1'] })[1], { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'X1' }] });
  const header = [{ type: 'header', parameters: [{ type: 'image', image: { link: 'https://example.com/h.png' } }] }];
  assert.equal(queueComponents({ campaign: 'c', components: header }), header);
  assert.deepEqual(queueComponents({}), []);
  assert.deepEqual(otpComponents('123456'), [
    { type: 'body', parameters: [{ type: 'text', text: '123456' }] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '123456' }] }
  ]);
});

test('what Wevlix answered: taken, refused, or not known', async () => {
  const send = answer => sendTemplate(wevlix(() => answer).fetchFn, { apiKey: KEY, to: '+9647501234567', templateId: TPL, components: [], clientMessageId: 'x' });
  assert.deepEqual(await send(reply(202, { success: true, data: { messageId: 'abc' } })), { ok: true, status: 202, messageId: 'abc' });
  assert.equal((await send(reply(202, { messageId: 'top' }))).messageId, 'top');
  assert.equal((await send(reply(202, null))).messageId, null);
  for (const [status, rejected] of [[400, true], [404, true], [422, true], [408, false], [429, false], [500, false], [503, false]]) {
    const r = await send(reply(status, { success: false, code: 'E' + status, message: 'no' }));
    assert.equal(r.ok, false); assert.equal(r.rejected, rejected, String(status)); assert.equal(r.error, `E${status} — no`);
  }
  assert.equal((await send(reply(200, { success: false, code: 'TEMPLATE_PAUSED' }))).rejected, true);
  assert.deepEqual(await send('timeout'), { ok: false, status: null, rejected: false, error: 'Wevlix did not answer within 15 seconds' });
  assert.equal((await send('down')).rejected, false);
  // the request itself
  const w = wevlix();
  await sendTemplate(w.fetchFn, { apiKey: KEY, to: '+9647501234567', templateId: TPL, components: otpComponents('111111'), clientMessageId: 'otp_1' });
  assert.equal(w.calls[0].url, 'https://api.wevlix.com/v1/messages/template');
  assert.equal(w.calls[0].headers['x-api-key'], KEY);
  assert.deepEqual(Object.keys(w.calls[0].body), ['to', 'templateId', 'clientMessageId', 'components']);
});

test('a code: issued by the database, sent once, its outcome kept on the code', async () => {
  const d = database(), w = wevlix();
  const [status, out] = await handleCode({ body: { phone: '+9647501234567', purpose: 'signup', ip: '1.2.3.4' }, db: d.db, fetchFn: w.fetchFn });
  assert.equal(status, 200); assert.deepEqual(out, { ok: true, expires_at: '2026-12-09T20:00:00Z' });
  assert.ok(!JSON.stringify(out).includes(d.codes[0].code), 'the code never goes back to the caller');
  assert.deepEqual(w.calls[0].body, { to: '+9647501234567', templateId: TPL, clientMessageId: `otp_${d.codes[0].id}`, components: otpComponents(d.codes[0].code) });
  assert.deepEqual(d.codes[0].delivery, { messageId: 'wm-1' });
  assert.deepEqual(d.log, ['ex_whatsapp_provider', 'ex_auth_code_issue', 'ex_auth_code_delivery']);
  // while it is valid, nothing new is sent
  const [, again] = await handleCode({ body: { phone: '+9647501234567', purpose: 'signup' }, db: d.db, fetchFn: w.fetchFn });
  assert.deepEqual(again, { ok: true, already_sent: true, expires_at: '2026-12-09T20:00:00Z' });
  assert.equal(w.calls.length, 1);
});

test('a code that could not be sent is cancelled and the reason goes back', async () => {
  const d = database(), w = wevlix(() => reply(400, { success: false, code: 'RECIPIENT_NOT_ON_WHATSAPP', message: 'The number is not a WhatsApp account' }));
  const [status, out] = await handleCode({ body: { phone: '+9647501234567', purpose: 'login' }, db: d.db, fetchFn: w.fetchFn });
  assert.equal(status, 502);
  assert.deepEqual(out, { ok: false, code: 'WHATSAPP_FAILED', provider_status: '400', provider_message: 'RECIPIENT_NOT_ON_WHATSAPP — The number is not a WhatsApp account' });
  assert.equal(d.codes[0].used, true);
  assert.equal(d.codes[0].delivery.error, '400: RECIPIENT_NOT_ON_WHATSAPP — The number is not a WhatsApp account');
  // no answer at all
  const t = database();
  const [, late] = await handleCode({ body: { phone: '+9647501234567', purpose: 'login' }, db: t.db, fetchFn: wevlix(() => 'timeout').fetchFn });
  assert.equal(late.provider_status, 'no_response'); assert.match(late.provider_message, /did not answer within 12 seconds/);
  assert.equal(t.codes[0].used, true);
});

test('codes: who may ask, what is asked, and the database rules', async () => {
  const w = wevlix();
  // not the service role: the first call is refused, nothing is issued
  const denied = { calls: [], async rpc(name) { this.calls.push(name); return { data: null, status: 401, error: { message: 'permission denied for function ' + name } }; } };
  assert.deepEqual(await handleCode({ body: { phone: '+9647501234567', purpose: 'signup' }, db: denied, fetchFn: w.fetchFn }), [401, { ok: false, code: 'FORBIDDEN' }]);
  assert.deepEqual(denied.calls, ['ex_whatsapp_provider']);
  for (const body of [{ phone: '07501234567', purpose: 'signup' }, { phone: '+15551234567', purpose: 'signup' }, { phone: '+9647501234567', purpose: 'other' }, {}]) {
    assert.deepEqual(await handleCode({ body, db: database().db, fetchFn: w.fetchFn }), [400, { ok: false, code: 'BAD_REQUEST' }]);
  }
  // no key in Vault: nothing is issued
  const empty = database({ key: null });
  const [s1, o1] = await handleCode({ body: { phone: '+9647501234567', purpose: 'signup' }, db: empty.db, fetchFn: w.fetchFn });
  assert.equal(s1, 503); assert.equal(o1.code, 'WHATSAPP_NOT_CONFIGURED'); assert.equal(empty.codes.length, 0);
  // the block and the limits
  const locked = database(); locked.rpcs.ex_auth_code_issue = () => ({ __error: 'LOCKED', details: '2026-12-10T10:00:00+00:00' });
  assert.deepEqual(await handleCode({ body: { phone: '+9647501234567', purpose: 'signup' }, db: locked.db, fetchFn: w.fetchFn }), [423, { ok: false, code: 'LOCKED', locked_until: '2026-12-10T10:00:00+00:00' }]);
  const many = database(); many.rpcs.ex_auth_code_issue = () => ({ __error: 'TOO_MANY_CODES' });
  assert.deepEqual(await handleCode({ body: { phone: '+9647501234567', purpose: 'signup' }, db: many.db, fetchFn: w.fetchFn }), [429, { ok: false, code: 'TOO_MANY_CODES' }]);
  assert.equal(w.calls.length, 0);
  // a template id that is not a Wevlix id falls back to proxo_otp
  const odd = database({ template: 'proxo_otp' }), w2 = wevlix();
  await handleCode({ body: { phone: '+9647501234567', purpose: 'signup' }, db: odd.db, fetchFn: w2.fetchFn });
  assert.equal(w2.calls[0].body.templateId, TPL);
});

test('the queue: claimed, sent with its own clientMessageId, reported', async () => {
  const d = database({ queue: [order(1), order(2, { kind: 'order_rejected', params: { body: ['A', 'B', 'سەبەب'], button: ['tok2'] } })] });
  const w = wevlix((call, n) => reply(202, { success: true, data: { messageId: 'wm-' + n } }));
  const [status, out] = await handleQueue({ body: {}, key: 'worker-key', db: d.db, fetchFn: w.fetchFn });
  assert.equal(status, 200); assert.deepEqual(out, { ok: true, claimed: 2, sent: 2, failed: 0 });
  assert.deepEqual(w.calls.map(c => c.body.clientMessageId), [`wa_${U(1).replace(/-/g, '')}_1`, `wa_${U(2).replace(/-/g, '')}_1`]);
  assert.deepEqual(w.calls[0].body.components, queueComponents(order(1).params));
  assert.equal(w.calls[0].body.templateId, '85a354fb-07e4-4f83-a91b-8ceeb5740045');
  assert.deepEqual(d.reports.map(r => [r.ok, r.message_id, r.rejected]), [[true, 'wm-1', false], [true, 'wm-2', false]]);
  assert.deepEqual(d.queue.map(m => m.status), ['sent', 'sent']);
});

test('the queue: a failure waits for the next call, and keeps its clientMessageId unless Wevlix said no', async () => {
  const d = database({ queue: [order(1), order(2), order(3, { template_id: null })] });
  const answers = [reply(503, { message: 'busy' }), reply(400, { code: 'TEMPLATE_PARAM_MISMATCH' })];
  const w = wevlix((call, n) => answers[n - 1]);
  const [, out] = await handleQueue({ body: {}, key: 'worker-key', db: d.db, fetchFn: w.fetchFn });
  assert.deepEqual(out, { ok: true, claimed: 3, sent: 0, failed: 3 });
  assert.equal(w.calls.length, 2, 'a message without a template is not sent');
  const byId = id => d.reports.find(r => r.id === id);
  assert.deepEqual([U(1), U(2), U(3)].map(id => [byId(id).error, byId(id).rejected]), [
    ['503: busy', false], ['400: TEMPLATE_PARAM_MISMATCH', true], ['not_sent: the message has no template', true]
  ]);
  assert.deepEqual(d.queue.map(m => m.status), ['queued', 'queued', 'queued']);
  assert.equal(d.queue[0].client_ref, `wa_${U(1).replace(/-/g, '')}_1`, 'not known: the same id next time');
  assert.equal(d.queue[1].client_ref, null, 'refused: a new id next time');
  assert.equal(d.log.filter(n => n === 'ex_wa_claim').length, 1, 'not tried again in the same call');
  // the next call: same id for the first, a new one for the second
  const w2 = wevlix();
  await handleQueue({ body: {}, key: 'worker-key', db: d.db, fetchFn: w2.fetchFn });
  assert.deepEqual(w2.calls.map(c => c.body.clientMessageId), [`wa_${U(1).replace(/-/g, '')}_1`, `wa_${U(2).replace(/-/g, '')}_2`]);
});

test('the queue: full batches keep going, within the time budget', async () => {
  const many = Array.from({ length: 12 }, (_, i) => order(i + 1));
  const d = database({ queue: many });
  const [, out] = await handleQueue({ body: {}, key: 'worker-key', db: d.db, fetchFn: wevlix().fetchFn, batch: 5 });
  assert.deepEqual(out, { ok: true, claimed: 12, sent: 12, failed: 0 });
  assert.equal(d.log.filter(n => n === 'ex_wa_claim').length, 3);
  const d2 = database({ queue: Array.from({ length: 12 }, (_, i) => order(i + 1)) });
  let t = 0;
  const [, part] = await handleQueue({ body: {}, key: 'worker-key', db: d2.db, fetchFn: wevlix().fetchFn, batch: 5, budgetMs: 40000, clock: () => (t += 25000) });
  assert.equal(part.claimed, 5, 'the budget ran out after one batch: the rest waits for the next minute');
  assert.equal(d2.queue.filter(m => m.status === 'queued').length, 7);
});

test('the queue: only with the worker key, and nothing claimed without the Wevlix key', async () => {
  const d = database({ queue: [order(1)] });
  assert.deepEqual(await handleQueue({ body: {}, key: 'wrong', db: d.db, fetchFn: wevlix().fetchFn }), [401, { ok: false, code: 'FORBIDDEN' }]);
  const empty = database({ key: null, queue: [order(1)] });
  const [status, out] = await handleQueue({ body: {}, key: 'worker-key', db: empty.db, fetchFn: wevlix().fetchFn });
  assert.equal(status, 503); assert.equal(out.code, 'WHATSAPP_NOT_CONFIGURED');
  assert.equal(empty.queue[0].status, 'queued'); assert.equal(empty.queue[0].attempts, 0);
  assert.equal(empty.errors[0].p_key, 'wa-provider-missing'); assert.equal(empty.errors[0].p_severity, 'critical');
});

test('templates: Meta status from Wevlix, and only a list that can be trusted is saved', async () => {
  const list = [
    { id: '85a354fb-07e4-4f83-a91b-8ceeb5740045', name: 'proxo_order_approved_v2', status: 'APPROVED', readiness: { canSend: true }, updatedAt: '2026-11-13' },
    { id: 'eeb58bf2-02a9-4516-ab9b-a93af9659d74', name: 'proxo_order_rejected', status: 'APPROVED', readiness: { canSend: true } }
  ];
  const api = items => wevlix(call => call.url.endsWith('/v1/project') ? reply(200, { data: { id: 'proj-1', name: 'Proxo' } })
    : call.url.endsWith('/v1/projects/proj-1/whatsapp-account/templates') ? reply(200, { data: items }) : reply(404, {}));
  // a dry run says what came back, and saves nothing
  const dry = database();
  const [, d1] = await handleQueue({ body: { sync: true, dry: true }, key: 'worker-key', db: dry.db, fetchFn: api(list).fetchFn });
  assert.deepEqual(d1.templates, { ok: true, dry: true, status: 200, keys: ['data'], data_keys: [], count: 2, item_keys: ['id', 'name', 'status', 'readiness', 'updatedAt'], readiness_keys: ['canSend'],
    sample: [{ name: 'proxo_order_approved_v2', status: 'APPROVED', can_send: true }, { name: 'proxo_order_rejected', status: 'APPROVED', can_send: true }] });
  assert.equal(dry.synced.length, 0); assert.equal(dry.log.includes('ex_wa_claim'), false);
  // a real one saves the list, then sends what waits
  const real = database({ queue: [order(1)] });
  const [, r1] = await handleQueue({ body: { sync: true }, key: 'worker-key', db: real.db, fetchFn: api(list).fetchFn });
  assert.deepEqual(real.synced, [list]); assert.deepEqual(r1.templates, { ok: true, count: 2, updated: 2 });
  // an item without its id could switch templates off: nothing is saved, the admin log says so
  const bad = database();
  const [, b1] = await handleQueue({ body: { sync: true }, key: 'worker-key', db: bad.db, fetchFn: api([...list, { name: 'x' }]).fetchFn });
  assert.equal(b1.templates.ok, false); assert.equal(bad.synced.length, 0);
  assert.equal(bad.errors[0].p_key, 'wa-template-sync'); assert.equal(bad.errors[0].p_severity, 'warning');
  // Wevlix refuses the project
  const no = database();
  const [, n1] = await handleQueue({ body: { sync: true }, key: 'worker-key', db: no.db, fetchFn: wevlix(() => reply(401, { message: 'Invalid API key' })).fetchFn });
  assert.match(n1.templates.error, /Invalid API key/); assert.equal(no.synced.length, 0);
});

test('the migration: Vault, least privilege, n8n switched off, the worker every minute', () => {
  const sql = read('supabase/migrations/20261209190000_whatsapp_delivery_in_supabase.sql');
  for (const fn of ['ex_whatsapp_provider()', 'ex_whatsapp_provider_seed(text, text)', 'ex_auth_code_delivery(uuid, boolean, text, text)', 'ex_wa_key_ok(text)',
    'ex_wa_claim(text, integer)', 'ex_wa_report(text, uuid, boolean, text, text, boolean)', 'ex_wa_sync_templates(text, jsonb)', 'ex_wa_worker_poke(boolean)']) {
    assert.ok(sql.includes(`revoke all on function public.${fn} from public, anon, authenticated;`), fn);
    assert.ok(sql.includes(`grant execute on function public.${fn} to service_role;`), fn);
  }
  assert.match(sql, /update public\.ex_whatsapp_worker_keys set active = false where label like 'n8n%'/);
  assert.match(sql, /encode\(extensions\.gen_random_bytes\(32\), 'hex'\)/, 'the worker key is made in the database, in no file');
  assert.match(sql, /cron\.schedule\('ex-whatsapp-worker', '\* \* \* \* \*', 'select public\.ex_wa_worker_poke\(false\)'\)/);
  assert.match(sql, /after insert on public\.ex_whatsapp_messages\s+for each statement/);
  assert.match(sql, /drop function if exists public\.ex_wa_report\(text, uuid, boolean, text, text\);/);
  assert.match(sql, /set search_path = ''/);
  assert.doesNotMatch(sql, /sb_secret|wvx_|x-api-key/i);
  const config = read('supabase/config.toml');
  assert.match(config, /\[functions\.whatsapp\]\nverify_jwt = false/);
});

test('the server copies the Wevlix key into Supabase once, server to server, and never sends it to the function', async () => {
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-test-key';
  process.env.WEVLIX_API_KEY = 'wevlix-env-key';
  process.env.WEVLIX_OTP_TEMPLATE_ID = TPL;
  const { default: handler } = await import('../api-handlers/auth.js');
  const seeds = [], other = [];
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url), body = options.body ? JSON.parse(options.body) : {};
    if (u.endsWith('/rpc/ex_whatsapp_provider_seed')) { seeds.push(body); return reply(200, { api_key_saved: seeds.length === 1 }); }
    other.push(u + ' ' + (options.body || ''));
    if (u.includes('/rpc/ex_ip_check')) return reply(200, [{ banned: false }]);
    return reply(200, null);
  };
  const call = async payload => {
    const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(text) { this.body = text ? JSON.parse(text) : null; } };
    await handler({ method: 'POST', url: '/api/auth', headers: { 'user-agent': 'test' }, body: payload, socket: { remoteAddress: '9.9.9.9' } }, res);
    return res.statusCode;
  };
  assert.equal(await call({ action: 'nothing' }), 400);
  assert.equal(await call({ action: 'nothing' }), 400);
  assert.deepEqual(seeds, [{ p_api_key: 'wevlix-env-key', p_otp_template: TPL }], 'once per server instance');
  assert.ok(other.every(line => !line.includes('wevlix-env-key')), 'the key goes nowhere else');
});
