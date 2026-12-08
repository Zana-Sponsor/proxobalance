-- The customer app's Telegram support link, changed in the admin panel (panel → «کەیسەکانی کڕیار»).
--
-- One row, read by the app through ex_support_contact() (no sign-in needed: the sign-in screen has the button
-- too) and changed only by a super admin through ex_admin_support_link_set. Every open app is told at once
-- through ex_live_versions. The link starts as the one the app already uses.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table public.ex_support_links (
  key text primary key check (key = 'telegram'),
  -- only Telegram: this address opens on every customer's phone
  url text not null constraint ex_support_links_url_check check (
    url ~ '^https://t\.me/([A-Za-z][A-Za-z0-9_]{3,31}|\+[A-Za-z0-9_-]{6,64}|(joinchat|m)/[A-Za-z0-9_-]{4,64})(\?[A-Za-z0-9_=&%.~+-]{1,200})?$'),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null
);
comment on table public.ex_support_links is 'Where the customer app''s support button leads.';
create index ex_support_links_updated_by_idx on public.ex_support_links (updated_by);
alter table public.ex_support_links enable row level security;
revoke all on public.ex_support_links from public, anon, authenticated, service_role;
grant select on public.ex_support_links to service_role;
insert into public.ex_support_links (key, url) values ('telegram', 'https://t.me/proxo_exchange');

-- what the app reads: {"telegram": "https://t.me/…"}
create function public.ex_support_contact() returns jsonb
language sql stable security definer set search_path = '' as $fn$
  select coalesce(jsonb_object_agg(l.key, l.url), '{}'::jsonb) from public.ex_support_links l;
$fn$;
revoke all on function public.ex_support_contact() from public;
grant execute on function public.ex_support_contact() to anon, authenticated, service_role;

create function public.ex_admin_support_link_set(p_key text, p_url text, p_admin uuid) returns jsonb
language plpgsql security definer set search_path = '' as $fn$
declare l public.ex_support_links%rowtype; v_old text;
begin
  if not exists (select 1 from public.ex_profiles p where p.id = p_admin and p.role = 'super_admin' and p.is_admin and not p.is_banned) then
    raise exception 'SUPER_ADMIN_REQUIRED' using errcode = '42501';
  end if;
  select * into l from public.ex_support_links where key = p_key for update;
  if not found then raise exception 'UNKNOWN_LINK' using errcode = 'P0002'; end if;
  if l.url is distinct from p_url then
    v_old := l.url;
    update public.ex_support_links set url = p_url, updated_at = now(), updated_by = p_admin where key = p_key returning * into l;
    insert into public.ex_admin_audit_log (admin_id, action, detail)
    values (p_admin, 'support_link_set', p_key || ': ' || v_old || ' -> ' || l.url);
  end if;
  return to_jsonb(l);
end $fn$;
revoke all on function public.ex_admin_support_link_set(text, text, uuid) from public, anon, authenticated;
grant execute on function public.ex_admin_support_link_set(text, text, uuid) to service_role;

-- open apps hear of a change at once (banners.js listens to ex_live_versions)
alter table public.ex_live_versions drop constraint ex_live_versions_key_check;
alter table public.ex_live_versions add constraint ex_live_versions_key_check check (key in ('banners', 'site_controls', 'support_links'));
insert into public.ex_live_versions (key, version, changed_at) values ('support_links', 1, now());
create trigger trg_ex_support_links_live after insert or update or delete on public.ex_support_links
  for each statement execute function public.ex_live_bump('support_links');
