-- The Wevlix key is in Vault (wevlix_api_key, saved 2026-12-09 18:30 UTC by
-- ex_whatsapp_provider_seed from the server's environment) and /api/auth no longer copies it, so
-- the copier goes. To change the key later: Supabase Dashboard → Project Settings → Vault, the
-- secret wevlix_api_key. The code template can be set the same way (wevlix_otp_template_id);
-- without it proxo_otp is used.
--
-- The templates' Meta status is no longer refreshed (n8n did it with a Wevlix dashboard login;
-- the project API key cannot list templates). ex_wa_sync_templates stays for when it is needed.
drop function if exists public.ex_whatsapp_provider_seed(text, text);
