// The whatsapp edge function's work, without Deno: index.ts serves it, the tests (Node) drive it
// with a fake database and a fake Wevlix. Nothing here reads the environment.
//
//   handleCode   POST /whatsapp/code   from /api/auth, with the service key
//   handleQueue  POST /whatsapp/queue  from the database (ex_wa_worker_poke), with the worker key
//
// db.rpc(name, args) → { data, status, error: { message, details } | null }
// The Wevlix key and the code template come from Vault through ex_whatsapp_provider, which only
// the service role may call: for /code that call is also the check that the caller is the server.

export const WEVLIX = 'https://api.wevlix.com/v1';
export const DEFAULT_OTP_TEMPLATE = 'fcb360b0-6bee-499c-990b-8fc181dccfbd';   // proxo_otp
export const PURPOSES = new Set(['signup', 'login', 'reset', 'change_phone']);
const IRAQI_MOBILE = /^\+9647[3-9]\d{8}$/;          // the rule of ex_auth_code_issue
const E164 = /^\+[1-9]\d{7,14}$/;                     // the rule of ex_wa_normalize_phone
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What a provider answered, readable, without the code or the number.
export function providerText(result) {
  if (!result || typeof result !== 'object') return typeof result === 'string' ? result.slice(0, 300) : '';
  const parts = [result.code, result.error?.message || result.error, result.message, result.reason]
    .filter(v => typeof v === 'string' && v.trim());
  return [...new Set(parts)].join(' — ').replace(/[\r\n\t]+/g, ' ').slice(0, 300);
}
function messageIdOf(result) {
  const id = [result?.messageId, result?.data?.messageId, result?.data?.id, result?.id, result?.message?.id]
    .find(v => typeof v === 'string' && v.trim());
  return id ? id.trim().slice(0, 120) : null;
}

// The code goes in the body and in the copy-code button of proxo_otp.
export function otpComponents(code) {
  return [
    { type: 'body', parameters: [{ type: 'text', text: code }] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }
  ];
}
// A queued message's params, as the database writes them:
//   { components: [...] }        sent as they are (marketing messages)
//   { body: [...], button: [...] } body placeholders in order; button i fills url button i
export function queueComponents(params) {
  if (Array.isArray(params?.components)) return params.components;
  const text = value => ({ type: 'text', text: String(value ?? '') });
  const out = [];
  const body = Array.isArray(params?.body) ? params.body : [];
  if (body.length) out.push({ type: 'body', parameters: body.map(text) });
  const buttons = Array.isArray(params?.button) ? params.button : [];
  buttons.forEach((value, i) => out.push({ type: 'button', sub_type: 'url', index: String(i), parameters: [text(value)] }));
  return out;
}

