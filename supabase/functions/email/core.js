// The email edge function's work, without Deno: index.ts serves it, the tests (Node) drive it
// with a fake database and a fake Resend. Nothing here reads the environment.
//
//   handleEmailCode  POST /email/code  {email, purpose, ip}  from /api/auth and admin-create-user,
//                    with the service key
//
// db.rpc(name, args) → { data, status, error: { message, details } | null }
// The Resend key and the sender come from Vault through ex_email_provider, which only the service
// role may call: that first call is also the check that the caller is the server.

export const RESEND = 'https://api.resend.com/emails';
export const DEFAULT_FROM = 'Proxo Balance <no-reply@proxobalance.app>';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// What each code is for, in the words the app uses.
export const PURPOSES = {
  login: {
    title: 'کۆدی چوونەژوورەوە',
    intro: 'بۆ چوونەژوورەوە بۆ هەژمارەکەت لە Proxo Balance ئەم کۆدە بنووسە:'
  },
  signup: {
    title: 'کۆدی پشتڕاستکردنەوەی ئیمەیڵ',
    intro: 'بۆ پشتڕاستکردنەوەی ئەم ئیمەیڵە لە Proxo Balance ئەم کۆدە بنووسە:'
  },
  reset_password: {
    title: 'کۆدی گۆڕینی وشەی نهێنی',
    intro: 'بۆ دانانی وشەی نهێنیی نوێ لە Proxo Balance ئەم کۆدە بنووسە:'
  }
};
const NOTES = [
  'کۆدەکە 10 خولەک کار دەکات و تەنها یەک جار بەکاردێت.',
  'کۆدەکە بە کەس مەدە؛ Proxo Balance هەرگیز داوای ئەم کۆدەت لێ ناکات.',
  'ئەگەر تۆ داوات نەکردووە، ئەم ئیمەیڵە پشتگوێ بخە.'
];
const FONT = "Tahoma,'Segoe UI',Arial,sans-serif";

// The e-mail: right to left, the code left to right in a box, and the same in plain text.
export function codeEmail(purpose, code) {
  const p = PURPOSES[purpose];
  const digits = String(code).replace(/\D/g, '').slice(0, 6);
  const subject = `${p.title}: ${digits}`;
  const html = `<!doctype html>
<html lang="ckb" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${p.title}</title></head>
<body style="margin:0;padding:0;background:#f4f6fa;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6fa;padding:24px 12px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" dir="rtl" style="max-width:480px;background:#ffffff;border:1px solid #e8edf3;border-radius:16px;">
<tr><td style="padding:28px 28px 8px;font-family:${FONT};text-align:right;color:#171d28;">
<div style="font-size:15px;font-weight:bold;color:#1685fa;" dir="ltr" align="right">Proxo Balance</div>
<h1 style="margin:16px 0 8px;font-size:20px;line-height:1.6;font-weight:bold;">${p.title}</h1>
<p style="margin:0;font-size:15px;line-height:1.9;color:#475467;">${p.intro}</p>
</td></tr>
<tr><td align="center" style="padding:16px 28px;">
<div dir="ltr" style="display:inline-block;padding:14px 24px;border-radius:12px;background:#eef6ff;color:#0b5ed7;font-family:'Courier New',Consolas,monospace;font-size:32px;font-weight:bold;letter-spacing:8px;">${digits}</div>
</td></tr>
<tr><td style="padding:0 28px 28px;font-family:${FONT};text-align:right;font-size:13px;line-height:1.9;color:#667085;">
${NOTES.map(n => `<p style="margin:0 0 6px;">${n}</p>`).join('\n')}
</td></tr>
</table>
<p style="margin:16px 0 0;font-family:${FONT};font-size:12px;color:#98a2b3;" dir="ltr">proxobalance.app</p>
</td></tr></table>
</body></html>`;
  const text = [p.title, '', p.intro, '', digits, '', ...NOTES, '', 'Proxo Balance · proxobalance.app'].join('\n');
  return { subject, html, text };
}

// What Resend answered, readable, without the code.
export function providerText(result) {
  if (!result || typeof result !== 'object') return typeof result === 'string' ? result.slice(0, 300) : '';
  const parts = [result.name, result.error?.message || result.error, result.message]
    .filter(v => typeof v === 'string' && v.trim());
  return [...new Set(parts)].join(' — ').replace(/[\r\n\t]+/g, ' ').slice(0, 300);
}

