-- E-mail codes leave n8n. Supabase issues them hashed and sends them through Resend
-- (supabase/functions/email, POST /functions/v1/email/code), the way WhatsApp codes work.
--
--  · ex_auth_email_code_issue: one live code per address and purpose (10 minutes), 3 codes in
--    10 minutes per address, 10 an hour per IP, the 24-hour block. Only sha256(code:id) is kept,
--    as in ex_auth_codes; the code itself goes once to the function that e-mails it.
--  · ex_verify_otp compares the hash. Attempts, the 5-try limit, the block and single use are
--    unchanged, and so is its signature (api/auth and admin-create-user call it).
--  · ex_auth_email_code_delivery: what Resend answered, kept on the code. A code that could not
--    be sent is cancelled at once, so the customer can ask again.
--  · The plain codes n8n stored go with their column. reset_user_password, which read them and
--    could be called with the public key, goes too: nothing calls it (passwords are reset
--    through /api/auth, reset_start / reset_verify / reset_finish).
--  · Resend settings are Vault secrets, read only by the service role (ex_email_provider):
--      resend_api_key   required, the Resend API key (re_…)
--      resend_from      optional sender; without it 'Proxo Balance <no-reply@proxobalance.app>'
--    The sender's domain must be verified in Resend.

alter table public.ex_otp_codes
  add column if not exists code_hash text,
  add column if not exists ip text,
  add column if not exists sent_at timestamptz,
  add column if not exists provider_message_id text,
  add column if not exists send_error text;
create index if not exists ex_otp_codes_ip_idx on public.ex_otp_codes (ip, created_at) where ip is not null;

-- ── Resend settings in Vault ─────────────────────────────────────
create or replace function public.ex_email_provider()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'api_key', (select s.decrypted_secret from vault.decrypted_secrets s where s.name = 'resend_api_key' limit 1),
    'from', coalesce(
      nullif(btrim((select s.decrypted_secret from vault.decrypted_secrets s where s.name = 'resend_from' limit 1)), ''),
      'Proxo Balance <no-reply@proxobalance.app>'))
$$;
revoke all on function public.ex_email_provider() from public, anon, authenticated;
grant execute on function public.ex_email_provider() to service_role;

