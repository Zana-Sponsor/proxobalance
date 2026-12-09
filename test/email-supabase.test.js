import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

// supabase/functions/email: e-mail codes, hashed in Supabase and sent through Resend.
import { handleEmailCode, codeEmail, sendEmail, PURPOSES, DEFAULT_FROM } from '../supabase/functions/email/core.js';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const U = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function resend(answer = (call, n) => reply(200, { id: 're-' + n })) {
  const calls = [];
  const fetchFn = async (url, options = {}) => {
    const call = { url: String(url), headers: options.headers, body: JSON.parse(options.body) };
    calls.push(call);
    const out = await answer(call, calls.length);
    if (out === 'timeout') throw Object.assign(new Error('aborted'), { name: 'TimeoutError' });
    return out;
  };
  return { calls, fetchFn };
}
function database({ key = 'resend-key', from = 'Proxo Balance <codes@send.proxobalance.app>' } = {}) {
  const codes = [], log = [];
  const rpcs = {
    ex_email_provider: () => ({ api_key: key, from }),
    ex_auth_email_code_issue: ({ p_email, p_purpose }) => {
      const live = codes.find(c => c.email === p_email && c.purpose === p_purpose && !c.used);
      if (live) return { id: null, code: null, active: true, expires_at: live.expires_at };
      const c = { id: U(codes.length + 1), email: p_email, purpose: p_purpose, code: String(482910 + codes.length), used: false, expires_at: '2026-12-09T20:10:00Z' };
      codes.push(c);
      return { id: c.id, code: c.code, active: false, expires_at: c.expires_at };
    },
    ex_auth_email_code_delivery: ({ p_id, p_ok, p_message_id, p_error }) => {
      const c = codes.find(x => x.id === p_id);
      c.delivery = p_ok ? { messageId: p_message_id } : { error: p_error };
      if (!p_ok) c.used = true;
      return { ok: true };
    }
  };
  const db = {
    async rpc(name, args) {
      log.push(name);
      const out = rpcs[name](args);
      if (out && out.__error) return { data: null, status: 400, error: { message: out.__error, details: out.details ?? null } };
      return { data: out, status: 200, error: null };
    }
  };
  return { db, rpcs, codes, log };
}
const ask = (d, f, body = { email: ' Zana@Gmail.com ', purpose: 'login', ip: '5.6.7.8' }) => handleEmailCode({ body, db: d.db, fetchFn: f.fetchFn });

test('a code: issued hashed by the database, e-mailed once through Resend, its outcome kept on the code', async () => {
  const d = database(), r = resend();
  const [status, out] = await ask(d, r);
  assert.equal(status, 200); assert.deepEqual(out, { ok: true, expires_at: '2026-12-09T20:10:00Z' });
  assert.ok(!JSON.stringify(out).includes(d.codes[0].code), 'the code never goes back to the caller');
  assert.equal(d.codes[0].email, 'zana@gmail.com');
  const call = r.calls[0];
  assert.equal(call.url, 'https://api.resend.com/emails');
  assert.equal(call.headers.Authorization, 'Bearer resend-key');
  assert.equal(call.headers['Idempotency-Key'], `email-code/${d.codes[0].id}`);
  assert.deepEqual(Object.keys(call.body), ['from', 'to', 'subject', 'html', 'text']);
  assert.equal(call.body.from, 'Proxo Balance <codes@send.proxobalance.app>');
  assert.deepEqual(call.body.to, ['zana@gmail.com']);
  assert.equal(call.body.subject, `کۆدی چوونەژوورەوە: ${d.codes[0].code}`);
  assert.ok(call.body.html.includes(`>${d.codes[0].code}</div>`) && call.body.text.includes(d.codes[0].code));
  assert.deepEqual(d.codes[0].delivery, { messageId: 're-1' });
  assert.deepEqual(d.log, ['ex_email_provider', 'ex_auth_email_code_issue', 'ex_auth_email_code_delivery']);
  // while it is valid, nothing new is e-mailed
  assert.deepEqual(await ask(d, r), [200, { ok: true, already_sent: true, expires_at: '2026-12-09T20:10:00Z' }]);
  assert.equal(r.calls.length, 1);
});

