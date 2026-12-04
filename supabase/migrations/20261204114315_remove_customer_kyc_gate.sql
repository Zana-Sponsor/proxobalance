-- Identity verification (KYC) is no longer part of the customer app (no /verify screen, no
-- gate on the exchange form). Nothing may block a new exchange on a verification that the
-- customer can no longer complete, so the database rule goes with it:
--   * the trigger that refused new orders while an admin-requested verification was open;
--   * ex_kyc_exchange_blocked() now always answers false, so ex_kyc_my_status and the
--     admin list stop reporting a block.
-- Earlier verification records stay as they are (read-only history for the admin panel).

drop trigger if exists trg_ex_orders_zz_kyc_gate on public.ex_orders;
drop function if exists public.ex_orders_kyc_gate();

create or replace function public.ex_kyc_exchange_blocked(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select false;
$$;