-- ── issuing ──────────────────────────────────────────────────────
create or replace function public.ex_auth_email_code_issue(p_email text, p_purpose text, p_ip text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_ip text := nullif(left(btrim(coalesce(p_ip, '')), 64), '');
  v_id uuid := gen_random_uuid();
  v_code text;
  v_until timestamptz;
  v_live timestamptz;
begin
  if length(v_email) > 320 or v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
    raise exception 'EMAIL_INVALID' using errcode = 'P0001';
  end if;
  if p_purpose is null or p_purpose not in ('login', 'signup', 'reset_password') then
    raise exception 'PURPOSE_INVALID' using errcode = 'P0001';
  end if;

  -- one issuer at a time per address and per IP, always in this order
  perform pg_advisory_xact_lock(hashtextextended('ex_auth_email_code_issue:email:' || v_email, 0));
  if v_ip is not null then
    perform pg_advisory_xact_lock(hashtextextended('ex_auth_email_code_issue:ip:' || v_ip, 0));
  end if;

  v_until := public.ex_auth_lock_until('email:' || v_email);
  if v_until is not null then
    raise exception 'LOCKED' using errcode = 'P0001', detail = v_until::text;
  end if;
  -- the last code is still valid: no new code until it expires
  select max(expires_at) into v_live from public.ex_otp_codes
   where email = v_email and purpose = p_purpose and is_used = false and expires_at > now();
  if v_live is not null then
    return jsonb_build_object('id', null, 'code', null, 'active', true, 'expires_at', v_live);
  end if;
  if (select count(*) from public.ex_otp_codes where email = v_email and created_at > now() - interval '10 minutes') >= 3 then
    raise exception 'TOO_MANY_CODES' using errcode = 'P0001';
  end if;
  if v_ip is not null and (select count(*) from public.ex_otp_codes where ip = v_ip and created_at > now() - interval '1 hour') >= 10 then
    raise exception 'TOO_MANY_CODES' using errcode = 'P0001';
  end if;

  v_code := lpad(((('x' || encode(extensions.gen_random_bytes(4), 'hex'))::bit(32)::bigint) % 1000000)::text, 6, '0');
  insert into public.ex_otp_codes (id, email, purpose, code_hash, ip, expires_at)
  values (v_id, v_email, p_purpose, encode(extensions.digest(v_code || ':' || v_id::text, 'sha256'), 'hex'), v_ip,
          now() + interval '10 minutes');
  return jsonb_build_object('id', v_id, 'code', v_code, 'active', false, 'expires_at', now() + interval '10 minutes');
end $$;
revoke all on function public.ex_auth_email_code_issue(text, text, text) from public, anon, authenticated;
grant execute on function public.ex_auth_email_code_issue(text, text, text) to service_role;

-- ── checking: the hash instead of the plain code ─────────────────
create or replace function public.ex_verify_otp(p_email text, p_code text, p_purpose text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_row public.ex_otp_codes%rowtype; v_email text := lower(btrim(coalesce(p_email, ''))); v_fail jsonb;
begin
  if public.ex_auth_lock_until('email:' || v_email) is not null then return false; end if;
  select * into v_row from public.ex_otp_codes
   where email = v_email and is_used = false and expires_at > now()
     and (p_purpose is null or purpose = p_purpose)
   order by created_at desc limit 1 for update;
  if not found then return false; end if;
  if v_row.attempts >= 5 then
    update public.ex_otp_codes set expires_at = now() where id = v_row.id;
    return false;
  end if;
  if v_row.code_hash is null
     or v_row.code_hash is distinct from encode(extensions.digest(btrim(coalesce(p_code, '')) || ':' || v_row.id::text, 'sha256'), 'hex') then
    update public.ex_otp_codes
       set attempts = attempts + 1,
           expires_at = case when attempts + 1 >= 5 then now() else expires_at end
     where id = v_row.id;
    v_fail := public.ex_auth_fail('email:' || v_email);
    if (v_fail ->> 'locked_until') is not null then
      update public.ex_otp_codes set expires_at = now() where id = v_row.id;
    end if;
    return false;
  end if;
  update public.ex_otp_codes set is_used = true where id = v_row.id;
  perform public.ex_auth_clear('email:' || v_email);
  return true;
end $$;
revoke all on function public.ex_verify_otp(text, text, text) from public, anon, authenticated;
grant execute on function public.ex_verify_otp(text, text, text) to service_role;

-- ── what Resend answered ─────────────────────────────────────────
-- Once per code. A code that was not sent is used up, so it can never be entered and a new one
-- can be issued at once (the send limits still count it).
create or replace function public.ex_auth_email_code_delivery(p_id uuid, p_ok boolean, p_message_id text default null, p_error text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  update public.ex_otp_codes set
    sent_at = case when p_ok then now() end,
    provider_message_id = case when p_ok then left(nullif(btrim(p_message_id), ''), 120) end,
    send_error = case when p_ok then null else left(coalesce(nullif(btrim(p_error), ''), 'unknown_error'), 500) end,
    is_used = case when p_ok then is_used else true end
  where id = p_id and sent_at is null and send_error is null
  returning id into v_id;
  return jsonb_build_object('ok', v_id is not null, 'cancelled', v_id is not null and not coalesce(p_ok, false));
end $$;
revoke all on function public.ex_auth_email_code_delivery(uuid, boolean, text, text) from public, anon, authenticated;
grant execute on function public.ex_auth_email_code_delivery(uuid, boolean, text, text) to service_role;

-- ── no plain codes, ever ─────────────────────────────────────────
drop function if exists public.reset_user_password(text, text, text);
drop function if exists public.reset_user_password(text, text);
alter table public.ex_otp_codes drop column if exists code;