test('a code Resend refuses is cancelled, and the reason goes back', async () => {
  const d = database();
  const r = resend(() => reply(403, { statusCode: 403, name: 'validation_error', message: 'The proxobalance.app domain is not verified.' }));
  const [status, out] = await ask(d, r);
  assert.equal(status, 502);
  assert.deepEqual(out, { ok: false, code: 'EMAIL_FAILED', provider_status: '403', provider_message: 'validation_error — The proxobalance.app domain is not verified.' });
  assert.equal(d.codes[0].used, true);
  assert.equal(d.codes[0].delivery.error, '403: validation_error — The proxobalance.app domain is not verified.');
  // the next request gets a new code at once
  const [again] = await ask(d, resend());
  assert.equal(again, 200); assert.equal(d.codes.length, 2);
  // no answer, or an answer without an e-mail id, is a failure too
  const t = database();
  const [, late] = await ask(t, resend(() => 'timeout'));
  assert.equal(late.provider_status, 'no_response'); assert.match(late.provider_message, /did not answer within 12 seconds/);
  const n = database();
  const [, noId] = await ask(n, resend(() => reply(200, {})));
  assert.equal(noId.provider_message, 'Resend gave no e-mail id'); assert.equal(n.codes[0].used, true);
});

test('who may ask, what may be asked, and the database rules', async () => {
  const r = resend();
  const denied = { calls: [], async rpc(name) { this.calls.push(name); return { data: null, status: 401, error: { message: 'permission denied for function ' + name } }; } };
  assert.deepEqual(await handleEmailCode({ body: { email: 'a@gmail.com', purpose: 'login' }, db: denied, fetchFn: r.fetchFn }), [401, { ok: false, code: 'FORBIDDEN' }]);
  assert.deepEqual(denied.calls, ['ex_email_provider']);
  for (const body of [{ email: 'not-an-email', purpose: 'login' }, { email: 'a@gmail.com', purpose: 'reset' }, { email: 'a@gmail.com', purpose: 'toString' }, {}]) {
    assert.deepEqual(await handleEmailCode({ body, db: database().db, fetchFn: r.fetchFn }), [400, { ok: false, code: 'BAD_REQUEST' }], JSON.stringify(body));
  }
  const empty = database({ key: null });
  const [s1, o1] = await ask(empty, r);
  assert.equal(s1, 503); assert.equal(o1.code, 'EMAIL_NOT_CONFIGURED'); assert.match(o1.provider_message, /resend_api_key/); assert.equal(empty.codes.length, 0);
  const locked = database(); locked.rpcs.ex_auth_email_code_issue = () => ({ __error: 'LOCKED', details: '2026-12-10T10:00:00+00:00' });
  assert.deepEqual(await ask(locked, r), [423, { ok: false, code: 'LOCKED', locked_until: '2026-12-10T10:00:00+00:00' }]);
  const many = database(); many.rpcs.ex_auth_email_code_issue = () => ({ __error: 'TOO_MANY_CODES' });
  assert.deepEqual(await ask(many, r), [429, { ok: false, code: 'TOO_MANY_CODES' }]);
  assert.equal(r.calls.length, 0);
  // no sender in Vault: the default one
  const plain = database({ from: '' }), r2 = resend();
  await ask(plain, r2);
  assert.equal(r2.calls[0].body.from, DEFAULT_FROM);
});

test('the e-mail: Kurdish, right to left, the code alone and left to right, nothing about the person', () => {
  for (const purpose of Object.keys(PURPOSES)) {
    const m = codeEmail(purpose, '042913');
    assert.equal(m.subject, `${PURPOSES[purpose].title}: 042913`);
    assert.match(m.html, /^<!doctype html>\n<html lang="ckb" dir="rtl">/);
    assert.match(m.html, /<div dir="ltr"[^>]*>042913<\/div>/);
    assert.ok(m.html.includes(PURPOSES[purpose].intro) && m.text.includes(PURPOSES[purpose].intro));
    assert.ok(m.text.includes('کۆدەکە 10 خولەک کار دەکات و تەنها یەک جار بەکاردێت.'));
    assert.ok(m.html.includes('ئەگەر تۆ داوات نەکردووە، ئەم ئیمەیڵە پشتگوێ بخە.'));
    assert.equal((m.html.match(/042913/g) || []).length, 1, 'the code once in the body');
  }
  assert.equal(PURPOSES.login.title, 'کۆدی چوونەژوورەوە');
  assert.equal(PURPOSES.signup.title, 'کۆدی پشتڕاستکردنەوەی ئیمەیڵ');
  assert.equal(PURPOSES.reset_password.title, 'کۆدی گۆڕینی وشەی نهێنی');
  assert.equal(codeEmail('login', '12<b>3456').subject, 'کۆدی چوونەژوورەوە: 123456', 'only digits ever reach the e-mail');
});

