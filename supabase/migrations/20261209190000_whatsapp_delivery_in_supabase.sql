-- WhatsApp sending moves into Supabase (supabase/functions/whatsapp), off Vercel and off n8n.
--
--  · Codes. /api/auth calls functions/v1/whatsapp/code. The function issues the code here
--    (ex_auth_code_issue: hashed, 5 minutes, send limits; unchanged), sends it with Wevlix and
--    records the outcome on the code (ex_auth_code_delivery). A code that could not be sent is
--    cancelled at once, so the customer can ask for a new one instead of being told for five
--    minutes that one is on its way. Checking a code is unchanged (ex_auth_code_check).
--  · Order messages (ex_whatsapp_messages). n8n claimed and sent them every minute; now the
--    database calls functions/v1/whatsapp/queue when a message is queued, and every minute while
--    any wait (ex_wa_worker_poke). Its key is the Vault secret wa_worker_key, its sha256 a row of
--    ex_whatsapp_worker_keys; n8n's key is switched off, so the two can never both send.
--    Each message keeps one clientMessageId (client_ref) until Wevlix refuses it, so a message
--    whose outcome was not known is not sent twice; a refused one gets a new, random one.
--  · The Wevlix key is the Vault secret wevlix_api_key, readable only by the service role
--    (ex_whatsapp_provider). It is copied once from the server's environment
--    (ex_whatsapp_provider_seed, never overwrites), without passing through anyone.

-- ── Wevlix settings in Vault ─────────────────────────────────────
create or replace function public.ex_whatsapp_provider()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'api_key', (select s.decrypted_secret from vault.decrypted_secrets s where s.name = 'wevlix_api_key' limit 1),
    'otp_template_id', coalesce(
      (select s.decrypted_secret from vault.decrypted_secrets s where s.name = 'wevlix_otp_template_id' limit 1),
      'fcb360b0-6bee-499c-990b-8fc181dccfbd'))   -- proxo_otp
$$;

