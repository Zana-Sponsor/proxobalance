-- Verification of the support link (supabase/migrations/*_support_link.sql) against the real database rules.
-- The block always rolls itself back, and any failed check is an error. Run it as the migration's last statement, or on its own.
do $verify$
declare
  su uuid := gen_random_uuid(); ad uuid := gen_random_uuid(); r jsonb; v bigint; bad text;
begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  insert into auth.users(id, email, raw_user_meta_data)
    select u, 'verify-' || u || '@example.invalid', '{"full_name":"Verify Fixture"}'::jsonb from unnest(array[su, ad]) u;
  insert into public.ex_profiles(id, email, full_name)
    select u, 'verify-' || u || '@example.invalid', 'Verify Fixture' from unnest(array[su, ad]) u on conflict (id) do update set full_name = excluded.full_name;
  update public.ex_profiles set role = 'super_admin' where id = su;
  update public.ex_profiles set role = 'admin' where id = ad;
  select version into v from public.ex_live_versions where key = 'support_links';

  r := public.ex_admin_support_link_set('telegram', 'https://t.me/verify_support?start=app', su);
  assert r->>'url' = 'https://t.me/verify_support?start=app' and (r->>'updated_by')::uuid = su, 'saved ' || r::text;
  assert public.ex_support_contact()->>'telegram' = 'https://t.me/verify_support?start=app', 'read';
  assert (select version = v + 1 from public.ex_live_versions where key = 'support_links'), 'live';
  assert (select count(*) = 1 from public.ex_admin_audit_log where admin_id = su and action = 'support_link_set'), 'audit';
  -- saving the same link again changes nothing
  perform public.ex_admin_support_link_set('telegram', 'https://t.me/verify_support?start=app', su);
  assert (select version = v + 1 from public.ex_live_versions where key = 'support_links'), 'same link';
  -- the other kinds of Telegram link
  perform public.ex_admin_support_link_set('telegram', u, su) from unnest(array['https://t.me/+AbCdEf123_-', 'https://t.me/joinchat/AbCdEf123', 'https://t.me/m/AbCdEf123', 'https://t.me/+9647701234567']) u;

  foreach bad in array array['http://t.me/support', 'https://t.me/', 'https://evil.example/t.me/support', 'https://t.me.evil.example/support', 'javascript:alert(1)',
    'https://t.me/support"onclick="x', 'https://t.me/a b', E'https://t.me/support\nx', 'support', ''] loop
    begin
      perform public.ex_admin_support_link_set('telegram', bad, su);
      raise exception 'ACCEPTED %', bad;
    exception when check_violation then null;
    end;
  end loop;
  begin perform public.ex_admin_support_link_set('telegram', null, su); raise exception 'ACCEPTED null'; exception when not_null_violation then null; end;
  begin perform public.ex_admin_support_link_set('telegram', 'https://t.me/other_support', ad); raise exception 'ACCEPTED admin'; exception when insufficient_privilege then null; end;
  begin perform public.ex_admin_support_link_set('other', 'https://t.me/other_support', su); raise exception 'ACCEPTED key'; exception when no_data_found then null; end;

  assert not has_table_privilege('anon', 'public.ex_support_links', 'select, insert, update, delete') and not has_table_privilege('authenticated', 'public.ex_support_links', 'select, insert, update, delete')
     and not has_table_privilege('service_role', 'public.ex_support_links', 'insert, update, delete')
     and has_function_privilege('anon', 'public.ex_support_contact()', 'execute')
     and not has_function_privilege('anon', 'public.ex_admin_support_link_set(text,text,uuid)', 'execute') and not has_function_privilege('authenticated', 'public.ex_admin_support_link_set(text,text,uuid)', 'execute'), 'rights';
  raise exception 'VERIFY_OK';
exception when others then
  if sqlerrm <> 'VERIFY_OK' then raise; end if;
end $verify$;