// One e-mail. Idempotency-Key: Resend sends it at most once, even if the request is repeated.
export async function sendEmail(fetchFn, { apiKey, from, to, subject, html, text, idempotencyKey, timeoutMs = 12000 }) {
  let response;
  try {
    response = await fetchFn(RESEND, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ from, to: [to], subject, html, text }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return {
      ok: false, status: null,
      error: timedOut ? `Resend did not answer within ${timeoutMs / 1000} seconds` : `Resend could not be reached: ${String(error?.message || error).slice(0, 200)}`
    };
  }
  const body = await response.text().catch(() => '');
  let result = null;
  try { result = body ? JSON.parse(body) : null; } catch { result = body; }
  const id = typeof result?.id === 'string' && result.id.trim() ? result.id.trim().slice(0, 120) : null;
  if (response.ok && id) return { ok: true, status: response.status, messageId: id };
  return { ok: false, status: response.status, error: providerText(result) || (response.ok ? 'Resend gave no e-mail id' : `HTTP ${response.status}`) };
}

function denied(error, status) {
  return status === 401 || status === 403 || /permission denied|forbidden|42501/i.test(`${error?.message} ${error?.code}`);
}

// The code is made, limited and checked by the database (ex_auth_email_code_issue / ex_verify_otp:
// hashed, 10 minutes, 3 codes in 10 minutes per address, 10 an hour per IP, the 24-hour block).
// This e-mails it and records what Resend answered on the code (ex_auth_email_code_delivery); a code
// that could not be sent is cancelled there. The code never leaves this function except to Resend.
export async function handleEmailCode({ body, db, fetchFn }) {
  const email = String(body?.email ?? '').trim().toLowerCase();
  const purpose = String(body?.purpose ?? '');
  const ip = body?.ip == null || body.ip === '' ? null : String(body.ip).slice(0, 64);
  if (email.length > 320 || !EMAIL.test(email) || !Object.hasOwn(PURPOSES, purpose)) return [400, { ok: false, code: 'BAD_REQUEST' }];

  const provider = await db.rpc('ex_email_provider', {});
  if (provider.error) {
    if (denied(provider.error, provider.status)) return [401, { ok: false, code: 'FORBIDDEN' }];
    return [503, { ok: false, code: 'EMAIL_FAILED', provider_message: `Supabase could not read the e-mail settings: ${provider.error.message}` }];
  }
  const apiKey = provider.data?.api_key;
  const from = String(provider.data?.from || '').trim() || DEFAULT_FROM;
  if (!apiKey) return [503, { ok: false, code: 'EMAIL_NOT_CONFIGURED', provider_message: 'The Resend API key is not in Supabase Vault (resend_api_key)' }];

  const issued = await db.rpc('ex_auth_email_code_issue', { p_email: email, p_purpose: purpose, p_ip: ip });
  if (issued.error) {
    if (issued.error.message === 'LOCKED') return [423, { ok: false, code: 'LOCKED', locked_until: issued.error.details || null }];
    if (issued.error.message === 'TOO_MANY_CODES') return [429, { ok: false, code: 'TOO_MANY_CODES' }];
    if (issued.error.message === 'EMAIL_INVALID') return [400, { ok: false, code: 'BAD_REQUEST' }];
    return [502, { ok: false, code: 'EMAIL_FAILED', provider_message: `Supabase could not issue a code: ${issued.error.message}` }];
  }
  const row = issued.data || {};
  // the last code is still valid: nothing new is sent until it expires
  if (row.active) return [200, { ok: true, already_sent: true, expires_at: row.expires_at || null }];
  if (!row.id || !/^\d{6}$/.test(String(row.code || ''))) {
    return [502, { ok: false, code: 'EMAIL_FAILED', provider_message: 'Supabase issued no code' }];
  }

  const sent = await sendEmail(fetchFn, { apiKey, from, to: email, ...codeEmail(purpose, row.code), idempotencyKey: `email-code/${row.id}` });
  const recorded = await db.rpc('ex_auth_email_code_delivery', {
    p_id: row.id, p_ok: sent.ok, p_message_id: sent.ok ? sent.messageId : null,
    p_error: sent.ok ? null : `${sent.status ?? 'no_response'}: ${sent.error}`
  });
  if (sent.ok) return [200, { ok: true, expires_at: row.expires_at || null }];
  return [502, {
    ok: false, code: 'EMAIL_FAILED',
    provider_status: sent.status == null ? 'no_response' : String(sent.status),
    provider_message: recorded.error ? `${sent.error} (and the code could not be cancelled: ${recorded.error.message})` : sent.error
  }];
}