create or replace function public.ex_whatsapp_provider_seed(p_api_key text, p_otp_template text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_key boolean := false; v_template boolean := false;
begin
  perform pg_advisory_xact_lock(hashtext('ex_whatsapp_provider_seed'));
  if length(btrim(coalesce(p_api_key, ''))) between 8 and 500
     and not exists (select 1 from vault.secrets where name = 'wevlix_api_key') then
    perform vault.create_secret(btrim(p_api_key), 'wevlix_api_key',
      'Wevlix project API key: WhatsApp codes and order messages (edge function whatsapp, through ex_whatsapp_provider)');
    v_key := true;
  end if;
  if coalesce(p_otp_template, '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     and not exists (select 1 from vault.secrets where name = 'wevlix_otp_template_id') then
    perform vault.create_secret(lower(p_otp_template), 'wevlix_otp_template_id', 'Wevlix template of the WhatsApp code (proxo_otp)');
    v_template := true;
  end if;
  return jsonb_build_object('api_key_saved', v_key, 'otp_template_saved', v_template);
end $$;

revoke all on function public.ex_whatsapp_provider() from public, anon, authenticated;
revoke all on function public.ex_whatsapp_provider_seed(text, text) from public, anon, authenticated;
grant execute on function public.ex_whatsapp_provider() to service_role;
grant execute on function public.ex_whatsapp_provider_seed(text, text) to service_role;

-- ── codes: what Wevlix answered ──────────────────────────────────
alter table public.ex_auth_codes
  add column if not exists sent_at timestamptz,
  add column if not exists provider_message_id text,
  add column if not exists send_error text;

-- Once per code. A code that was not sent is used up (consumed_at), so it can never be entered
-- and ex_auth_code_issue gives a new one at once (the send limits still count it).
create or replace function public.ex_auth_code_delivery(p_id uuid, p_ok boolean, p_message_id text default null, p_error text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  update public.ex_auth_codes set
    sent_at = case when p_ok then now() end,
    provider_message_id = case when p_ok then left(nullif(btrim(p_message_id), ''), 120) end,
    send_error = case when p_ok then null else left(coalesce(nullif(btrim(p_error), ''), 'unknown_error'), 500) end,
    consumed_at = case when p_ok then consumed_at else coalesce(consumed_at, now()) end
  where id = p_id and sent_at is null and send_error is null
  returning id into v_id;
  return jsonb_build_object('ok', v_id is not null, 'cancelled', v_id is not null and not coalesce(p_ok, false));
end $$;
revoke all on function public.ex_auth_code_delivery(uuid, boolean, text, text) from public, anon, authenticated;
grant execute on function public.ex_auth_code_delivery(uuid, boolean, text, text) to service_role;

-- ── the queue ────────────────────────────────────────────────────
alter table public.ex_whatsapp_messages add column if not exists client_ref text;

create or replace function public.ex_wa_key_ok(p_key text)
returns boolean language sql stable security definer set search_path = '' as $$
  select p_key is not null and exists (select 1 from public.ex_whatsapp_worker_keys k
    where k.active and k.key_hash = encode(extensions.digest(p_key, 'sha256'), 'hex'))
$$;
revoke all on function public.ex_wa_key_ok(text) from public, anon, authenticated;
grant execute on function public.ex_wa_key_ok(text) to service_role;

create or replace function public.ex_wa_claim(p_key text, p_limit integer default 20)
returns setof public.ex_whatsapp_messages language plpgsql security definer set search_path = '' as $$
begin
  if not public.ex_wa_key_ok(p_key) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  -- give up on rows that keep failing
  update public.ex_whatsapp_messages set status = 'failed', updated_at = now(),
         last_error = coalesce(last_error, 'max_attempts')
   where status in ('queued','sending') and attempts >= 5;
  return query
  update public.ex_whatsapp_messages m
     set status = 'sending', attempts = m.attempts + 1, claimed_at = now(), updated_at = now(),
         client_ref = coalesce(m.client_ref, 'wa_' || replace(m.id::text, '-', '') || '_' || encode(extensions.gen_random_bytes(4), 'hex'))
   where m.id in (
     select x.id from public.ex_whatsapp_messages x
      where (x.status = 'queued' or (x.status = 'sending' and x.claimed_at < now() - interval '10 minutes'))
        and x.attempts < 5
      order by x.created_at
      limit greatest(1, least(coalesce(p_limit, 20), 50))
      for update skip locked)
  returning m.*;
end $$;

-- p_rejected: Wevlix answered no, so the next try gets a new clientMessageId. Without it (no
-- answer, 429, 5xx) the next try repeats the same one and Wevlix sends the message at most once.
drop function if exists public.ex_wa_report(text, uuid, boolean, text, text);
create function public.ex_wa_report(p_key text, p_id uuid, p_ok boolean, p_message_id text default null, p_error text default null, p_rejected boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_row public.ex_whatsapp_messages;
begin
  if not public.ex_wa_key_ok(p_key) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  update public.ex_whatsapp_messages m set
    status = case when p_ok then 'sent' when m.attempts >= 5 then 'failed' else 'queued' end,
    wevlix_message_id = coalesce(p_message_id, m.wevlix_message_id),
    last_error = case when p_ok then null else left(coalesce(p_error, 'unknown_error'), 1000) end,
    sent_at = case when p_ok then now() else m.sent_at end,
    client_ref = case when not p_ok and coalesce(p_rejected, false) then null else m.client_ref end,
    updated_at = now()
  where m.id = p_id and m.status = 'sending'
  returning * into v_row;
  return jsonb_build_object('ok', v_row.id is not null, 'id', v_row.id, 'status', v_row.status);
end $$;

-- only the edge function calls these now (n8n called them with the public key)
revoke all on function public.ex_wa_claim(text, integer) from public, anon, authenticated;
revoke all on function public.ex_wa_report(text, uuid, boolean, text, text, boolean) from public, anon, authenticated;
revoke all on function public.ex_wa_sync_templates(text, jsonb) from public, anon, authenticated;
grant execute on function public.ex_wa_claim(text, integer) to service_role;
grant execute on function public.ex_wa_report(text, uuid, boolean, text, text, boolean) to service_role;
grant execute on function public.ex_wa_sync_templates(text, jsonb) to service_role;

-- the edge function's key: made here, so it is in no file; n8n's key stops working
do $$
declare v_key text;
begin
  if not exists (select 1 from vault.secrets where name = 'wa_worker_key') then
    v_key := encode(extensions.gen_random_bytes(32), 'hex');
    perform vault.create_secret(v_key, 'wa_worker_key',
      'Sent by the database to the whatsapp edge function (ex_wa_worker_poke); its sha256 is in ex_whatsapp_worker_keys');
    insert into public.ex_whatsapp_worker_keys (key_hash, label, active)
    values (encode(extensions.digest(v_key, 'sha256'), 'hex'), 'Supabase edge function whatsapp', true);
  end if;
  update public.ex_whatsapp_worker_keys set active = false where label like 'n8n%' and active;
end $$;

-- Asks the edge function to send what waits (p_sync: and to refresh the templates). Does nothing
-- while the Wevlix key is not in Vault, or when nothing waits; never fails the caller.
create or replace function public.ex_wa_worker_poke(p_sync boolean default false)
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_key text; v_id bigint;
begin
  select s.decrypted_secret into v_key from vault.decrypted_secrets s where s.name = 'wa_worker_key' limit 1;
  if v_key is null or not exists (select 1 from vault.secrets where name = 'wevlix_api_key') then return null; end if;
  if not coalesce(p_sync, false) and not exists (
      select 1 from public.ex_whatsapp_messages
       where (status = 'queued' or (status = 'sending' and claimed_at < now() - interval '10 minutes')) and attempts < 5) then
    return null;
  end if;
  select net.http_post(
    url := 'https://pycxuugoblkslvwebxuu.supabase.co/functions/v1/whatsapp/queue',
    body := jsonb_build_object('sync', coalesce(p_sync, false)),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-worker-key', v_key),
    timeout_milliseconds := 60000
  ) into v_id;
  return v_id;
exception when others then
  return null;
end $$;
revoke all on function public.ex_wa_worker_poke(boolean) from public, anon, authenticated;
grant execute on function public.ex_wa_worker_poke(boolean) to service_role;

-- a new message goes out at once (pg_net sends after the commit, so it is there to claim)
create or replace function public.ex_wa_poke_on_insert()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform public.ex_wa_worker_poke(false);
  return null;
end $$;
revoke all on function public.ex_wa_poke_on_insert() from public, anon, authenticated;
drop trigger if exists trg_ex_wa_poke on public.ex_whatsapp_messages;
create trigger trg_ex_wa_poke after insert on public.ex_whatsapp_messages
  for each statement execute function public.ex_wa_poke_on_insert();

-- the panel's «retry» sends at once too
create or replace function public.ex_admin_whatsapp_retry(p_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_row public.ex_whatsapp_messages;
begin
  if not (public.is_ex_admin() or public.ex_staff_has('approve_orders')) then
    raise exception 'ADMIN_REQUIRED' using errcode = '42501';
  end if;
  update public.ex_whatsapp_messages
     set status = 'queued', attempts = 0, last_error = null, claimed_at = null, updated_at = now()
   where id = p_id and status = 'failed'
  returning * into v_row;
  if v_row.id is null then raise exception 'NOT_RETRYABLE' using errcode = '22023'; end if;
  perform public.ex_wa_worker_poke(false);
  return jsonb_build_object('ok', true, 'id', v_row.id, 'status', v_row.status);
end $$;

-- what waits, and every retry, every minute (instead of n8n's poll)
do $$
begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'ex-whatsapp-worker';
  perform cron.schedule('ex-whatsapp-worker', '* * * * *', 'select public.ex_wa_worker_poke(false)');
end $$;