// One template message. clientMessageId makes a retry safe: Wevlix sends it once.
//   ok        Wevlix took it (HTTP 2xx)
//   rejected  Wevlix answered no (4xx other than 408/429): the same request would fail again
//   otherwise the outcome is not known (no answer, 408, 429, 5xx)
export async function sendTemplate(fetchFn, { apiKey, to, templateId, components, clientMessageId, timeoutMs = 15000 }) {
  let response;
  try {
    response = await fetchFn(`${WEVLIX}/messages/template`, {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to, templateId, clientMessageId, ...(components?.length ? { components } : {}) }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return {
      ok: false, status: null, rejected: false,
      error: timedOut ? `Wevlix did not answer within ${timeoutMs / 1000} seconds` : `Wevlix could not be reached: ${String(error?.message || error).slice(0, 200)}`
    };
  }
  const text = await response.text().catch(() => '');
  let result = null;
  try { result = text ? JSON.parse(text) : null; } catch { result = text; }
  const refused = result && typeof result === 'object' && result.success === false;
  if (response.ok && !refused) return { ok: true, status: response.status, messageId: messageIdOf(result) };
  const s = response.status;
  return {
    ok: false, status: s,
    // a 2xx that says success:false is a no; otherwise the status decides (error bodies all say success:false)
    rejected: response.ok || (s >= 400 && s < 500 && s !== 408 && s !== 429),
    error: providerText(result) || `HTTP ${s}`
  };
}

function denied(error, status) {
  return status === 401 || status === 403 || /permission denied|forbidden|42501/i.test(`${error?.message} ${error?.code}`);
}

// ── /whatsapp/code ───────────────────────────────────────────────
// The code is made, limited and checked by the database (ex_auth_code_issue / _check: hashed,
// 5 minutes, 3 codes in 10 minutes per number, 10 an hour per IP, the 24-hour block). This sends
// it and records what Wevlix answered on the code (ex_auth_code_delivery); a code that could not
// be sent is cancelled there, so the customer can ask again at once. The code never leaves this
// function except to Wevlix.
export async function handleCode({ body, db, fetchFn }) {
  const phone = String(body?.phone ?? '');
  const purpose = String(body?.purpose ?? '');
  const ip = body?.ip == null || body.ip === '' ? null : String(body.ip).slice(0, 64);
  if (!IRAQI_MOBILE.test(phone) || !PURPOSES.has(purpose)) return [400, { ok: false, code: 'BAD_REQUEST' }];

  const provider = await db.rpc('ex_whatsapp_provider', {});
  if (provider.error) {
    if (denied(provider.error, provider.status)) return [401, { ok: false, code: 'FORBIDDEN' }];
    return [503, { ok: false, code: 'WHATSAPP_FAILED', provider_message: `Supabase could not read the WhatsApp settings: ${provider.error.message}` }];
  }
  const apiKey = provider.data?.api_key;
  const templateId = UUID.test(provider.data?.otp_template_id || '') ? provider.data.otp_template_id : DEFAULT_OTP_TEMPLATE;
  if (!apiKey) return [503, { ok: false, code: 'WHATSAPP_NOT_CONFIGURED', provider_message: 'The Wevlix API key is not in Supabase Vault (wevlix_api_key)' }];

  const issued = await db.rpc('ex_auth_code_issue', { p_phone: phone, p_purpose: purpose, p_ip: ip });
  if (issued.error) {
    if (issued.error.message === 'LOCKED') return [423, { ok: false, code: 'LOCKED', locked_until: issued.error.details || null }];
    if (issued.error.message === 'TOO_MANY_CODES') return [429, { ok: false, code: 'TOO_MANY_CODES' }];
    return [502, { ok: false, code: 'WHATSAPP_FAILED', provider_message: `Supabase could not issue a code: ${issued.error.message}` }];
  }
  const row = issued.data || {};
  // the last code is still valid: nothing new is sent until it expires
  if (row.active) return [200, { ok: true, already_sent: true, expires_at: row.expires_at || null }];
  if (!row.id || !/^\d{6}$/.test(String(row.code || ''))) {
    return [502, { ok: false, code: 'WHATSAPP_FAILED', provider_message: 'Supabase issued no code' }];
  }

  const sent = await sendTemplate(fetchFn, {
    apiKey, to: phone, templateId, components: otpComponents(String(row.code)), clientMessageId: `otp_${row.id}`, timeoutMs: 12000
  });
  const recorded = await db.rpc('ex_auth_code_delivery', {
    p_id: row.id, p_ok: sent.ok, p_message_id: sent.ok ? sent.messageId : null,
    p_error: sent.ok ? null : `${sent.status ?? 'no_response'}: ${sent.error}`
  });
  if (sent.ok) return [200, { ok: true, expires_at: row.expires_at || null }];
  return [502, {
    ok: false, code: 'WHATSAPP_FAILED',
    provider_status: sent.status == null ? 'no_response' : String(sent.status),
    provider_message: recorded.error ? `${sent.error} (and the code could not be cancelled: ${recorded.error.message})` : sent.error
  }];
}

// ── /whatsapp/queue ──────────────────────────────────────────────
// Order messages and the other queued ones (ex_whatsapp_messages). Claims a few at a time
// (ex_wa_claim: oldest first, never one another call holds), sends each with Wevlix and reports
// it (ex_wa_report: sent, or back in the queue until its 5th try). A message that fails waits for
// the next call, a minute later, so its tries are spread out. The same clientMessageId is used
// until Wevlix answers no, so a message whose outcome was unknown is never sent twice.
// { sync: true } also brings the templates' Meta status from Wevlix (ex_wa_sync_templates);
// { sync: true, dry: true } only says what Wevlix returned, and changes nothing.
export async function handleQueue({ body, key, db, fetchFn, clock = Date.now, budgetMs = 40000, batch = 5 }) {
  const started = clock();
  const ok = await db.rpc('ex_wa_key_ok', { p_key: key });
  if (ok.error || ok.data !== true) return [401, { ok: false, code: 'FORBIDDEN' }];

  const provider = await db.rpc('ex_whatsapp_provider', {});
  const apiKey = provider.data?.api_key;
  if (!apiKey) {
    await db.rpc('ex_error_log_upsert', {
      p_key: 'wa-provider-missing', p_source: 'whatsapp', p_severity: 'critical', p_operation: 'whatsapp_queue',
      p_code: 'WHATSAPP_NOT_CONFIGURED', p_message: provider.error
        ? `Supabase could not read the WhatsApp settings: ${provider.error.message}`
        : 'The Wevlix API key is not in Supabase Vault (wevlix_api_key); WhatsApp messages stay in the queue',
      p_user: null, p_metadata: {}
    });
    return [503, { ok: false, code: 'WHATSAPP_NOT_CONFIGURED' }];
  }

  const out = { ok: true, claimed: 0, sent: 0, failed: 0 };
  if (body?.sync) {
    out.templates = await syncTemplates({ db, key, apiKey, fetchFn, dry: !!body.dry });
    if (body.dry) return [200, out];
  }
  while (clock() - started < budgetMs) {
    const claimed = await db.rpc('ex_wa_claim', { p_key: key, p_limit: batch });
    if (claimed.error) { out.ok = false; out.error = claimed.error.message; break; }
    const rows = Array.isArray(claimed.data) ? claimed.data : [];
    if (!rows.length) break;
    out.claimed += rows.length;
    const results = await Promise.all(rows.map(async row => {
      // not sent at all: nothing Wevlix could fix by trying again
      const sent = !row.template_id ? { ok: false, status: 'not_sent', rejected: true, error: 'the message has no template' }
        : !E164.test(String(row.phone || '')) ? { ok: false, status: 'not_sent', rejected: true, error: 'the phone number is not valid' }
        : await sendTemplate(fetchFn, {
          apiKey, to: row.phone, templateId: row.template_id, components: queueComponents(row.params),
          clientMessageId: row.client_ref || `wa_${String(row.id).replace(/-/g, '')}`
        });
      const report = await db.rpc('ex_wa_report', {
        p_key: key, p_id: row.id, p_ok: sent.ok, p_message_id: sent.ok ? sent.messageId : null,
        p_error: sent.ok ? null : `${sent.status ?? 'no_response'}: ${sent.error}`, p_rejected: !sent.ok && !!sent.rejected
      });
      if (report.error) out.report_error = report.error.message;
      return sent.ok;
    }));
    out.sent += results.filter(Boolean).length;
    out.failed += results.filter(r => !r).length;
    // a failed message is back in the queue: it is tried again on the next call, not now
    if (results.some(r => !r) || rows.length < batch) break;
  }
  return [200, out];
}

// GET /v1/project → the project id; GET /v1/projects/{id}/whatsapp-account/templates → the list.
function listOf(result) {
  for (const list of [result, result?.data, result?.items, result?.templates, result?.data?.items, result?.data?.templates]) {
    if (Array.isArray(list)) return list;
  }
  return null;
}
async function wevlixGet(fetchFn, apiKey, path) {
  try {
    const response = await fetchFn(`${WEVLIX}${path}`, { headers: { 'x-api-key': apiKey }, signal: AbortSignal.timeout(15000) });
    const text = await response.text().catch(() => '');
    let result = null;
    try { result = text ? JSON.parse(text) : null; } catch { result = text; }
    return { status: response.status, ok: response.ok, result };
  } catch (error) {
    return { status: null, ok: false, result: null, error: String(error?.message || error).slice(0, 200) };
  }
}
const keysOf = value => (value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).slice(0, 30) : []);
export async function syncTemplates({ db, key, apiKey, fetchFn, dry = false }) {
  const fail = async (message, extra = {}) => {
    if (!dry) {
      await db.rpc('ex_error_log_upsert', {
        p_key: 'wa-template-sync', p_source: 'whatsapp', p_severity: 'warning', p_operation: 'whatsapp_templates',
        p_code: 'TEMPLATE_SYNC_FAILED', p_message: message, p_user: null, p_metadata: {}
      });
    }
    return { ok: false, error: message, ...extra };
  };
  const project = await wevlixGet(fetchFn, apiKey, '/project');
  const projectId = [project.result?.id, project.result?.data?.id, project.result?.project?.id, project.result?.data?.project?.id]
    .find(v => typeof v === 'string' && v.trim());
  if (!project.ok || !projectId) {
    return fail(`Wevlix project: ${project.error || providerText(project.result) || `HTTP ${project.status}`}`,
      dry ? { status: project.status, keys: keysOf(project.result), data_keys: keysOf(project.result?.data) } : {});
  }
  const listed = await wevlixGet(fetchFn, apiKey, `/projects/${encodeURIComponent(projectId)}/whatsapp-account/templates`);
  const items = listOf(listed.result);
  const shape = {
    status: listed.status, keys: keysOf(listed.result), data_keys: keysOf(listed.result?.data), count: items?.length ?? null,
    item_keys: keysOf(items?.[0]), readiness_keys: keysOf(items?.[0]?.readiness),
    sample: (items || []).slice(0, 10).map(t => ({ name: t?.name, status: t?.status, can_send: t?.readiness?.canSend }))
  };
  // only a list in which every template has its id and name: anything else could switch templates off
  const valid = listed.ok && Array.isArray(items) && items.every(t => t && UUID.test(String(t.id || '')) && typeof t.name === 'string' && t.name);
  if (!valid) return fail(`Wevlix templates: ${listed.error || providerText(listed.result) || `HTTP ${listed.status}, an unexpected list`}`, dry ? shape : {});
  if (dry) return { ok: true, dry: true, ...shape };
  const synced = await db.rpc('ex_wa_sync_templates', { p_key: key, p_templates: items });
  if (synced.error) return fail(`Saving the templates: ${synced.error.message}`);
  return { ok: true, count: items.length, updated: synced.data?.updated ?? null };
}
