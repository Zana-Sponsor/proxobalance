// whatsapp — every WhatsApp message ProxoBalance sends goes through here, to Wevlix.
//
//   POST /functions/v1/whatsapp/code   {phone, purpose, ip}
//        Called by /api/auth (api-handlers/auth.js) with the service key. Issues a code in the
//        database, sends it, records the outcome. Answers {ok, expires_at, already_sent} or
//        {ok:false, code: LOCKED | TOO_MANY_CODES | WHATSAPP_FAILED | WHATSAPP_NOT_CONFIGURED}.
//   POST /functions/v1/whatsapp/queue  {sync?, dry?}   header x-worker-key
//        Called by the database (ex_wa_worker_poke): when a message is queued, every minute while
//        any wait, and every few minutes with sync for the templates' Meta status.
//
// Platform JWT verification is off (supabase/config.toml): /code is allowed only to the service
// role, because its first call (ex_whatsapp_provider) is; /queue only with a key whose sha256 is
// active in ex_whatsapp_worker_keys. The Wevlix key is the Vault secret wevlix_api_key, read
// through ex_whatsapp_provider; no Edge Function secret is needed.
import { handleCode, handleQueue } from './core.js';

const SUPABASE_URL = (Deno.env.get('SUPABASE_URL') || '').replace(/\/$/, '');
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// PostgREST RPC with the given key, sent the same way /api/auth sends it.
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
  let body: Record<string, unknown>;
  try {
    body = await req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
  } catch {
    return json(400, { ok: false, code: 'BAD_REQUEST' });
  }

  if (path.endsWith('/whatsapp/code')) {
    const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    const key = bearer || (req.headers.get('apikey') || '').trim();
    if (!key || key.length > 2048) return json(401, { ok: false, code: 'FORBIDDEN' });
    const [status, out] = await handleCode({ body, db: database(key), fetchFn: fetch });
    return json(status, out);
  }

  if (path.endsWith('/whatsapp/queue')) {
    const key = (req.headers.get('x-worker-key') || '').trim();
    if (!key || key.length > 200 || !SERVICE_KEY) return json(401, { ok: false, code: 'FORBIDDEN' });
    const [status, out] = await handleQueue({ body, key, db: database(SERVICE_KEY), fetchFn: fetch });
    return json(status, out);
  }

  return json(404, { ok: false, code: 'NOT_FOUND' });
});
