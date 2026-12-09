// email — e-mail verification codes, sent through Resend.
//
//   POST /functions/v1/email/code   {email, purpose: login | signup | reset_password, ip}
//        Called by /api/auth (api-handlers/auth.js) and admin-create-user with the service key.
//        Issues a hashed code in the database, e-mails it, records the outcome. Answers
//        {ok, expires_at, already_sent} or {ok:false, code: LOCKED | TOO_MANY_CODES |
//        EMAIL_FAILED | EMAIL_NOT_CONFIGURED, provider_status?, provider_message?}.
//
// Platform JWT verification is off (supabase/config.toml): the route is allowed only to the
// service role, because its first call (ex_email_provider) is. The Resend key is the Vault secret
// resend_api_key, the sender the optional resend_from; no Edge Function secret is needed.
import { handleEmailCode } from './core.js';

const SUPABASE_URL = (Deno.env.get('SUPABASE_URL') || '').replace(/\/$/, '');

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// PostgREST RPC with the caller's key, sent the same way /api/auth sends it.
function database(key: string) {
  return {
    async rpc(name: string, args: Record<string, unknown>) {
      try {
        const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
          method: 'POST',
          headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(args || {}),
          signal: AbortSignal.timeout(10000)
        });
        const text = await response.text();
        let data: any = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }
        if (!response.ok) {
          return {
            data: null, status: response.status,
            error: { message: String(data?.message || data?.msg || `HTTP ${response.status}`), details: data?.details ?? null, code: data?.code ?? null }
          };
        }
        return { data, status: response.status, error: null };
      } catch (error) {
        return { data: null, status: 0, error: { message: String((error as Error)?.message || error), details: null, code: null } };
      }
    }
  };
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return json(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
  if (!SUPABASE_URL) return json(500, { ok: false, code: 'MISSING_ENV' });
  const path = new URL(req.url).pathname.replace(/\/+$/, '');
  if (!path.endsWith('/email/code')) return json(404, { ok: false, code: 'NOT_FOUND' });
  let body: Record<string, unknown>;
  try {
    body = await req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
  } catch {
    return json(400, { ok: false, code: 'BAD_REQUEST' });
  }
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const key = bearer || (req.headers.get('apikey') || '').trim();
  if (!key || key.length > 2048) return json(401, { ok: false, code: 'FORBIDDEN' });
  const [status, out] = await handleEmailCode({ body, db: database(key), fetchFn: fetch });
  return json(status, out);
});