test('sendEmail reads Resend\'s answers', async () => {
  const send = answer => sendEmail(resend(() => answer).fetchFn, { apiKey: 'k', from: 'f', to: 't@x.io', subject: 's', html: 'h', text: 't', idempotencyKey: 'email-code/1' });
  assert.deepEqual(await send(reply(200, { id: 'abc' })), { ok: true, status: 200, messageId: 'abc' });
  assert.deepEqual(await send(reply(429, { statusCode: 429, name: 'rate_limit_exceeded', message: 'Too many requests.' })), { ok: false, status: 429, error: 'rate_limit_exceeded — Too many requests.' });
  assert.deepEqual(await send(reply(401, { statusCode: 401, name: 'missing_api_key', message: 'Missing API key in the authorization header' })),
    { ok: false, status: 401, error: 'missing_api_key — Missing API key in the authorization header' });
  assert.deepEqual(await send(reply(500, null)), { ok: false, status: 500, error: 'HTTP 500' });
});

test('the migration: codes hashed, plain codes gone, Resend settings in Vault, least privilege', () => {
  const sql = read('supabase/migrations/20261209220000_email_codes_hashed_resend.sql');
  assert.match(sql, /encode\(extensions\.digest\(v_code \|\| ':' \|\| v_id::text, 'sha256'\), 'hex'\)/);
  assert.match(sql, /v_row\.code_hash is distinct from encode\(extensions\.digest\(btrim\(coalesce\(p_code, ''\)\) \|\| ':' \|\| v_row\.id::text, 'sha256'\), 'hex'\)/);
  assert.match(sql, /alter table public\.ex_otp_codes drop column if exists code;/);
  assert.match(sql, /drop function if exists public\.reset_user_password\(text, text, text\);/);
  assert.match(sql, /s\.name = 'resend_api_key'/); assert.match(sql, /s\.name = 'resend_from'/);
  assert.match(sql, /'Proxo Balance <no-reply@proxobalance\.app>'/);
  assert.match(sql, /now\(\) \+ interval '10 minutes'/);
  assert.match(sql, /interval '10 minutes'\) >= 3 then/); assert.match(sql, /interval '1 hour'\) >= 10 then/);
  assert.match(sql, /p_purpose not in \('login', 'signup', 'reset_password'\)/);
  for (const fn of ['ex_email_provider()', 'ex_auth_email_code_issue(text, text, text)', 'ex_verify_otp(text, text, text)', 'ex_auth_email_code_delivery(uuid, boolean, text, text)']) {
    assert.ok(sql.includes(`revoke all on function public.${fn} from public, anon, authenticated;`), fn);
    assert.ok(sql.includes(`grant execute on function public.${fn} to service_role;`), fn);
  }
  assert.match(read('supabase/config.toml'), /\[functions\.email\]\nverify_jwt = false/);
});

test('nothing asks n8n for an e-mail code any more', () => {
  const auth = read('api-handlers/auth.js');
  const create = read('supabase/functions/admin-create-user/index.ts');
  for (const file of [auth, create]) {
    assert.doesNotMatch(file, /n8n|otp_exchange|proxopages|N8N_OTP_WEBHOOK/);
    assert.match(file, /functions\/v1\/email\/code/);
  }
  assert.match(create, /body: JSON\.stringify\(\{ email, purpose: OTP_PURPOSE \}\)/);
  assert.ok(create.indexOf('adminClient.rpc("ex_verify_otp"') < create.indexOf('adminClient.auth.admin.createUser'), 'the code is checked before the account is made');
});
