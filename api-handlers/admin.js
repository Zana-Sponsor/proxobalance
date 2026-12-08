// ─────────────────────────────────────────────────────────────
// /api/admin  —  privileged operations, service-role only
//
// The service-role key NEVER reaches the browser. Every request is
// authenticated with the caller's own Supabase access token, and the
// caller must be an admin in ex_profiles before anything runs.
//
// Request:  POST /api/admin
//           Authorization: Bearer <supabase access_token>
//           { "action": "approve_order", "payload": { ... } }
//
// Response: 200 { ok: true,  data: ... }
//           4xx/5xx { ok: false, error: "...", code: "..." }
// ─────────────────────────────────────────────────────────────
import { createClient } from '@supabase/supabase-js';
import { payoutPlan } from './_lib/payout-rounding.js';
import { extractExpectedReference } from './_lib/receipt-verification.js';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://pycxuugoblkslvwebxuu.supabase.co';
const SERVICE_KEY  = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

// Lazy initialization so missing environment variables do not crash server boot
let dbClient = null;
function getDb() {
  if (!dbClient) {
    if (!SUPABASE_URL || !SERVICE_KEY) {
      throw Object.assign(new Error('Server is not configured'), { status: 500, code: 'missing_env' });
    }
    dbClient = createClient(SUPABASE_URL, SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
  }
  return dbClient;
}

const db = new Proxy({}, {
  get(_, prop) {
    const client = getDb();
    const val = client[prop];
    return typeof val === 'function' ? val.bind(client) : val;
  }
});

const STATUS_PENDING  = 'چاوەڕوانە';
const STATUS_APPROVED = 'پەسەندکرا';
const STATUS_REJECTED = 'ڕەتکرا';
const STATUS_NEEDS_CORRECTION = 'پێویستی بە ڕاستکردنەوەیە';
const STATUS_CORRECTED = 'ڕاستکراوەتەوە';
const STATUS_REVIEW = 'لەژێر پێداچوونەوەدایە';
const STATUS_CANCELLED = 'هەڵوەشێنرایەوە';
const REVIEWABLE_ORDER_STATUSES = new Set([STATUS_PENDING, STATUS_CORRECTED, STATUS_REVIEW]);
const SUPPORT_STATUSES = new Set(['open', 'in_progress', 'resolved', 'closed']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = value => typeof value === 'string' && UUID.test(value);

// every pause switch of the customer site (ex_site_controls.key)
const SITE_KEYS = ['site', 'home', 'exchange', 'transactions', 'correction', 'rating', 'balance', 'balance_history',
  'support', 'verify', 'whatsapp', 'changes', 'rules', 'profile', 'signup', 'login',
  'name', 'phone', 'email', 'password', 'delete'];
// «بڕی گەڕێندراو»: a display switch in the same table. It has no pause message and no working hours.
const REFUND_AMOUNT_KEY = 'refund_amount';

// A Telegram address in any form people copy (@name, t.me/name, https://telegram.me/name, name.t.me, a phone number,
// tg://resolve?domain=name) → the one form the app opens, or null. The same rule is a check on ex_support_links.url.
const TELEGRAM_LINK = /^https:\/\/t\.me\/(?:[A-Za-z][A-Za-z0-9_]{3,31}|\+[A-Za-z0-9_-]{6,64}|(?:joinchat|m)\/[A-Za-z0-9_-]{4,64})(?:\?[A-Za-z0-9_=&%.~+-]{1,200})?$/;
function telegramLink(value) {
  if (typeof value !== 'string' || value.length > 400) return null;
  const text = value.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').trim();   // without the marks a copied link drags along
  const path = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/@?(.+)$/i.exec(text)?.[1]
    || /^(?:https?:\/\/)?([a-z0-9_]{4,32})\.t\.me\/?$/i.exec(text)?.[1]
    || /^tg:\/{0,2}resolve\/?\?domain=([a-z0-9_]+)$/i.exec(text)?.[1]
    || /^@?([a-z][a-z0-9_]{3,31})$/i.exec(text)?.[1]
    || /^\+\d{8,15}$/.exec(text.replace(/[\s()-]/g, ''))?.[0];
  const link = path ? 'https://t.me/' + path.replace(/\/+(?=\?|$)/, '') : '';
  return TELEGRAM_LINK.test(link) ? link : null;
}

// ── banners ─────────────────────────────────────────────────────
const BANNER_KINDS = ['slide', 'popup'];
const BANNER_SECTIONS = ['home', 'exchange', 'transactions', 'changes', 'rules', 'profile', 'support', 'verify', 'balance'];
const BANNER_SIZE = { slide: [1200, 500], popup: [720, 900] };
// checked columns for ex_banners from what the panel sent; throws a Kurdish 400 otherwise
function bannerRow(p) {
  const kind = p.kind;
  if (!BANNER_KINDS.includes(kind)) throw { status: 400, code: 'bad_input', message: 'kind is required' };
  const image_path = String(p.image_path || '');
  const folder = kind === 'slide' ? 'slides' : 'popups';
  if (!new RegExp('^' + folder + '/[0-9a-f-]{36}\\.webp$').test(image_path)) throw { status: 400, code: 'bad_input', message: 'وێنە هەڵبژێرە' };
  const [image_w, image_h] = BANNER_SIZE[kind];
  const action_type = ['none', 'section', 'url'].includes(p.action_type) ? p.action_type : 'none';
  let action_section = null, action_url = null;
  if (action_type === 'section') {
    if (!BANNER_SECTIONS.includes(p.action_section)) throw { status: 400, code: 'bad_input', message: 'بەشێک هەڵبژێرە' };
    action_section = p.action_section;
  }
  if (action_type === 'url') {
    const url = String(p.action_url || '').trim();
    let ok = false;
    try { ok = new URL(url).protocol === 'https:' && url.length <= 500 && !/\s/.test(url); } catch { ok = false; }
    if (!ok) throw { status: 400, code: 'bad_input', message: 'لینکەکە دەبێت بە https:// دەست پێبکات' };
    action_url = url;
  }
  let places = [];
  if (kind === 'popup') {
    places = [...new Set((Array.isArray(p.places) ? p.places : []).filter(x => BANNER_SECTIONS.includes(x)))];
    if (!places.length) throw { status: 400, code: 'bad_input', message: 'لانیکەم یەک بەش هەڵبژێرە بۆ پیشاندان' };
  }
  return { kind, image_path, image_w, image_h, action_type, action_section, action_url, places, is_active: p.is_active !== false };
}
const REFUND_REPORT_PAGE_SIZE = 100;
const REFUND_ORDER_FIELDS = 'id,order_code,user_id,amount,total,from_method,to_method,status,balance_refunded_at,payout_iqd,payout_rounding_iqd,payout_settlement_id';
const BAGHDAD_CALENDAR = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
  timeZone:'Asia/Baghdad',year:'numeric',month:'2-digit',day:'2-digit',era:'short'
});

function refundReportDate(value) {
  if(value==null||value==='')return null;
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value.startsWith('0000'))
    throw {status:400,code:'invalid_report_date',message:'Use a valid YYYY-MM-DD report date'};
  const timestamp=Date.parse(value+'T00:00:00.000Z');
  if(!Number.isFinite(timestamp)||new Date(timestamp).toISOString().slice(0,10)!==value)
    throw {status:400,code:'invalid_report_date',message:'Use a valid YYYY-MM-DD report date'};
  return timestamp;
}

// Resolve the start of a Baghdad calendar day with its actual timezone rules.
// Comparing dates also handles historical midnight clock changes correctly.
function baghdadDayStart(timestamp) {
  const targetDate=new Date(timestamp);
  const target=targetDate.getUTCFullYear()*10000+(targetDate.getUTCMonth()+1)*100+targetDate.getUTCDate();
  let low=timestamp-172800000,high=timestamp+172800000;
  while(low<high){
    const middle=Math.floor((low+high)/2);
    const parts=Object.fromEntries(BAGHDAD_CALENDAR.formatToParts(middle).map(p=>[p.type,p.value]));
    const year=parts.era==='BC'?1-Number(parts.year):Number(parts.year);
    const day=year*10000+Number(parts.month)*100+Number(parts.day);
    if(day<target)low=middle+1;else high=middle;
  }
  return new Date(low).toISOString();
}

async function balanceRelationRows(table,fields,ids) {
  const batches=[];
  for(let start=0;start<ids.length;start+=100)
    batches.push(db.from(table).select(fields).in('id',ids.slice(start,start+100)));
  const results=await Promise.all(batches);
  for(const result of results){
    if(result.error)throw result.error;
    if(!Array.isArray(result.data))throw {status:500,code:'refund_details_unavailable',message:'Refund details could not be loaded'};
  }
  return results.flatMap(result=>result.data);
}

async function balanceRefundOrders(rows) {
  const ids=[...new Set(rows.map(row=>row.order_id).filter(Boolean))];
  const data=await balanceRelationRows('ex_orders',REFUND_ORDER_FIELDS,ids);
  return Object.fromEntries(data.map(order=>[order.id,order]));
}

function validApprovalTimestamp(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || match[1].startsWith('0000') || Number(match[2]) > 23 ||
      Number(match[3]) > 59 || Number(match[4]) > 59) return false;
  const day = Date.parse(match[1] + 'T00:00:00.000Z');
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === match[1] &&
    Number.isFinite(Date.parse(value));
}

function validSettlementReceipt(order, value) {
  const prefix = SUPABASE_URL + '/storage/v1/object/public/receipts/' + order.user_id + '/';
  return typeof value === 'string' && value.length > prefix.length && value.length <= 2000 &&
    value.startsWith(prefix) && !/[\s\u0000-\u001f\u007f?#\\]/.test(value) && !/\.\.|%2e|%2f|%5c/i.test(value.slice(prefix.length));
}

function smartReceiptError(error) {
  const message=String(error?.message||'');
  const known=[
    ['STAFF_PERMISSION_REQUIRED',403,'staff_permission_required','مۆڵەتی پشکنینی پسووڵەی پارەدانەت نییە'],
    ['ORDER_NOT_FOUND',404,'not_found','Order not found'],
    ['ORDER_NOT_ELIGIBLE_FOR_SMART_RECEIPT',409,'receipt_not_eligible','ئەم مامەڵەیە ئێستا بۆ پشکنینی پسووڵە ئامادە نییە'],
    ['SMART_RECEIPT_STALE_AMOUNT',409,'receipt_amount_stale','بڕی مامەڵە گۆڕاوە؛ پەڕەکە نوێ بکەرەوە'],
    ['SMART_RECEIPT_AMOUNT_MISMATCH',400,'receipt_amount_mismatch','بڕی چاوەڕوانکراوی پشکنین لەگەڵ پلانەکە ناگونجێت'],
    ['SMART_RECEIPT_NOTE_STALE',409,'receipt_note_stale','تێبینی داواکاری گۆڕاوە؛ دووبارە پشکنین دەستپێبکە'],
    ['INVALID_PAYOUT_RECEIPT',400,'invalid_receipt','شوێنی پسووڵەی پارەدان دروست نییە'],
    ['INVALID_SMART_RECEIPT_REQUEST',400,'bad_input','زانیاریی پشکنینی پسووڵە تەواو یان دروست نییە'],
    ['SMART_RECEIPT_REVIEW_REASON_REQUIRED',400,'review_reason_required','هۆکاری پشکنینی دەستی لە ١٠ تا ٣٠٠ پیت بنووسە'],
    ['SMART_RECEIPT_NOT_REVIEWABLE',409,'receipt_not_reviewable','ئەم دەرئەنجامە ناتوانرێت بە پشکنینی دەستی تۆمار بکرێت'],
    ['SMART_RECEIPT_ALREADY_REVIEWED',409,'receipt_already_reviewed','پشکنینی دەستی بۆ ئەم پسووڵەیە پێشتر تۆمار کراوە'],
    ['SMART_RECEIPT_VERIFICATION_REQUIRED',409,'receipt_verification_required','پسووڵەی بارکراو دەبێت لە بەشی پشکنینی زیرەکدا پشکنرێت'],
    ['SMART_RECEIPT_OCR_PENDING',409,'receipt_ocr_pending','خوێندنەوەی پسووڵە هێشتا تەواو نەبووە'],
    ['SMART_RECEIPT_ID_MISMATCH',409,'receipt_id_mismatch','ژمارەی مامەڵەی پسووڵە لەگەڵ ژمارەی تێبینی بانکی ناگونجێت؛ پەسەندکردن ڕاگیراوە'],
    ['SMART_RECEIPT_MANUAL_REVIEW_REQUIRED',409,'receipt_manual_review_required','پێش پەسەندکردن، پشکنینی دەستی لە بەشی پسووڵە تۆمار بکە'],
    ['SMART_RECEIPT_STALE',409,'receipt_verification_stale','بڕ، تێبینی یان پسووڵە گۆڕاوە؛ دووبارە پشکنینی پسووڵە بکە']
  ];
  const match=known.find(([needle])=>message.includes(needle));
  if(match)return {status:match[1],code:match[2],message:match[3]};
  if(['PGRST202','42883','42703','42P01'].includes(error?.code))
    return {status:503,code:'receipt_verification_unavailable',message:'پشکنینی پسووڵە بەردەست نییە؛ migration و خزمەتگوزارەکە دەبێت ئامادە بن'};
  return {status:500,code:'receipt_verification_failed',message:'پشکنینی پسووڵە سەرکەوتوو نەبوو؛ دەرئەنجامی پشکنین پشتڕاست نەکرایەوە'};
}

function settlementError(error) {
  const message = String(error?.message || '');
  if (error?.code === '42501' || message.includes('STAFF_PERMISSION_REQUIRED'))
    return {status:403,code:'staff_permission_required',message:'مۆڵەتی پەسەندکردنی ئەم داواکارییەت نییە'};
  const known = [
    ['SMART_RECEIPT_VERIFICATION_REQUIRED',409,'receipt_verification_required','پسووڵەی بارکراو دەبێت لە بەشی پشکنینی زیرەکدا پشکنرێت'],
    ['SMART_RECEIPT_OCR_PENDING',409,'receipt_ocr_pending','خوێندنەوەی پسووڵە هێشتا تەواو نەبووە'],
    ['SMART_RECEIPT_STALE',409,'receipt_verification_stale','بڕ، تێبینی یان پسووڵە گۆڕاوە؛ دووبارە پشکنینی پسووڵە بکە'],
    ['SMART_RECEIPT_ID_MISMATCH',409,'receipt_id_mismatch','ژمارەی مامەڵەی پسووڵە لەگەڵ ژمارەی تێبینی بانکی ناگونجێت؛ پەسەندکردن ڕاگیراوە'],
    ['SMART_RECEIPT_MANUAL_REVIEW_REQUIRED',409,'receipt_manual_review_required','پێش پەسەندکردن، پشکنینی دەستی لە بەشی پسووڵە تۆمار بکە'],
    ['ORDER_SETTLEMENT_STALE',409,'approval_stale','داواکارییەکە گۆڕاوە؛ نوێی بکەرەوە و بڕی ناردنەکە دووبارە بپشکنە'],
    ['ORDER_ALREADY_DECIDED',409,'already_decided','ئەم داواکارییە پێشتر بڕیاری لەسەر دراوە'],
    ['SETTLEMENT_REQUEST_KEY_CONFLICT',409,'approval_request_conflict','ئەم داواکارییەی پەسەندکردن پێشتر بە زانیارییەکی جیاواز تۆمار کراوە'],
    ['SETTLEMENT_RECEIPT_LOCKED',409,'settlement_receipt_locked','وەسڵی ئەم داواکارییە ناتوانرێت زیاد بکرێت یان بگۆڕدرێت'],
    ['SETTLEMENT_RECEIPT_CONFLICT',409,'settlement_receipt_conflict','وەسڵێکی جیاواز پێشتر بۆ ئەم داواکارییە تۆمار کراوە'],
    ['ORDER_NOT_FOUND',404,'not_found','Order not found'],
    ['INVALID_PAYOUT_RECEIPT',400,'invalid_receipt','وەسڵی ناردن دروست نییە'],
    ['RECEIPT_HAS_MULTIPLE_ORDERS',409,'receipt_multiple_orders','وەسڵی وەرگرتن لە زیاتر لە داواکارییەک بەکارهاتووە'],
    ['RECEIVED_FUNDS_PROOF_REQUIRED',400,'received_funds_proof_required','وەسڵی پارەی وەرگیراو پێویستە'],
    ['BALANCE_DEBIT_PROOF_REQUIRED',400,'balance_debit_proof_required','تۆماری کەمکردنەوەی باڵانسی سەرچاوە پێویستە'],
    ['PAYOUT_AMOUNT_MISMATCH',400,'payout_amount_mismatch','بڕی ناردن و دۆخی پشتڕاستکردنەوە لەگەڵ داواکارییەکە ناگونجێت'],
    ['ORDER_NOT_ELIGIBLE_FOR_SETTLEMENT',400,'invalid_payout_amount','بڕ یان ڕێڕەوی ئەم داواکارییە بۆ پەسەندکردن دروست نییە'],
    ['INVALID_SETTLEMENT_REQUEST',400,'invalid_approval','زانیارییەکانی پەسەندکردن تەواو نییە']
  ];
  const match = known.find(([name]) => message.includes(name));
  if (match) return {status:match[1],code:match[2],message:match[3]};
  if (['PGRST202','42883','42703','42P01'].includes(error?.code))
    return {status:503,code:'settlement_unavailable',message:'پەسەندکردن کاتییە بەردەست نییە؛ هەمان داواکاری دووبارە بنێرەوە'};
  return {status:500,code:'settlement_result_unknown',message:'ئەنجامی کارەکە پشتڕاست نەکرایەوە؛ هەمان داواکاری دووبارە بنێرەوە'};
}

async function settlementRpc(name, args, record) {
  let result;
  try { result = await db.rpc(name, args); }
  catch (error) { throw {...settlementError(error),db:error}; }
  if (result?.error) throw {...settlementError(result.error),db:result.error};
  // JSON and single-row table encodings are both used by PostgREST versions.
  const data = Array.isArray(result?.data)
    ? result.data.length === 1 ? result.data[0] : null : result?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      !data.order || Array.isArray(data.order) || data.order.id !== args.p_order_id ||
      !data[record] || Array.isArray(data[record]) || !UUID.test(String(data[record].id || '')))
    throw settlementError(null);
  return data;
}

function supportStatusLabel(status) {
  return status === 'open' ? 'نوێ'
    : status === 'in_progress' ? 'لەژێر پشکنینە'
    : status === 'resolved' ? 'چارەسەرکرا'
    : 'داخراوە';
}

function json(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.send(JSON.stringify(body));
}
const ok   = (res, data)                 => json(res, 200, { ok: true, data });
const fail = (res, status, error, code)  => json(res, status, { ok: false, error, code });

async function readBody(req, maxBytes = 64 * 1024) {
  const rawLength = req.headers?.['content-length'];
  const declared = rawLength == null || rawLength === '' ? 0 : Number(rawLength);
  if (!Number.isFinite(declared) || declared < 0)
    throw { status: 400, code: 'invalid_content_length', message: 'Invalid Content-Length' };
  if (declared > maxBytes)
    throw { status: 413, code: 'payload_too_large', message: 'Payload too large' };

  if (req.body !== undefined && req.body !== null) {
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    if (Buffer.byteLength(raw, 'utf8') > maxBytes)
      throw { status: 413, code: 'payload_too_large', message: 'Payload too large' };
    if (typeof req.body === 'object') return req.body;
    try { return JSON.parse(raw || '{}'); }
    catch { throw { status: 400, code: 'invalid_json', message: 'Invalid JSON' }; }
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes)
      throw { status: 413, code: 'payload_too_large', message: 'Payload too large' };
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw { status: 400, code: 'invalid_json', message: 'Invalid JSON' }; }
}

// ── auth gate ────────────────────────────────────────────────
// Returns { user, profile } or throws { status, code, message }
async function requireAdmin(req) {
  const header = req.headers.authorization || req.headers.Authorization || '';
  const token  = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) throw { status: 401, code: 'no_token', message: 'Missing Authorization header' };

  // Verifies the JWT signature + expiry against your Supabase project
  const { data: userData, error: userErr } = await db.auth.getUser(token);
  if (userErr || !userData?.user) {
    throw { status: 401, code: 'invalid_token', message: 'Invalid or expired session' };
  }
  const user = userData.user;

  const { data: profile, error: profErr } = await db
    .from('ex_profiles')
    .select('id, is_admin, is_banned, full_name, email, role, staff_permissions')
    .eq('id', user.id)
    .single();

  if (profErr || !profile) throw { status: 403, code: 'no_profile', message: 'Profile not found' };
  if (profile.is_banned)   throw { status: 403, code: 'banned',     message: 'Account is banned' };
  if (!profile.is_admin)   throw { status: 403, code: 'not_admin',  message: 'Admin privileges required' };

  return { user, profile };
}

async function audit(adminId, action, targetUserId, detail) {
  try {
    await db.from('ex_admin_audit_log').insert({
      admin_id: adminId, action, target_user_id: targetUserId || null, detail: detail || null
    });
  } catch { /* auditing must never break the operation */ }
}

// Fresh database profile rights, never browser/JWT user_metadata claims.
export function assertStaffAction(profile,action){
  // account mutations are super-admin only (ordinary admins get read-only account controls)
  if(['set_ban','account_set_password','account_contact_update','order_update'].includes(action) && profile.role!=='super_admin')throw {status:403,code:'super_admin_required',message:'SUPER_ADMIN_REQUIRED'};
  if(['error_log_summary','list_error_logs','resolve_error_log','resolve_all_error_logs','balance_failure_list','balance_failure_resolve','balance_failure_resolve_all','activity_overview','activity_user','whatsapp_subscribers','whatsapp_set','site_controls','site_control_set','site_schedule_save','site_schedule_delete','support_link_get','support_link_set','admin_alert_phones','admin_alert_phone_save','admin_alert_phone_delete'].includes(action)&&profile.role!=='super_admin')throw {status:403,code:'super_admin_required',message:'SUPER_ADMIN_REQUIRED'};
  if(profile.role==='super_admin' || profile.staff_permissions==null)return;
  const permissions={
    ping:'view',account_balances:'view',balance_dashboard:'view',balance_lookup_order:'view',
    list_order_correction_history:'view',receipt_read_get:'view',receipt_read_run:'approve_orders',
    payout_receipt_verify_get:'view',payout_receipt_verify_start:'approve_orders',payout_receipt_verify_review:'approve_orders',
    approve_order:'approve_orders',reject_order:'approve_orders',request_order_correction:'approve_orders',
    save_order_note:'approve_orders',save_payout_receipt:'approve_orders',
    balance_credit_refund:'refunds',balance_credit_shortfall:'refunds',balance_refund_report:'refunds',
    balance_manual_find:'refunds',balance_manual_overview:'refunds',balance_manual_adjust:'refunds',
    order_set_status:'approve_orders',order_delete:'approve_orders',order_actions_list:'view',
    order_review:'approve_orders',order_cancel_refund:'refunds',order_refund:'refunds',balance_failure_report:'view',
    balance_cancel_payout:'refunds',balance_abort_processing:'refunds',
    balance_claim_payout:'approve_orders',balance_mark_payout_paid:'approve_orders'
  };
  const required=permissions[action];
  if(!required || !profile.staff_permissions.includes(required))
    throw {status:403,code:'staff_permission_required',message:'مۆڵەتی ئەنجامدانی ئەم کارەت نییە'};
}


const MANUAL_BALANCE_ERRORS=[
  ['ADMIN_REQUIRED',403,'staff_permission_required','مۆڵەتی گۆڕینی باڵانسی هەژمارەکانت نییە'],
  ['ACCOUNT_NOT_FOUND',404,'account_not_found','ئەم هەژمارە نەدۆزرایەوە'],
  ['AMOUNT_INVALID',400,'invalid_amount','بڕەکە دەبێت لە 1 بۆ 10,000,000 دینار بێت'],
  ['NOTE_REQUIRED',400,'invalid_note','هۆکار پێویستە و دەبێت لە 5 بۆ 300 پیت بێت'],
  ['ORDER_NOT_FOUND',404,'order_not_found','ئەم کۆدی مامەڵەیە بۆ ئەم هەژمارە نەدۆزرایەوە'],
  ['INSUFFICIENT_BALANCE',409,'insufficient_balance','باڵانسی ئەم هەژمارە بەشی ئەم بڕە ناکات'],
  ['DAILY_LIMIT_EXCEEDED',429,'daily_limit_exceeded','سنووری ڕۆژانەی کردارەکانی باڵانس (50,000,000 دینار) تەواو بووە'],
  ['REQUEST_KEY_REUSED',409,'request_key_reused','ئەم کردارە پێشتر بە زانیارییەکی جیاواز تۆمار کراوە؛ لاپەڕەکە نوێ بکەرەوە'],
  ['MODE_INVALID',400,'invalid_mode','جۆری کردارەکە دروست نییە']
];
function manualBalanceError(error){
  const message=String(error?.message||'');
  for(const [needle,status,code,text] of MANUAL_BALANCE_ERRORS)
    if(message.includes(needle))return {status,code,message:text,db:error};
  return {status:500,code:'manual_balance_failed',message:'کردارەکە ئەنجام نەدرا؛ دووبارە هەوڵ بدەرەوە',db:error};
}

const ORDER_ADMIN_STATUSES=['چاوەڕوانە','لەژێر پێداچوونەوەدایە','پێویستی بە ڕاستکردنەوەیە','ڕاستکراوەتەوە','پەسەندکرا','ڕەتکرا','هەڵوەشێنرایەوە'];
const ORDER_EDIT_FIELDS=['amount','total','phone','sender_name','sender_phone','receipt_url','receipt_hash',
  'payout_receipt_url','transaction_reference','extra_info','admin_note','order_code','created_at','decided_at'];
const ORDER_FIELD_LABELS={from_method:'ڕێگای ناردن',to_method:'ڕێگای وەرگرتن',amount:'بڕ',total:'کۆی وەرگیراو',phone:'ژمارەی وەرگر',
  sender_name:'ناوی نێرەر',sender_phone:'ژمارەی نێرەر',receipt_url:'وێنەی وەسڵ',receipt_hash:'هاشی وەسڵ',payout_receipt_url:'وەسڵی پارەدان',
  transaction_reference:'ژمارەی مامەڵە',extra_info:'زانیاری زیادە',admin_note:'تێبینی ئادمین',order_code:'کۆدی مامەڵە',
  created_at:'کاتی دروستکردن',decided_at:'کاتی بڕیار'};
const ORDER_ADMIN_ERRORS=[
  ['ADMIN_REQUIRED',403,'staff_permission_required','مۆڵەتی ئەنجامدانی ئەم کارەت نییە'],
  ['ORDER_NOT_FOUND',404,'order_not_found','ئەم مامەڵەیە نەدۆزرایەوە (لەوانەیە پێشتر سڕابێتەوە)'],
  ['STATUS_INVALID',400,'invalid_status','دۆخی هەڵبژێردراو دروست نییە'],
  ['ORDER_NOT_REVIEWABLE',409,'order_not_reviewable','تەنها داواکاریی چاوەڕوان دەچێتە ژێر پێداچوونەوە'],
  ['ORDER_NOT_IN_REVIEW',409,'order_not_in_review','ئەم داواکارییە لەژێر پێداچوونەوەدا نییە'],
  ['NO_CHANGES',400,'no_changes','هیچ گۆڕانکارییەک نەکراوە'],
  ['REASON_TOO_LONG',400,'reason_too_long','هۆکار دەبێت لە 500 پیت زیاتر نەبێت'],
  ['ORDER_SETTLED_LOCKED',409,'order_settled_locked','ئەم مامەڵەیە پارەدانی تێدا کراوە و دۆخەکەی ناگۆڕدرێت؛ تەنها دەتوانیت لای بەکارھێنەر بیشاریتەوە'],
  ['ORDER_REFUNDED_LOCKED',409,'order_refunded_locked','ئەم مامەڵەیە گەڕاندنەوەی تێدا کراوە و دۆخەکەی ناگۆڕدرێت'],
  ['ORDER_SHORTFALL_LOCKED',409,'order_shortfall_locked','ئەم مامەڵەیە قەرەبووی کەمی تێدا کراوە و دۆخەکەی ناگۆڕدرێت'],
  ['DUPLICATE_RECEIPT',409,'duplicate_receipt','وەسڵی ئەم مامەڵەیە لە مامەڵەیەکی چالاکی تر بەکارھاتووە'],
  ['DUPLICATE_VALUE',409,'duplicate_value','ئەم کۆد/وەسڵە پێشتر لە مامەڵەیەکی تر بەکارھاتووە'],
  ['SETTLEMENT_ORDER_IMMUTABLE',409,'order_settled_locked','ئەم مامەڵەیە پارەدانی تێدا کراوە و زانیارییە دارایییەکانی ناگۆڕدرێن'],
  ['SETTLEMENT_RECEIPT_LOCKED',409,'order_settled_locked','وەسڵی پارەدانی ئەم مامەڵەیە داخراوە'],
  ['SHORTFALL_ORDER_IMMUTABLE',409,'order_shortfall_locked','ئەم مامەڵەیە قەرەبووی کەمی تێدا کراوە و زانیارییە دارایییەکانی ناگۆڕدرێن'],
  ['REFUNDED_ORDER_IMMUTABLE',409,'order_refunded_locked','ئەم مامەڵەیە گەڕاندنەوەی تێدا کراوە و ناگۆڕدرێت'],
  ['REFUNDED_ORDER_CANNOT_BE_APPROVED',409,'order_refunded_locked','مامەڵەیەکی گەڕێندراوە ناتوانرێت پەسەند بکرێت'],
  ['BALANCE_ORDER_FINANCIALS_IMMUTABLE',409,'balance_order_locked','بڕ و ڕێگاکانی مامەڵەی باڵانس ناگۆڕدرێن؛ تەنها زانیاری تر دەگۆڕدرێت'],
  ['CHECK_FAILED:ex_orders_min_amount_check',400,'amount_too_low','کەمترین بڕ 10,000 دینارە'],
  ['CHECK_FAILED',400,'invalid_field','یەکێک لە بەهاکان دروست نییە'],
  ['ORDER_CODE_INVALID',400,'invalid_order_code','کۆدی مامەڵە دەبێت بە P دەست پێ بکات و لەگەڵ 11 پیت/ژمارەی گەورە تەواو بێت (وەک PABC123XYZ45)'],
  ['FIELD_REQUIRED',400,'field_required','ئەم خانەیە نابێت بەتاڵ بێت'],
  ['FIELD_TOO_LONG',400,'field_too_long','تێکستەکە زۆر درێژە'],
  ['FIELD_INVALID',400,'invalid_field','یەکێک لە بەهاکان دروست نییە'],
  ['FIELD_NOT_ALLOWED',400,'field_not_allowed','ئەم خانەیە ناگۆڕدرێت'],
  ['SUPER_ADMIN_REQUIRED',403,'super_admin_required','تەنها سوپەر ئادمین دەتوانێت مامەڵە دەستکاری بکات'],
  ['ORDER_CORRECTION_STALE',409,'order_correction_stale','مامەڵەکە گۆڕاوە؛ نوێی بکەرەوە و دووبارە هەوڵ بدەرەوە'],
  ['ORDER_CORRECTION_REQUEST_KEY_CONFLICT',409,'order_correction_request_conflict','ئەم داواکارییە پێشتر بە زانیارییەکی جیاواز تۆمار کراوە؛ لاپەڕەکە نوێ بکەرەوە'],
  ['ORDER_CORRECTION_PROTECTED_STATE',409,'order_correction_protected_state','مامەڵەی تەواوبوو، ڕیفاوندکراو یان shortfallـی تۆمارکراو دەستکاریی دارایی ناکرێت'],
  ['EXTERNAL_ORDER_FINANCIAL_EDIT_DENIED',409,'external_order_financial_edit_denied','بڕی مامەڵەی سەرچاوەی دەرەکی بە شێوەی خۆکار ناگۆڕدرێت'],
  ['INSUFFICIENT_BALANCE',409,'insufficient_balance','باڵانسی بەردەست بۆ ئەم کەمکردنەوەیە بەشی ناکات؛ هیچ گۆڕانکارییەک تۆمار نەکرا'],
  ['BALANCE_ORDER_CORRECTION_SCOPE_VIOLATION',409,'balance_order_correction_scope_violation','گۆڕینی دارایی لە سنووری ڕێگەپێدراو دەرچوو'],
  ['INVALID_AMOUNT',400,'invalid_amount','بڕ دەبێت ژمارەی تەواو و لانیکەم ١٠,٠٠٠ دینار بێت'],
  ['INVALID_TOTAL',400,'invalid_total','بڕی وەرگیراو دەبێت ژمارەی تەواو بێت و لە بڕی نێردراو زیاتر نەبێت'],
  ['EXCHANGE_RATE_NOT_AVAILABLE',409,'rate_not_available','نرخی ئەم ڕێگایە داخراوە؛ بڕی وەرگیراو بە دەست بنووسە'],
  ['USDT_AMOUNT_EDIT_DENIED',409,'usdt_amount_locked','بڕی مامەڵەی USDT لێرە ناگۆڕدرێت'],
  ['INVALID_REFUND_REQUEST',400,'invalid_refund','بڕ و هۆکاری گەڕاندنەوە (١٠ بۆ ٥٠٠ پیت) بە دروستی بنووسە'],
  ['REFUND_EXCEEDS_AMOUNT',400,'refund_exceeds_amount','بڕی گەڕاندنەوە لە بڕی نێردراو زیاترە'],
  ['ORDER_NOT_REFUNDABLE',409,'order_not_refundable','ئەم مامەڵەیە ناتوانرێت ڕەت بکرێتەوە و بگەڕێنرێتەوە؛ دۆخ و پسووڵەکەی بپشکنە'],
  ['RECEIPT_HAS_MULTIPLE_ORDERS',409,'receipt_used','ئەم پسوولەیە لە داواکارییەکی تریشدا بەکارهاتووە؛ بە دەست بیپشکنە'],
  ['BALANCE_DEBIT_PROOF_REQUIRED',409,'balance_debit_missing','تۆماری کەمکردنەوەی باڵانسی ئەم مامەڵەیە نەدۆزرایەوە'],
  ['ALREADY_HIDDEN',409,'already_hidden','ئەم مامەڵەیە پێشتر لای بەکارھێنەر شاردراوەتەوە'],
  ['NOT_HIDDEN',409,'not_hidden','ئەم مامەڵەیە لای بەکارھێنەر شاردراوە نییە'],
  ['MODE_INVALID',400,'invalid_mode','جۆری کردارەکە دروست نییە'],
  ['ORDER_HAS_FINANCIAL_RECORDS',409,'order_has_financial_records','ئەم مامەڵەیە تۆماری دارایی پێوە بەستراوە (پارەدان/گەڕاندنەوە/باڵانس) و بە تەواوی ناسڕدرێتەوە؛ دەتوانیت لای بەکارھێنەر بیشاریتەوە']
];
function orderAdminError(error){
  const message=String(error?.message||'');
  for(const [needle,status,code,text] of ORDER_ADMIN_ERRORS)
    if(message.includes(needle)){
      let out=text;
      if(needle==='FIELD_REQUIRED'||needle==='FIELD_TOO_LONG'||needle==='FIELD_INVALID'){
        const m=message.match(/(?:FIELD_REQUIRED|FIELD_TOO_LONG|FIELD_INVALID):([a-z_]+)/);
        if(m&&ORDER_FIELD_LABELS[m[1]])out=`${ORDER_FIELD_LABELS[m[1]]}: ${text}`;
      }
      return {status,code,message:out,db:error};
    }
  return {status:500,code:'order_admin_failed',message:'کردارەکە ئەنجام نەدرا؛ دووبارە هەوڵ بدەرەوە',db:error};
}

// ── account e-mail / number (admin) ─────────────────────────────
const PHONE_SIGN_IN_DOMAIN='@phone.proxobalance.app';
function adminLocalPhone(value){
  let d=String(value??'').replace(/[٠-٩]/g,ch=>String(ch.charCodeAt(0)-0x0660)).replace(/[۰-۹]/g,ch=>String(ch.charCodeAt(0)-0x06F0)).replace(/\D/g,'');
  if(d.startsWith('00964'))d=d.slice(5); else if(d.startsWith('964'))d=d.slice(3);
  return d.startsWith('0')?d:'0'+d;
}
const CONTACT_ERRORS={
  no_account:[404,'account_not_found','ئەم هەژمارە نەدۆزرایەوە'],
  nothing:[400,'no_changes','ئیمەیڵ یان ژمارەیەکی نوێ بنووسە'],
  email_invalid:[400,'email_invalid','ئیمەیڵەکە دروست نییە'],
  email_taken:[409,'email_taken','ئەم ئیمەیڵە بە هەژمارێکی ترەوە بەستراوە'],
  phone_invalid:[400,'phone_invalid','ژمارەی مۆبایلەکە دروست نییە'],
  phone_taken:[409,'phone_taken','ئەم ژمارەیە بە هەژمارێکی ترەوە بەستراوە'],
  taken:[409,'contact_taken','ئەم ئیمەیڵ یان ژمارەیە بە هەژمارێکی ترەوە بەستراوە']
};
function contactError(reason){
  const e=CONTACT_ERRORS[reason]||[500,'contact_update_failed','گۆڕانکارییەکە ئەنجام نەدرا؛ دووبارە هەوڵ بدەرەوە'];
  return {status:e[0],code:e[1],message:e[2]};
}

// ── actions ──────────────────────────────────────────────────
const actions = {
  // Change a customer's e-mail and/or number (lost SIM, typo, new address). Counts as verified.
  // The sign-in follows: number accounts sign in with their number, e-mail accounts with their address.
  async account_contact_update({user_id,email,phone},ctx){
    if(typeof user_id!=='string'||!UUID.test(user_id))
      throw {status:400,code:'invalid_user',message:'هەژمارەکە دروست نییە'};
    const newEmail=String(email??'').trim().toLowerCase()||null;
    const newPhone=String(phone??'').trim()?adminLocalPhone(phone):null;
    const {data:check,error:checkError}=await db.rpc('ex_account_contact_check',{p_user:user_id,p_email:newEmail,p_phone:newPhone});
    if(checkError)throw contactError('');
    if(!check?.ok)throw contactError(check?.reason);
    const {data:authData,error:authError}=await db.auth.admin.getUserById(user_id);
    if(authError||!authData?.user)throw contactError('no_account');
    const authEmail=String(authData.user.email||'').toLowerCase();
    const moveTo=authEmail.endsWith(PHONE_SIGN_IN_DOMAIN)
      ? (newPhone?`p964${newPhone.slice(1)}${PHONE_SIGN_IN_DOMAIN}`:null)
      : newEmail;
    const moving=!!moveTo&&moveTo!==authEmail;
    if(moving){
      const {error}=await db.auth.admin.updateUserById(user_id,{email:moveTo,email_confirm:true});
      if(error)throw {status:502,code:'auth_update_failed',message:'چوونەژوورەوەی هەژمارەکە نەگۆڕدرا؛ دووبارە هەوڵ بدەرەوە'};
    }
    const {data,error}=await db.rpc('ex_account_contact_admin_set',{p_user:user_id,p_email:newEmail,p_phone:newPhone});
    if(error){
      if(moving){ try{ await db.auth.admin.updateUserById(user_id,{email:authEmail,email_confirm:true}); }catch{} }
      const m=/CONTACT_([A-Z_]+)/.exec(String(error.message||''));
      throw contactError(m?m[1].toLowerCase():'');
    }
    const detail={};
    if(newEmail)detail.email={from:check.old_email||null,to:newEmail};
    if(newPhone)detail.phone={from:check.old_phone||null,to:newPhone};
    await audit(ctx.user.id,'account_contact_update',user_id,JSON.stringify(detail));
    return {email:data?.email||null,phone:data?.phone||null,sign_in_moved:moving};
  },

  // Super admin sets a new password. Number accounts keep theirs in ex_auth_passwords,
  // e-mail accounts in Supabase Auth; every device of the customer is signed out.
  async account_set_password({user_id,password},ctx){
    if(typeof user_id!=='string'||!UUID.test(user_id))
      throw {status:400,code:'invalid_user',message:'هەژمارەکە دروست نییە'};
    const pass=String(password??'');
    if(pass.length<8||pass.length>72)throw {status:400,code:'invalid_password',message:'وشەی نهێنی دەبێت لە 8 بۆ 72 پیت بێت'};
    const {data:own,error:ownError}=await db.from('ex_auth_passwords').select('user_id').eq('user_id',user_id).maybeSingle();
    if(ownError)throw {status:500,code:'db_error',message:ownError.message};
    if(own){
      const {error}=await db.rpc('ex_auth_password_set',{p_user:user_id,p_password:pass});
      if(error)throw {status:500,code:'db_error',message:error.message};
    }else{
      const {error}=await db.auth.admin.updateUserById(user_id,{password:pass});
      if(error)throw {status:502,code:'auth_update_failed',message:'وشەی نهێنی نەگۆڕدرا؛ دووبارە هەوڵ بدەرەوە'};
    }
    await db.rpc('ex_auth_sign_out_everywhere',{p_user:user_id});
    await audit(ctx.user.id,'set_password',user_id,null);
    return {ok:true,signed_out:true};
  },

  // "Under review": the customer can no longer cancel the order. on:false puts it back to waiting.
  async order_review({order_id,on},ctx){
    if(typeof order_id!=='string'||!UUID.test(order_id))
      throw {status:400,code:'bad_input',message:'مامەڵەکە دروست نییە'};
    const {data,error}=await db.rpc('ex_admin_order_review',{p_order:order_id.toLowerCase(),p_on:on!==false,p_admin:ctx.user.id});
    if(error)throw orderAdminError(error);
    return data;
  },
  // A wallet order the customer cancelled: after checking the receipt, its amount goes to the
  // customer's balance. The order stays cancelled, so no WhatsApp message is sent.
  async order_cancel_refund({order_id},ctx){
    if(typeof order_id!=='string'||!UUID.test(order_id))
      throw {status:400,code:'bad_input',message:'مامەڵەکە دروست نییە'};
    const id=order_id.toLowerCase();
    const {data:order,error:readError}=await db.from('ex_orders').select('id,user_id,status,from_method,balance_refunded_at').eq('id',id).maybeSingle();
    if(readError)throw {status:500,code:'db_error',message:readError.message};
    if(!order)throw {status:404,code:'order_not_found',message:'ئەم مامەڵەیە نەدۆزرایەوە'};
    if(order.status!==STATUS_CANCELLED||order.balance_refunded_at||order.from_method==='AccountBalance')
      throw {status:409,code:'not_waiting_refund',message:'ئەم داواکارییە چاوەڕێی گەڕاندنەوە نییە'};
    const {data,error}=await db.rpc('ex_admin_reject_and_refund',{
      p_order_id:id,p_admin_id:ctx.user.id,p_verification_reference:'cancel:'+id,
      p_reason:'هەڵوەشاندنەوەی داواکاری لەلایەن کڕیار',p_confirmed_received:true
    });
    if(error){
      const message=String(error.message||'');
      if(/RECEIPT_HAS_MULTIPLE_ORDERS|RECEIPT_ALREADY_REFUNDED/.test(message))
        throw {status:409,code:'receipt_used',message:'ئەم پسوولەیە لە داواکارییەکی تریشدا بەکارهاتووە؛ بە دەست بیپشکنە',db:error};
      if(/ORDER_NOT_ELIGIBLE/.test(message))
        throw {status:409,code:'not_eligible',message:'ئەم داواکارییە ناتوانرێت بۆ باڵانس بگەڕێنرێتەوە',db:error};
      throw {status:500,code:'refund_failed',message:'گەڕاندنەوەکە ئەنجام نەدرا؛ دووبارە هەوڵ بدەرەوە',db:error};
    }
    await audit(ctx.user.id,'order_cancel_refund',order.user_id||null,id);
    return {ok:true,refund:data};
  },
  // Reject an order and return a custom amount to the customer's balance; a rejected or cancelled order
  // keeps its state and only gets its refund. Approved orders use balance_credit_shortfall instead.
  async order_refund({order_id,refund_iqd,reason,request_key,expected_updated_at,confirmed_received},ctx){
    if(!isUuid(order_id))throw {status:400,code:'bad_input',message:'مامەڵەکە دروست نییە'};
    if(!isUuid(request_key)||!validApprovalTimestamp(expected_updated_at))
      throw {status:400,code:'bad_input',message:'پەڕەکە نوێ بکەرەوە و دووبارە هەوڵ بدەرەوە'};
    if(typeof refund_iqd!=='number'||!Number.isSafeInteger(refund_iqd)||refund_iqd<1||refund_iqd>1000000000)
      throw {status:400,code:'invalid_amount',message:'بڕی گەڕاندنەوە دەبێت ژمارەیەکی تەواو بێت'};
    const text=typeof reason==='string'?reason.trim():'';
    if(text.length<10||text.length>500)
      throw {status:400,code:'invalid_reason',message:'هۆکار لە ١٠ بۆ ٥٠٠ پیت بنووسە'};
    if(confirmed_received!==true)
      throw {status:400,code:'confirmation_required',message:'پشتڕاستی بکەرەوە کە پارەکە گەیشتووە'};
    const {data,error}=await db.rpc('ex_admin_order_refund',{
      p_order_id:order_id.toLowerCase(),p_admin_id:ctx.user.id,p_amount_iqd:refund_iqd,p_reason:text,
      // Postgres microseconds are kept: a JS Date round-trip would lose them.
      p_request_key:request_key.toLowerCase(),p_expected_updated_at:expected_updated_at
    });
    if(error)throw orderAdminError(error);
    if(!data?.order?.id||!data?.refund?.id)
      throw {status:500,code:'refund_result_missing',message:'ئەنجامی گەڕاندنەوەکە نەگەڕایەوە؛ بە هەمان زانیاری دووبارە هەوڵ بدەرەوە'};
    return data;
  },
  // Numbers that get a WhatsApp message when an order waits 15 minutes (super admin)
  async admin_alert_phones(_payload,_ctx){
    const [phones,tpl]=await Promise.all([
      db.from('ex_admin_alert_phones').select('phone,label,active,created_at').order('created_at',{ascending:true}),
      db.from('ex_whatsapp_templates').select('template_name,active,meta_status,checked_at').eq('kind','admin_order_waiting').maybeSingle()
    ]);
    if(phones.error)throw {status:500,code:'db_error',message:phones.error.message};
    return {phones:phones.data||[],template:tpl.data||null};
  },
  async admin_alert_phone_save({phone,label,active}={},ctx){
    const local=adminLocalPhone(phone);
    if(!/^07\d{9}$/.test(local))throw {status:400,code:'phone_invalid',message:'ژمارەی مۆبایلەکە دروست نییە'};
    const row={phone:'+964'+local.slice(1),label:label==null?null:String(label).trim().slice(0,60)||null,active:active!==false,created_by:ctx.user.id};
    const {error}=await db.from('ex_admin_alert_phones').upsert(row,{onConflict:'phone'});
    if(error)throw {status:500,code:'db_error',message:error.message};
    await audit(ctx.user.id,'admin_alert_phone_save',null,row.phone);
    return {ok:true};
  },
  async admin_alert_phone_delete({phone}={},ctx){
    const local=adminLocalPhone(phone);
    if(!/^07\d{9}$/.test(local))throw {status:400,code:'phone_invalid',message:'ژمارەی مۆبایلەکە دروست نییە'};
    const {error}=await db.from('ex_admin_alert_phones').delete().eq('phone','+964'+local.slice(1));
    if(error)throw {status:500,code:'db_error',message:error.message};
    await audit(ctx.user.id,'admin_alert_phone_delete',null,'+964'+local.slice(1));
    return {ok:true};
  },

  // Manual order control (status / edit / delete). Silent by design: nothing is sent to the
  // customer unless the admin explicitly asks for it on a status change.
  async order_set_status({order_id,status,reason,clear_reason,notify},ctx){
    if(typeof order_id!=='string'||!UUID.test(order_id))
      throw {status:400,code:'bad_input',message:'مامەڵەکە دروست نییە'};
    if(!ORDER_ADMIN_STATUSES.includes(status))
      throw {status:400,code:'invalid_status',message:'دۆخی هەڵبژێردراو دروست نییە'};
    const text=typeof reason==='string'?reason.trim():'';
    if(text.length>500)throw {status:400,code:'reason_too_long',message:'هۆکار دەبێت لە 500 پیت زیاتر نەبێت'};
    const {data,error}=await db.rpc('ex_admin_order_set_status',{
      p_order:order_id.toLowerCase(),p_status:status,p_reason:text||null,
      p_clear_reason:clear_reason===true,p_notify:notify===true,p_admin_id:ctx.user.id
    });
    if(error)throw orderAdminError(error);
    return data;
  },
  async order_update({order_id,fields,reason,request_key,expected_updated_at},ctx){
    if(ctx.profile?.role!=='super_admin'||ctx.profile?.is_banned||!ctx.profile?.is_admin)
      throw {status:403,code:'super_admin_required',message:'SUPER_ADMIN_REQUIRED'};
    if(!isUuid(request_key))throw {status:400,code:'bad_input',message:'request_key must be a UUID'};
    if(!validApprovalTimestamp(expected_updated_at))throw {status:400,code:'bad_input',message:'expected_updated_at must be an ISO timestamp'};
    if(typeof order_id!=='string'||!UUID.test(order_id))
      throw {status:400,code:'bad_input',message:'مامەڵەکە دروست نییە'};
    if(!fields||typeof fields!=='object'||Array.isArray(fields))
      throw {status:400,code:'bad_input',message:'زانیارییەکان دروست نین'};
    const clean={};
    for(const [k,v] of Object.entries(fields)){
      if(!ORDER_EDIT_FIELDS.includes(k))throw {status:400,code:'field_not_allowed',message:'ئەم خانەیە ناگۆڕدرێت'};
      if(v!==null&&!['string','number'].includes(typeof v))throw {status:400,code:'invalid_field',message:'بەهای خانەیەک دروست نییە'};
      if(typeof v==='number'&&!Number.isFinite(v))throw {status:400,code:'invalid_field',message:'بەهای خانەیەک دروست نییە'};
      if(k==='amount'&&(!Number.isSafeInteger(Number(v))||Number(v)<10000))throw {status:400,code:'invalid_amount',message:'بڕ دەبێت ژمارەی تەواو و لانیکەم ١٠,٠٠٠ دینار بێت'};
      if(k==='total'&&(v===null||v===''||!Number.isSafeInteger(Number(v))||Number(v)<0||Number(v)>1000000000))throw {status:400,code:'invalid_total',message:'بڕی وەرگیراو دەبێت ژمارەی تەواو بێت و لە بڕی نێردراو زیاتر نەبێت'};
      clean[k]=v;
    }
    const text=typeof reason==='string'?reason.trim():'';
    if(text.length<5||text.length>500)throw {status:400,code:'invalid_reason',message:'هۆکاری دەستکاری دەبێت لە ٥ بۆ ٥٠٠ پیت بێت'};
    const {data,error}=await db.rpc('ex_admin_order_update_atomic',{
      p_order_id:order_id.toLowerCase(),p_fields:clean,p_reason:text,p_admin_id:ctx.user.id,
      p_request_key:request_key.toLowerCase(),p_expected_updated_at:expected_updated_at
    });
    if(error)throw orderAdminError(error);
    return data;
  },
  async order_delete({order_id,mode,reason},ctx){
    if(typeof order_id!=='string'||!UUID.test(order_id))
      throw {status:400,code:'bad_input',message:'مامەڵەکە دروست نییە'};
    if(!['user','restore','permanent'].includes(mode))
      throw {status:400,code:'invalid_mode',message:'جۆری کردارەکە دروست نییە'};
    const text=typeof reason==='string'?reason.trim().slice(0,500):'';
    const {data,error}=await db.rpc('ex_admin_order_delete',{
      p_order:order_id.toLowerCase(),p_mode:mode,p_reason:text||null,p_admin_id:ctx.user.id
    });
    if(error)throw orderAdminError(error);
    return data;
  },
  async order_actions_list({order_id},ctx){
    if(typeof order_id!=='string'||!UUID.test(order_id))
      throw {status:400,code:'bad_input',message:'مامەڵەکە دروست نییە'};
    const {data,error}=await db.from('ex_order_admin_actions')
      .select('id,action,reason,notified,old_data,new_data,created_at,admin_id')
      .eq('order_id',order_id.toLowerCase()).order('created_at',{ascending:false}).limit(30);
    if(error)throw orderAdminError(error);
    return data||[];
  },
  async payout_receipt_verify_start({order_id,payout_receipt_url,approval_refund_iqd=0},ctx){
    if(typeof order_id!=='string'||!UUID.test(order_id)||typeof payout_receipt_url!=='string'||
       !Number.isSafeInteger(approval_refund_iqd)||approval_refund_iqd<0||approval_refund_iqd>1000000000||approval_refund_iqd%1000!==0)
      throw {status:400,code:'bad_input',message:'زانیاریی پشکنینی پسووڵە دروست نییە'};
    order_id=order_id.toLowerCase();
    const {data:order,error:readError}=await db.from('ex_orders')
      .select('id,user_id,order_code,status,total,to_method,payout_policy,admin_note,balance_refunded_at,payout_settlement_id')
      .eq('id',order_id).maybeSingle();
    if(readError||!order)throw {status:404,code:'not_found',message:'Order not found'};
    if(!REVIEWABLE_ORDER_STATUSES.has(order.status)||order.balance_refunded_at||order.payout_settlement_id)
      throw {status:409,code:'receipt_not_eligible',message:'ئەم مامەڵەیە بۆ پشکنینی پسووڵە ئامادە نییە'};
    const plan=payoutPlan(order.total,order.to_method,order.payout_policy);
    if(!plan.valid||!plan.requires_payout||approval_refund_iqd>plan.payout_iqd)
      throw {status:400,code:'receipt_amount_mismatch',message:'بڕی ناردنی دەرەکی بۆ ئەم مامەڵەیە دروست نییە'};
    if(!validSettlementReceipt(order,payout_receipt_url.trim()))
      throw {status:400,code:'invalid_receipt',message:'شوێنی پسووڵەی پارەدان دروست نییە'};
    const expectedReference=extractExpectedReference(order.admin_note);
    const {data,error}=await db.rpc('ex_admin_payout_receipt_start',{
      p_order_id:order.id,p_admin_id:ctx.user.id,p_receipt_url:payout_receipt_url.trim(),
      p_refund_iqd:approval_refund_iqd,p_expected_total:plan.expected_iqd,
      p_expected_amount_iqd:plan.payout_iqd-approval_refund_iqd,
      p_source_admin_note:order.admin_note,p_expected_reference:expectedReference
    });
    if(error)throw smartReceiptError(error);
    await audit(ctx.user.id,'payout_receipt_verify_start',order.user_id,`verification:${data?.verification_id||''}`);
    return {...data,expected_amount_iqd:plan.payout_iqd-approval_refund_iqd,
      expected_reference:expectedReference,order_code:order.order_code};
  },
  async payout_receipt_verify_get({order_id,verification_id},_ctx){
    if(typeof order_id!=='string'||!UUID.test(order_id)||
       (verification_id!=null&&(typeof verification_id!=='string'||!UUID.test(verification_id))))
      throw {status:400,code:'bad_input',message:'مامەڵە یان پشکنین دروست نییە'};
    const normalizedOrderId=order_id.toLowerCase();
    const {data:order,error:orderError}=await db.from('ex_orders').select('id,order_code').eq('id',normalizedOrderId).maybeSingle();
    if(orderError||!order)throw {status:404,code:'not_found',message:'Order not found'};
    let query=db.from('ex_payout_receipt_verifications')
      .select('id,order_id,admin_id,payout_receipt_url,source_admin_note,expected_amount_iqd,expected_reference,ocr_status,is_receipt,wallet,bank_name,success,status_text,actual_amount_iqd,currency,extracted_reference,description,paid_at,sender_name,sender_account,receiver_name,receiver_account,notes,reference_confidence,amount_confidence,amount_status,difference_iqd,id_status,verification_status,duplicate_order_id,model,error_code,manual_review_by,manual_review_at,manual_review_reason,created_at,processed_at,updated_at')
      .eq('order_id',normalizedOrderId).order('created_at',{ascending:false}).limit(1);
    if(verification_id)query=query.eq('id',verification_id.toLowerCase());
    const {data:verification,error}=await query.maybeSingle();
    if(error)throw {status:503,code:'receipt_verification_unavailable',message:'دەرئەنجامی پشکنینی پسووڵە بار نەکرا'};
    let duplicateOrder=null;
    if(verification?.duplicate_order_id){
      const {data:prior}=await db.from('ex_orders').select('id,order_code,created_at').eq('id',verification.duplicate_order_id).maybeSingle();
      if(prior)duplicateOrder=prior;
    }
    return {verification:verification||null,duplicate_order:duplicateOrder};
  },
  async payout_receipt_verify_review({verification_id,reason},ctx){
    const reviewReason=typeof reason==='string'?reason.trim():'';
    if(typeof verification_id!=='string'||!UUID.test(verification_id)||reviewReason.length<10||reviewReason.length>300)
      throw {status:400,code:'review_reason_required',message:'هۆکاری پشکنینی دەستی لە ١٠ تا ٣٠٠ پیت بنووسە'};
    const {data,error}=await db.rpc('ex_admin_payout_receipt_review',{
      p_verification_id:verification_id.toLowerCase(),p_admin_id:ctx.user.id,p_reason:reviewReason
    });
    if(error)throw smartReceiptError(error);
    await audit(ctx.user.id,'payout_receipt_verify_review',null,`verification:${verification_id.toLowerCase()}`);
    return data;
  },
  // What the receipt reader (Supabase Edge Function receipt-read, with Gemini) found on the
  // order's receipt; null until it is read. New receipts are read by the database itself.
  async receipt_read_get({order_id},_ctx){
    if(typeof order_id!=='string'||!UUID.test(order_id))
      throw {status:400,code:'bad_input',message:'مامەڵەکە دروست نییە'};
    const {data,error}=await db.from('ex_receipt_reads')
      .select('order_id,status,is_receipt,wallet,success,status_text,amount,currency,fee,reference,paid_at,sender_name,sender_account,receiver_name,receiver_account,notes,amount_matches,duplicate_order_id,model,error,attempts,read_at')
      .eq('order_id',order_id.toLowerCase()).maybeSingle();
    if(error)throw {status:500,code:'db_error',message:error.message};
    let duplicate=null;
    if(data?.duplicate_order_id){
      const {data:other}=await db.from('ex_orders').select('id,order_code,status,created_at').eq('id',data.duplicate_order_id).maybeSingle();
      duplicate=other||null;
    }
    return {configured:true,read:data||null,duplicate};
  },
  // Reads the receipt again (an old order, or the first reading failed). It only queues it:
  // the result arrives a few seconds later through ex_receipt_read_save.
  async receipt_read_run({order_id},ctx){
    if(typeof order_id!=='string'||!UUID.test(order_id))
      throw {status:400,code:'bad_input',message:'مامەڵەکە دروست نییە'};
    const {data:order,error}=await db.from('ex_orders')
      .select('id,user_id,order_code,receipt_url').eq('id',order_id.toLowerCase()).maybeSingle();
    if(error||!order)throw {status:404,code:'not_found',message:'Order not found'};
    if(!order.receipt_url)throw {status:409,code:'no_receipt',message:'ئەم داواکارییە پسووڵەی نییە'};
    const {data:requestId,error:queueError}=await db.rpc('ex_receipt_read_queue',{p_order_id:order.id});
    if(queueError||!requestId)throw {status:502,code:'reader_unreachable',message:'خوێندنەوەی پسووڵە نەنێردرا'};
    await audit(ctx.user.id,'receipt_read_run',order.user_id,order.order_code);
    return {queued:true};
  },
  async save_order_note({order_id,admin_note},ctx){
    const note=String(admin_note||'').trim();
    if(!order_id||note.length>500)throw {status:400,code:'bad_note',message:'Invalid order note'};
    const {data,error}=await db.from('ex_orders').update({admin_note:note||null}).eq('id',order_id).select().single();
    if(error||!data)throw {status:404,code:'not_found',message:'Order not found'};
    await audit(ctx.user.id,'save_order_note',data.user_id,data.order_code);
    return data;
  },
  async save_payout_receipt({order_id,payout_receipt_url},ctx){
    if(typeof order_id!=='string'||!UUID.test(order_id))
      throw {status:400,code:'bad_input',message:'A valid order_id is required'};
    order_id=order_id.toLowerCase();
    const {data:order,error:readError}=await db.from('ex_orders').select('id,user_id,balance_refunded_at,payout_settlement_id').eq('id',order_id).single();
    if(readError||!order)throw {status:404,code:'not_found',message:'Order not found'};
    if(order.balance_refunded_at)throw {status:409,code:'already_refunded',message:'Order was already refunded'};
    if(order.payout_settlement_id){
      const receipt=typeof payout_receipt_url==='string'?payout_receipt_url.trim():null;
      if(!validSettlementReceipt(order,receipt))
        throw {status:400,code:'invalid_receipt',message:'Invalid payout receipt'};
      const data=await settlementRpc('ex_admin_attach_settlement_receipt',{
        p_order_id:order_id,p_admin_id:ctx.user.id,p_payout_receipt_url:receipt
      },'receipt');
      return data.order;
    }
    const prefix=SUPABASE_URL+'/storage/v1/object/public/receipts/'+order.user_id+'/';
    if(typeof payout_receipt_url!=='string'||!payout_receipt_url.startsWith(prefix)||payout_receipt_url.length>2000)
      throw {status:400,code:'invalid_receipt',message:'Invalid payout receipt'};
    const {data,error}=await db.from('ex_orders').update({payout_receipt_url}).eq('id',order_id).is('balance_refunded_at',null).select().single();
    if(error||!data)throw {status:409,code:'receipt_not_saved',message:'Receipt could not be saved'};
    await audit(ctx.user.id,'save_payout_receipt',order.user_id,data.order_code);
    return data;
  },
  async account_balances({user_ids}) {
    if (!Array.isArray(user_ids) || user_ids.length > 200 ||
        user_ids.some(id => typeof id !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)))
      throw {status:400,code:'bad_users',message:'Provide up to 200 valid user IDs'};
    const ids = [...new Set(user_ids.map(id => id.toLowerCase()))];
    if (!ids.length) return [];
    const {data,error} = await db.from('ex_customer_balances')
      .select('user_id,available_iqd,held_iqd,updated_at').in('user_id',ids);
    if (error) throw {status:500,code:'db_error',message:error.message};
    const balances = new Map((data || []).map(row => [row.user_id,row]));
    return ids.map(user_id => balances.get(user_id) ||
      {user_id,available_iqd:0,held_iqd:0,updated_at:null});
  },

  // Refund credits and wallet payouts are committed atomically by service-only
  // PostgreSQL RPCs. The database validates the order and any shortfall amount;
  // a browser never chooses the credited account or its resulting balance.
  async balance_dashboard(_payload,_ctx) {
    const [balances,refunds,shortfalls,payouts,alerts,config] = await Promise.all([
      db.from('ex_customer_balances').select('*').or('available_iqd.gt.0,held_iqd.gt.0').order('updated_at',{ascending:false}).limit(150),
      db.from('ex_refund_cases').select('*').order('created_at',{ascending:false}).limit(150),
      db.from('ex_order_shortfall_refunds').select('*').order('created_at',{ascending:false}).limit(150),
      db.from('ex_payout_requests').select('*').order('created_at',{ascending:false}).limit(150),
      db.from('ex_balance_risk_alerts').select('*').eq('status','open').order('created_at',{ascending:false}).limit(100),
      db.from('ex_balance_config').select('*').eq('id',true).single()
    ]);
    for(const r of [balances,refunds,shortfalls,payouts,alerts,config]) if(r.error)throw r.error;
    const ids=[...new Set([...(balances.data||[]),...(refunds.data||[]),
      ...(shortfalls.data||[]),...(payouts.data||[]),...(alerts.data||[])]
      .flatMap(x=>[x.user_id,x.admin_id,x.verified_by]).filter(Boolean))];
    const [names,orders]=await Promise.all([
      balanceRelationRows('ex_profiles','id,full_name,username,email',ids),
      balanceRefundOrders([...(refunds.data||[]),...(shortfalls.data||[])])
    ]);
    const reconciliation=await db.rpc('ex_admin_balance_reconcile',{p_admin_id:_ctx.user.id});
    if(reconciliation.error)throw reconciliation.error;
    const profiles=Object.fromEntries(names.map(p=>[p.id,p]));
    return {balances:balances.data||[],refunds:refunds.data||[],shortfalls:shortfalls.data||[],
      payouts:payouts.data||[],alerts:alerts.data||[],config:config.data,profiles,orders,
      reconciliation:reconciliation.data};
  },

  async balance_refund_report({date_from,date_to,page=0,snapshot},_ctx){
    if(!Number.isSafeInteger(page)||page<0||!Number.isSafeInteger(page*REFUND_REPORT_PAGE_SIZE+REFUND_REPORT_PAGE_SIZE))
      throw {status:400,code:'invalid_report_page',message:'Use a nonnegative report page number'};
    const from=refundReportDate(date_from),to=refundReportDate(date_to);
    if(from!==null&&to!==null&&from>to)
      throw {status:400,code:'invalid_report_range',message:'The report start date must not follow its end date'};
    if(snapshot==null){
      if(page>0)throw {status:400,code:'report_snapshot_required',message:'Continue with the snapshot returned by the first report page'};
      snapshot=new Date().toISOString();
    }else{
      const timestamp=typeof snapshot==='string'?Date.parse(snapshot):NaN;
      if(!Number.isFinite(timestamp)||new Date(timestamp).toISOString()!==snapshot||timestamp>Date.now())
        throw {status:400,code:'invalid_report_snapshot',message:'Use the UTC snapshot returned by the first report page'};
    }
    const lower=from===null?null:baghdadDayStart(from);
    const upper=to===null?null:baghdadDayStart(to+86400000);
    const start=page*REFUND_REPORT_PAGE_SIZE;
    function reportQuery(table,fields){
      let query=db.from(table).select(fields).lte('created_at',snapshot);
      if(table==='ex_refund_cases')query=query.eq('status','credited');
      if(lower!==null)query=query.gte('created_at',lower);
      if(upper!==null)query=query.lt('created_at',upper);
      return query.order('created_at',{ascending:false}).order('id',{ascending:false})
        .range(start,start+REFUND_REPORT_PAGE_SIZE);
    }
    const [full,partial]=await Promise.all([
      reportQuery('ex_refund_cases','id,order_id,user_id,amount_iqd,status,refund_kind,bank_verification_reference,failure_reason,verified_by,confirmed_funds_received,confirmed_payout_failed,journal_id,created_at'),
      reportQuery('ex_order_shortfall_refunds','id,order_id,order_code,user_id,customer_phone,admin_id,amount_iqd,expected_iqd,refunded_before_iqd,refunded_after_iqd,balance_before_iqd,balance_after_iqd,journal_id,request_key,reason,verification_reference,refund_source,created_at')
    ]);
    for(const result of [full,partial]){
      if(result.error)throw result.error;
      if(!Array.isArray(result.data))throw {status:500,code:'refund_report_unavailable',message:'Refund report records could not be loaded'};
    }
    const has_more=full.data.length>REFUND_REPORT_PAGE_SIZE||partial.data.length>REFUND_REPORT_PAGE_SIZE;
    const refunds=full.data.slice(0,REFUND_REPORT_PAGE_SIZE),shortfalls=partial.data.slice(0,REFUND_REPORT_PAGE_SIZE);
    const rows=[...refunds,...shortfalls];
    const ids=[...new Set(rows.flatMap(row=>[row.user_id,row.verified_by,row.admin_id]).filter(Boolean))];
    const [orders,names]=await Promise.all([
      balanceRefundOrders(rows),
      balanceRelationRows('ex_profiles','id,full_name,username',ids)
    ]);
    const profiles=Object.fromEntries(names.map(profile=>[profile.id,profile]));
    return {refunds,shortfalls,orders,profiles,page,next_page:has_more?page+1:null,has_more,snapshot};
  },

  async balance_lookup_order({search},_ctx){
    const q=String(search||'').trim();
    if(!/^(?:[0-9a-f-]{36}|P[A-Z0-9]{11})$/i.test(q))
      throw {status:400,code:'invalid_order',message:'Enter an exact order code or UUID'};
    let query=db.from('ex_orders')
      .select('id,order_code,user_id,amount,total,fee,from_method,to_method,receipt_url,receipt_hash,payout_receipt_url,status,created_at,updated_at,decided_at,balance_refunded_at,balance_debit_journal_id,shortfall_refunded_iqd,payout_iqd,payout_rounding_iqd,payout_settlement_id')
      .limit(1);
    query=/^[0-9a-f-]{36}$/i.test(q)?query.eq('id',q):query.eq('order_code',q.toUpperCase());
    const {data:order,error}=await query.maybeSingle();
    if(error)throw error;
    if(!order)throw {status:404,code:'order_not_found',message:'Order not found'};
    const [p,r,s,b]=await Promise.all([
      db.from('ex_profiles').select('id,full_name,username,email').eq('id',order.user_id).maybeSingle(),
      db.from('ex_refund_cases').select('id,status,amount_iqd,created_at,bank_verification_reference')
        .eq('order_id',order.id).maybeSingle(),
      db.from('ex_order_shortfall_refunds').select('*').eq('order_id',order.id)
        .order('created_at',{ascending:false}).limit(150),
      db.from('ex_customer_balances').select('user_id,available_iqd,held_iqd,updated_at')
        .eq('user_id',order.user_id).maybeSingle()
    ]);
    for(const result of [p,r,s,b])if(result.error)throw result.error;
    const adminIds=[...new Set((s.data||[]).map(row=>row.admin_id).filter(Boolean))];
    const actors=adminIds.length?await db.from('ex_profiles').select('id,full_name,username,email')
      .in('id',adminIds):{data:[],error:null};
    if(actors.error)throw actors.error;
    const profiles=Object.fromEntries([...(p.data?[p.data]:[]),...(actors.data||[])].map(row=>[row.id,row]));
    const expected=Number(order.total),refunded=Number(order.shortfall_refunded_iqd||0);
    let code=null;
    if(order.balance_refunded_at||r.data)code='already_refunded';
    else if(order.status!==STATUS_APPROVED)code='order_not_approved';
    else if(order.from_method==='USDT'||order.to_method==='USDT')code='iqd_orders_only';
    else if(!order.receipt_url&&!order.balance_debit_journal_id)code='original_funds_proof_required';
    else if(!Number.isSafeInteger(expected)||expected<=0||!Number.isSafeInteger(refunded)||refunded<0)
      code='invalid_payout_amount';
    else if(refunded>=expected)code='no_remaining_shortfall';
    return {order,profile:p.data,profiles,refund:r.data,shortfalls:s.data||[],
      balance:b.data||{user_id:order.user_id,available_iqd:0,held_iqd:0,updated_at:null},
      shortfall_summary:{eligible:code===null,code,expected_iqd:expected,
        refunded_iqd:refunded,remaining_iqd:Math.max(0,expected-refunded)}};
  },

  async balance_credit_refund({order_id,verification_reference,reason,failure_reason,
    confirmed_received},ctx){
    if(confirmed_received!==true)
      throw {status:400,code:'confirmation_required',message:'Confirm that customer funds were received'};
    const existing=await db.from('ex_orders').select('id,shortfall_refunded_iqd')
      .eq('id',order_id).maybeSingle();
    if(existing.error)throw existing.error;
    if(Number(existing.data?.shortfall_refunded_iqd||0)>0)
      throw {status:409,code:'partially_refunded',message:'An order with a shortfall credit cannot receive a full refund'};
    const {data,error}=await db.rpc('ex_admin_reject_and_refund',{
      p_order_id:order_id,p_admin_id:ctx.user.id,
      p_verification_reference:String(verification_reference||'').trim().slice(0,160),
      p_reason:String(reason||failure_reason||'').trim().slice(0,2000),
      p_confirmed_received:true
    });
    if(error){
      if(['23505','23514'].includes(error.code)){
        const order=await db.from('ex_orders').select('user_id').eq('id',order_id).maybeSingle();
        await db.from('ex_balance_risk_alerts').insert({
          user_id:order.data?.user_id||null,kind:'duplicate_or_ineligible_refund',
          reference_id:order_id,details:{code:error.code,actor:ctx.user.id}
        });
      }
      throw {status:409,code:error.code||'refund_failed',message:error.message,db:error};
    }
    return data;
  },

  async balance_credit_shortfall({order_id,amount_iqd,request_key,expected_refunded_iqd,reason,
    verification_reference,confirmed_shortfall},ctx){
    if(typeof order_id!=='string'||!UUID.test(order_id))
      throw {status:400,code:'invalid_order',message:'A valid order ID is required'};
    if(typeof request_key!=='string'||!UUID.test(request_key))
      throw {status:400,code:'invalid_request_key',message:'A valid submission key is required'};
    if(typeof amount_iqd!=='number'||!Number.isSafeInteger(amount_iqd)||amount_iqd<=0||amount_iqd>1000000000)
      throw {status:400,code:'invalid_amount',message:'Enter a positive whole number of IQD'};
    if(typeof expected_refunded_iqd!=='number'||!Number.isSafeInteger(expected_refunded_iqd)||
      expected_refunded_iqd<0||expected_refunded_iqd>1000000000)
      throw {status:400,code:'invalid_refund_snapshot',message:'Refresh the order before recording its shortfall'};
    if(confirmed_shortfall!==true)
      throw {status:400,code:'confirmation_required',message:'Confirm the actual unpaid shortfall'};
    const normalizedRequestKey=request_key.toLowerCase();
    const note=typeof reason==='string'?reason.trim():'';
    // New forms omit the manual reference. Derive its audit value from the same
    // canonical key on every retry; preserve references submitted by older tabs.
    const evidence=verification_reference==null?`shortfall:${normalizedRequestKey}`:
      typeof verification_reference==='string'?verification_reference.trim():'';
    if(note.length<10||note.length>2000)
      throw {status:400,code:'invalid_reason',message:'Explain the shortfall in 10 to 2000 characters'};
    if(evidence.length<6||evidence.length>160)
      throw {status:400,code:'invalid_evidence',message:'Provide a verification reference of 6 to 160 characters'};
    // Never generate a new request key on retry. The atomic RPC checks replay
    // equality, locks the order, caps credits at the net payout and records its
    // financial case, journal, balance change, audit and notification together.
    const {data,error}=await db.rpc('ex_admin_credit_shortfall',{
      p_order_id:order_id.toLowerCase(),p_admin_id:ctx.user.id,p_amount_iqd:amount_iqd,
      p_request_key:normalizedRequestKey,p_expected_refunded_iqd:expected_refunded_iqd,p_reason:note,
      p_verification_reference:evidence,p_confirmed_shortfall:true
    });
    if(error){
      const stale=/SHORTFALL_STATE_CHANGED/.test(error.message||'');
      const status=stale?409:error.code==='42501'?403:error.code==='22023'?400:
        error.code==='P0002'?404:['23505','23514','P0001'].includes(error.code)?409:500;
      const code=stale?'shortfall_stale':error.code||'shortfall_failed';
      throw {status,code,db:error,
        message:status===500?'The shortfall could not be saved; retry with the same submission':error.message};
    }
    // PostgREST may serialize the composite result as a row or a one-row array.
    const refund=Array.isArray(data)?(data.length===1?data[0]:null):data;
    if(!refund||typeof refund!=='object'||Array.isArray(refund)||typeof refund.id!=='string')
      throw {status:500,code:'shortfall_result_missing',message:'No credit result was returned; retry with the same submission'};
    return refund;
  },

  // Manual add / refund / deduct of a customer's balance. The database function
  // re-checks the acting admin (active, refunds permission), the per-operation and
  // daily caps, the idempotency key and posts the double-entry journal atomically.
  async balance_manual_find({query},ctx){
    const q=typeof query==='string'?query.trim().slice(0,80):'';
    if(q.length<2)return [];
    const {data,error}=await db.rpc('ex_admin_find_accounts',{p_query:q,p_admin_id:ctx.user.id});
    if(error)throw manualBalanceError(error);
    return data||[];
  },
  async balance_manual_overview({user_id,limit},ctx){
    if(user_id!=null&&(typeof user_id!=='string'||!UUID.test(user_id)))
      throw {status:400,code:'invalid_user',message:'هەژمارەکە دروست نییە'};
    const n=Number.isSafeInteger(limit)?Math.min(Math.max(limit,1),100):30;
    const [rows,totals]=await Promise.all([
      db.rpc('ex_admin_manual_adjustments',{p_limit:n,p_user_id:user_id?user_id.toLowerCase():null,p_admin_id:ctx.user.id}),
      db.rpc('ex_admin_adjustment_totals',{p_admin_id:ctx.user.id})
    ]);
    if(rows.error)throw manualBalanceError(rows.error);
    if(totals.error)throw manualBalanceError(totals.error);
    return {rows:rows.data||[],totals:totals.data||{}};
  },
  async balance_manual_adjust({user_id,mode,amount_iqd,note,request_key,order_code,confirmed},ctx){
    if(typeof user_id!=='string'||!UUID.test(user_id))
      throw {status:400,code:'invalid_user',message:'هەژمارەکە دروست نییە'};
    if(!['add','refund','deduct'].includes(mode))
      throw {status:400,code:'invalid_mode',message:'جۆری کردارەکە دروست نییە'};
    if(typeof request_key!=='string'||!UUID.test(request_key))
      throw {status:400,code:'invalid_request_key',message:'کلیلی داواکارییەکە دروست نییە'};
    if(typeof amount_iqd!=='number'||!Number.isSafeInteger(amount_iqd)||amount_iqd<1||amount_iqd>10000000)
      throw {status:400,code:'invalid_amount',message:'بڕەکە دەبێت لە 1 بۆ 10,000,000 دینار بێت'};
    const text=typeof note==='string'?note.trim():'';
    if(text.length<5||text.length>300)
      throw {status:400,code:'invalid_note',message:'هۆکار پێویستە و دەبێت لە 5 بۆ 300 پیت بێت'};
    if(confirmed!==true)
      throw {status:400,code:'confirmation_required',message:'کردارەکە پشتڕاست بکەرەوە'};
    const code=order_code==null||order_code===''?null:String(order_code).trim().toUpperCase().slice(0,40);
    const {data,error}=await db.rpc('ex_admin_adjust_balance',{
      p_user_id:user_id.toLowerCase(),p_mode:mode,p_amount_iqd:amount_iqd,p_note:text,
      p_request_key:request_key.toLowerCase(),p_order_code:code,p_admin_id:ctx.user.id
    });
    if(error)throw manualBalanceError(error);
    if(!data||typeof data!=='object'||typeof data.journal_id!=='string')
      throw {status:500,code:'manual_result_missing',message:'ئەنجامی کردارەکە نەگەڕایەوە؛ بە هەمان زانیاری دووبارە هەوڵ بدەرەوە'};
    return data;
  },

  async balance_claim_payout({payout_id,verification},ctx){
    const {data,error}=await db.rpc('ex_balance_claim_payout',{
      p_payout_id:payout_id,p_admin_id:ctx.user.id,
      p_verification:String(verification||'').trim().slice(0,160)
    });
    if(error)throw {status:409,code:error.code||'claim_failed',message:error.message};
    return data;
  },

  async balance_abort_processing({payout_id,reason,bank_reference,confirmed_unpaid},ctx){
    if(confirmed_unpaid!==true)
      throw {status:400,code:'proof_required',message:'Bank confirmation of nonpayment required'};
    const {data,error}=await db.rpc('ex_balance_abort_processing',{
      p_payout_id:payout_id,p_admin_id:ctx.user.id,
      p_reason:String(reason||'').trim().slice(0,500),
      p_bank_reference:String(bank_reference||'').trim().slice(0,160),
      p_confirmed_unpaid:true
    });
    if(error)throw {status:409,code:error.code||'abort_failed',message:error.message,db:error};
    return data;
  },

  async balance_cancel_payout({payout_id,reason},ctx){
    const {data,error}=await db.rpc('ex_balance_cancel_payout',{
      p_payout_id:payout_id,p_actor:ctx.user.id,
      p_reason:String(reason||'Cancelled by admin').slice(0,500)
    });
    if(error)throw {status:409,code:error.code||'cancel_failed',message:error.message,db:error};
    await audit(ctx.user.id,'balance_payout_cancelled',data.user_id,String(data.id));
    return data;
  },

  async balance_mark_payout_paid({payout_id,transfer_reference,
    destination_verification,receipt_url,note,confirmed},ctx){
    if(confirmed!==true)
      throw {status:400,code:'confirmation_required',message:'Actual external transfer must be verified'};
    const {data,error}=await db.rpc('ex_balance_mark_payout_paid',{
      p_payout_id:payout_id,p_admin_id:ctx.user.id,
      p_reference:String(transfer_reference||'').trim().slice(0,160),
      p_verification_reference:String(destination_verification||'').trim().slice(0,160),
      p_receipt_url:String(receipt_url||'').trim().slice(0,2000),
      p_note:String(note||'').trim().slice(0,500)
    });
    if(error)throw {status:409,code:error.code||'payout_failed',message:error.message,db:error};
    return data;
  },

  async balance_resolve_risk({id,status},ctx){
    if(!['reviewed','dismissed'].includes(status))
      throw {status:400,code:'bad_status',message:'Invalid resolution'};
    const {data,error}=await db.from('ex_balance_risk_alerts').update({
      status,resolved_at:new Date().toISOString(),resolved_by:ctx.user.id
    }).eq('id',id).eq('status','open').select().maybeSingle();
    if(error)throw error;
    if(data)await audit(ctx.user.id,'balance_risk_'+status,data.user_id,String(id));
    return {updated:!!data};
  },

  async ping(_payload, ctx) {
    return { pong: true, admin: ctx.profile.email };
  },

  async approve_order({ order_id, payout_receipt_url, admin_note, request_key,
    expected_updated_at, expected_total, confirmed_payout_iqd, confirmed_received, confirmed_paid }, ctx) {
    if (typeof order_id !== 'string' || !UUID.test(order_id))
      throw { status: 400, code: 'bad_input', message: 'A valid order_id is required' };
    order_id = order_id.toLowerCase();

    const { data: order, error: e1 } = await db
      .from('ex_orders').select('*').eq('id', order_id).single();
    if (e1 || !order) throw { status: 404, code: 'not_found', message: 'Order not found' };
    const plan = payoutPlan(expected_total, order.to_method, order.payout_policy);
    if (plan.applies) {
      if (typeof request_key !== 'string' || !UUID.test(request_key) ||
          !validApprovalTimestamp(expected_updated_at) || !plan.valid || confirmed_payout_iqd == null)
        throw {status:400,code:'approval_refresh_required',message:'نوێی بکەرەوە و بڕی ناردنەکە پێش پەسەندکردن پشتڕاست بکەرەوە'};
      const confirmed = payoutPlan(confirmed_payout_iqd, order.to_method);
      if (!confirmed.valid || confirmed.expected_iqd !== plan.payout_iqd)
        throw {status:400,code:'payout_amount_mismatch',message:'بڕی ناردن دەبێت لەگەڵ بڕی پیشاندراو یەک بێت'};
      if (confirmed_received !== true || confirmed_paid !== plan.requires_payout)
        throw {status:400,code:'confirmation_required',message:'وەرگرتنی پارە و دۆخی ناردنی بڕی پیشاندراو پشتڕاست بکەرەوە'};
      if (order.from_method !== 'USDT' &&
          (!payoutPlan(order.amount, order.to_method).valid || Number(order.amount) <= 0))
        throw {status:400,code:'invalid_payout_amount',message:'بڕی سەرچاوەی دینار دەبێت ژمارەیەکی تەواو بێت'};
      if ((admin_note != null && typeof admin_note !== 'string') || String(admin_note || '').trim().length > 500)
        throw {status:400,code:'bad_note',message:'Invalid order note'};
      const receipt = payout_receipt_url == null || payout_receipt_url === '' ? null
        : typeof payout_receipt_url === 'string' ? payout_receipt_url.trim() || null : false;
      if (receipt === false || (receipt !== null && (!plan.requires_payout || !validSettlementReceipt(order, receipt))))
        throw {status:400,code:'invalid_receipt',message:'Invalid payout receipt'};
      // The RPC checks exact-key replays before order state/stale checks. Do not
      // preclude a retry merely because the first approval already committed.
      const data = await settlementRpc('ex_admin_approve_order_settlement', {
        p_order_id:order_id,p_admin_id:ctx.user.id,p_request_key:request_key.toLowerCase(),
        // Preserve Postgres microseconds; a JS Date round-trip loses precision.
        p_expected_updated_at:expected_updated_at,p_expected_total:plan.expected_iqd,
        p_confirmed_payout_iqd:confirmed.expected_iqd,p_confirmed_received:confirmed_received,
        p_confirmed_paid:confirmed_paid,p_payout_receipt_url:receipt,p_admin_note:admin_note?.trim() || null
      }, 'settlement');
      return {...data.order,settlement:data.settlement,refund:data.refund || null};
    }
    if (order.to_method !== 'USDT')
      throw {status:400,code:'invalid_payout_route',message:'This order has no external payout destination'};
    if ([request_key,expected_updated_at,expected_total,confirmed_payout_iqd,confirmed_received,confirmed_paid]
        .some(value => value !== undefined))
      throw {status:409,code:'approval_stale',message:'ڕێڕەوی داواکارییەکە گۆڕاوە؛ نوێی بکەرەوە و دووبارە بپشکنە'};
    if (order.balance_refunded_at || !REVIEWABLE_ORDER_STATUSES.has(order.status)) {
      throw { status: 409, code: 'already_decided', message: 'Order is not ready for review' };
    }

    const patch = { status: STATUS_APPROVED, decided_at: new Date().toISOString(), handled_by:ctx.user.id };
    if (payout_receipt_url) patch.payout_receipt_url = String(payout_receipt_url).slice(0, 2000);
    if (admin_note)         patch.admin_note         = String(admin_note).slice(0, 500);

    const { data, error } = await db.from('ex_orders').update(patch).eq('id', order_id).in('status',[...REVIEWABLE_ORDER_STATUSES]).is('balance_refunded_at',null).select().single();
    if (error) throw { status: 500, code: 'db_error', message: error.message };

    await audit(ctx.user.id, 'approve_order', order.user_id, data.order_code);
    return data;
  },

  async reject_order({ order_id, reason }, ctx) {
    if (!order_id) throw { status: 400, code: 'bad_input', message: 'order_id is required' };

    const { data: order, error: e1 } = await db
      .from('ex_orders').select('*').eq('id', order_id).single();
    if (e1 || !order) throw { status: 404, code: 'not_found', message: 'Order not found' };
    if (order.balance_refunded_at || !REVIEWABLE_ORDER_STATUSES.has(order.status)) {
      throw { status: 409, code: 'already_decided', message: 'Order is not ready for review' };
    }

    const { data, error } = await db.from('ex_orders').update({
      status: STATUS_REJECTED, handled_by:ctx.user.id,
      admin_note: reason ? String(reason).slice(0, 500) : null,
      decided_at: new Date().toISOString()
    }).eq('id', order_id).in('status',[...REVIEWABLE_ORDER_STATUSES]).is('balance_refunded_at',null).select().single();
    if (error) throw { status:error.code==='PGRST116'?409:500, code:'db_error',message:error.message };

    await audit(ctx.user.id, 'reject_order', order.user_id, data.order_code);
    return data;
  },

  async request_order_correction({ order_id, reason }, ctx) {
    if (!order_id) throw { status: 400, code: 'bad_input', message: 'order_id is required' };
    const correctionRequest = String(reason == null ? '' : reason).trim().slice(0, 2000);
    if (correctionRequest.length < 5) {
      throw { status: 422, code: 'correction_required', message: 'Correction request must be at least 5 characters' };
    }

    const { data: order, error: findError } = await db
      .from('ex_orders').select('*').eq('id', order_id).single();
    if (findError || !order) throw { status: 404, code: 'not_found', message: 'Order not found' };
    if (![STATUS_PENDING, STATUS_CORRECTED, STATUS_NEEDS_CORRECTION, STATUS_REVIEW].includes(order.status)) {
      throw { status: 409, code: 'already_decided', message: 'A decided order cannot be corrected' };
    }

    const now = new Date().toISOString();
    const { data, error } = await db.from('ex_orders').update({
      status: STATUS_NEEDS_CORRECTION,
      correction_request: correctionRequest,
      correction_requested_at: now,
      correction_requested_by: ctx.user.id,
      correction_response: null,
      correction_responded_at: null,
      correction_count: Number(order.correction_count || 0) + 1,
      decided_at: null,
      updated_at: now
    }).eq('id', order_id).in('status', [STATUS_PENDING, STATUS_CORRECTED, STATUS_NEEDS_CORRECTION, STATUS_REVIEW]).select().maybeSingle();
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    if (!data) throw { status: 409, code: 'state_changed', message: 'Order state changed; please refresh' };

    let notificationSent = false;
    try {
      const code = data.order_code || String(data.order_number || '');
      const { error: notificationError } = await db.from('ex_notifications').insert({
        user_id: data.user_id,
        type: 'order_status',
        title: `داوای ڕاستکردنەوەی مامەڵەی ${code}`,
        message: correctionRequest,
        order_id: data.id
      });
      notificationSent = !notificationError;
    } catch { /* notification failure must not undo the order update */ }

    await audit(ctx.user.id, 'request_order_correction', data.user_id, `${data.order_code || data.order_number}: ${correctionRequest}`);
    return { ...data, notification_sent: notificationSent };
  },

  async list_order_correction_history({ order_id }, _ctx) {
    if (!order_id) throw { status: 400, code: 'bad_input', message: 'order_id is required' };

    const { data: order, error: orderError } = await db
      .from('ex_orders').select('id').eq('id', order_id).maybeSingle();
    if (orderError) throw { status: 500, code: 'db_error', message: orderError.message };
    if (!order) throw { status: 404, code: 'not_found', message: 'Order not found' };

    const { data, error } = await db
      .from('ex_order_correction_history')
      .select('id,order_id,correction_number,request,requested_at,old_data,new_data,customer_response,responded_at')
      .eq('order_id', order_id)
      .order('correction_number', { ascending: false });
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    return data || [];
  },

  // a ban can carry a reason (max 300 characters); the customer sees it on the banned screen
  async set_ban({ user_id, banned, reason }, ctx) {
    if (!user_id) throw { status: 400, code: 'bad_input', message: 'user_id is required' };
    if (user_id === ctx.user.id) {
      throw { status: 400, code: 'self_ban', message: 'You cannot ban yourself' };
    }
    const why = banned ? (String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) || null) : null;
    const { data, error } = await db.from('ex_profiles')
      .update({ is_banned: !!banned, ban_reason: why, banned_at: banned ? new Date().toISOString() : null })
      .eq('id', user_id).select('id, is_banned, ban_reason, banned_at').single();
    if (error) throw { status: 500, code: 'db_error', message: error.message };

    await audit(ctx.user.id, banned ? 'ban_user' : 'unban_user', user_id, null);
    return data;
  },

  async broadcast({ title, message, deliver_to_new }, ctx) {
    if (!title || !message) throw { status: 400, code: 'bad_input', message: 'title and message are required' };

    const { data: bc, error: e1 } = await db.from('ex_broadcasts').insert({
      title: String(title).slice(0, 200),
      message: String(message).slice(0, 2000),
      created_by: ctx.user.id,
      deliver_to_new: deliver_to_new !== false
    }).select().single();
    if (e1) throw { status: 500, code: 'db_error', message: e1.message };

    const { data: users, error: e2 } = await db.from('ex_profiles').select('id').eq('is_banned', false);
    if (e2) throw { status: 500, code: 'db_error', message: e2.message };

    const rows = (users || []).map(u => ({
      user_id: u.id, type: 'admin', title: bc.title, message: bc.message, broadcast_id: bc.id
    }));
    if (rows.length) {
      const { error: e3 } = await db.from('ex_notifications').insert(rows);
      if (e3) throw { status: 500, code: 'db_error', message: e3.message };
    }

    await audit(ctx.user.id, 'broadcast', null, bc.title);
    return { broadcast_id: bc.id, delivered: rows.length };
  },

  async support_case_summary(_payload, _ctx) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const [openResult, progressResult, resolvedResult, todayResult] = await Promise.all([
      db.from('ex_support_cases').select('id', { count: 'exact', head: true }).eq('status', 'open'),
      db.from('ex_support_cases').select('id', { count: 'exact', head: true }).eq('status', 'in_progress'),
      db.from('ex_support_cases').select('id', { count: 'exact', head: true }).eq('status', 'resolved'),
      db.from('ex_support_cases').select('id', { count: 'exact', head: true }).gte('created_at', today.toISOString())
    ]);
    const failed = [openResult, progressResult, resolvedResult, todayResult].find(result => result.error);
    if (failed) throw { status: 500, code: 'db_error', message: failed.error.message };
    return {
      open: openResult.count || 0,
      in_progress: progressResult.count || 0,
      unresolved: (openResult.count || 0) + (progressResult.count || 0),
      resolved: resolvedResult.count || 0,
      today: todayResult.count || 0
    };
  },

  async list_support_cases({ status = 'unresolved', limit = 200 }, _ctx) {
    const safeLimit = Math.max(1, Math.min(300, Number(limit) || 200));
    const safeStatus = ['unresolved', 'all', ...SUPPORT_STATUSES].includes(status) ? status : 'unresolved';
    let query = db.from('ex_support_cases').select('*').order('created_at', { ascending: false }).limit(safeLimit);
    if (safeStatus === 'unresolved') query = query.in('status', ['open', 'in_progress']);
    else if (safeStatus !== 'all') query = query.eq('status', safeStatus);
    const { data: cases, error } = await query;
    if (error) throw { status: 500, code: 'db_error', message: error.message };

    const userIds = [...new Set((cases || []).map(row => row.user_id).filter(Boolean))];
    let profileMap = {};
    if (userIds.length) {
      const { data: profiles, error: profileError } = await db
        .from('ex_profiles').select('id,full_name,email,phone').in('id', userIds);
      if (profileError) throw { status: 500, code: 'db_error', message: profileError.message };
      profileMap = Object.fromEntries((profiles || []).map(profile => [profile.id, profile]));
    }

    // the transaction each case is about, so the case shows it and opens it; only when it is the
    // customer's own (the app offers only those, and support-cases.js checks it when a case is sent)
    const orderCodes = [...new Set((cases || []).map(row => row.order_code).filter(Boolean))];
    let orderMap = {};
    if (orderCodes.length) {
      const { data: orders, error: orderError } = await db.from('ex_orders').select('*').in('order_code', orderCodes);
      if (orderError) throw { status: 500, code: 'db_error', message: orderError.message };
      orderMap = Object.fromEntries((orders || []).map(order => [order.order_code, order]));
    }

    return Promise.all((cases || []).map(async row => {
      let imageUrl = null;
      if (row.image_path) {
        const { data } = await db.storage.from('support-case-images').createSignedUrl(row.image_path, 600);
        imageUrl = data?.signedUrl || null;
      }
      const found = row.order_code ? orderMap[row.order_code] || null : null;
      const order = found && found.user_id === row.user_id ? found : null;
      const orderState = !row.order_code ? null : order ? 'linked' : found ? 'other_customer' : 'missing';
      return { ...row, profile: profileMap[row.user_id] || null, image_url: imageUrl, order, order_state: orderState };
    }));
  },

  async update_support_case({ id, status, admin_note }, ctx) {
    if (!id || !SUPPORT_STATUSES.has(status)) {
      throw { status: 400, code: 'bad_input', message: 'Valid case id and status are required' };
    }
    const note = String(admin_note == null ? '' : admin_note).trim().slice(0, 2000) || null;
    const { data: existing, error: findError } = await db
      .from('ex_support_cases').select('*').eq('id', id).maybeSingle();
    if (findError) throw { status: 500, code: 'db_error', message: findError.message };
    if (!existing) throw { status: 404, code: 'not_found', message: 'Support case not found' };

    const now = new Date().toISOString();
    const patch = {
      status,
      admin_note: note,
      assigned_admin: ctx.user.id,
      updated_at: now,
      resolved_at: ['resolved', 'closed'].includes(status) ? (existing.resolved_at || now) : null
    };
    const { data, error } = await db.from('ex_support_cases')
      .update(patch).eq('id', id).select().single();
    if (error) throw { status: 500, code: 'db_error', message: error.message };

    let notificationSent = false;
    if (existing.status !== data.status || (existing.admin_note || null) !== note) {
      const caseLabel = String(data.case_number).padStart(6, '0');
      const message = `دۆخ: ${supportStatusLabel(data.status)}` + (note ? ` — ${note}` : '');
      try {
        const { error: notificationError } = await db.from('ex_notifications').insert({
          user_id: data.user_id,
          type: 'support_case',
          title: `کەیسی ${caseLabel} نوێکرایەوە`,
          message: message.slice(0, 2000),
          support_case_id: data.id
        });
        notificationSent = !notificationError;
      } catch { /* a notification failure must not undo the case update */ }
    }

    await audit(ctx.user.id, 'update_support_case', data.user_id, `${String(data.case_number).padStart(6, '0')}: ${data.status}`);
    return { ...data, notification_sent: notificationSent };
  },

  async error_log_summary(_payload, _ctx) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    // warnings (the customer's own connection, refused requests) are not counted as errors
    const failures = () => db.from('ex_balance_failures').select('id', { count: 'exact', head: true });
    const [unresolvedResult, recentResult, criticalResult, balanceOpen, balanceRecent, balanceErrors] = await Promise.all([
      db.from('ex_error_logs').select('id', { count: 'exact', head: true }).is('resolved_at', null).neq('severity', 'warning'),
      db.from('ex_error_logs').select('id', { count: 'exact', head: true }).gte('last_seen', since).neq('severity', 'warning'),
      db.from('ex_error_logs').select('id', { count: 'exact', head: true }).is('resolved_at', null).eq('severity', 'critical'),
      failures().is('resolved_at', null),
      failures().gte('last_seen', since),
      failures().is('resolved_at', null).neq('outcome', 'refused')
    ]);
    const failed = [unresolvedResult, recentResult, criticalResult].find(result => result.error);
    if (failed) throw { status: 500, code: 'db_error', message: failed.error.message };
    return {
      unresolved: unresolvedResult.count || 0,
      last_24h: recentResult.count || 0,
      critical: criticalResult.count || 0,
      // failed balance credits and debits; errors: the ones no rule explains
      balance: { unresolved: balanceOpen.count || 0, last_24h: balanceRecent.count || 0, errors: balanceErrors.count || 0 }
    };
  },

  // ── user activity (screens and time on the site) ──────────────
  async activity_overview({ days = 7 } = {}, _ctx) {
    const { data, error } = await db.rpc('ex_admin_activity_overview', { p_days: Math.max(1, Math.min(90, Number(days) || 7)) });
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    return data || {};
  },
  async activity_user({ user_id, days = 30 } = {}, _ctx) {
    if (!isUuid(user_id)) throw { status: 400, code: 'bad_input', message: 'user_id is required' };
    const { data, error } = await db.rpc('ex_admin_activity_user', { p_user: user_id, p_days: Math.max(1, Math.min(90, Number(days) || 30)) });
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    return data || {};
  },

  // ── WhatsApp notifications: who has them, and on / off ─────────
  async whatsapp_subscribers(_payload, _ctx) {
    const { data, error } = await db.rpc('ex_admin_whatsapp_subscribers');
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    return Array.isArray(data) ? data : [];
  },
  async whatsapp_set({ user_id, enabled } = {}, ctx) {
    if (!isUuid(user_id) || typeof enabled !== 'boolean') throw { status: 400, code: 'bad_input', message: 'user_id and enabled are required' };
    const { data, error } = await db.rpc('ex_admin_whatsapp_set', { p_user: user_id, p_enabled: enabled, p_admin: ctx.user.id });
    if (error) {
      if (/phone_not_verified/.test(error.message)) throw { status: 409, code: 'phone_not_verified', message: 'ژمارەی ئەم هەژمارە پشتڕاست نەکراوەتەوە؛ ناتوانرێت ئاگاداری واتسئاپی بۆ چالاک بکرێت' };
      if (/not_subscribed/.test(error.message)) throw { status: 404, code: 'not_subscribed', message: 'ئەم هەژمارە ڕێکخستنی واتسئاپی نییە' };
      throw { status: 500, code: 'db_error', message: error.message };
    }
    if (data?.changed) await audit(ctx.user.id, enabled ? 'whatsapp_enable' : 'whatsapp_disable', user_id, null);
    return data;
  },

  // ── pause switches: the whole site or one section (ex_site_controls) ──
  async site_controls(_payload, _ctx) {
    const [controls, log, schedules] = await Promise.all([
      db.from('ex_site_controls').select('*'),
      db.from('ex_site_control_log').select('*').order('changed_at', { ascending: false }).limit(30),
      db.from('ex_site_schedules').select('key,open_at,close_at,days,message,is_active,last_state,updated_at')
    ]);
    if (controls.error) throw { status: 500, code: 'db_error', message: controls.error.message };
    const rows = controls.data || [], history = log.error ? [] : (log.data || []);
    const ids = [...new Set([...rows.map(r => r.updated_by), ...history.map(r => r.changed_by)].filter(Boolean))];
    const names = {};
    if (ids.length) {
      const { data } = await db.from('ex_profiles').select('id,full_name,email').in('id', ids);
      (data || []).forEach(p => { names[p.id] = p.full_name || p.email || null; });
    }
    return {
      controls: rows.map(r => ({ ...r, updated_by_name: names[r.updated_by] || null })),
      log: history.map(r => ({ ...r, changed_by_name: names[r.changed_by] || null })),
      schedules: schedules.error ? [] : (schedules.data || [])
    };
  },
  // working hours: one per switch; opens and closes it by itself (Asia/Baghdad)
  async site_schedule_save({ key, open_at, close_at, days, message, is_active } = {}, ctx) {
    const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (!SITE_KEYS.includes(key) || !TIME.test(String(open_at)) || !TIME.test(String(close_at)) || open_at === close_at)
      throw { status: 400, code: 'bad_input', message: 'کاتی کردنەوە و داخستن دیاری بکە' };
    const dayList = [...new Set((Array.isArray(days) ? days : []).map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))];
    if (!dayList.length) throw { status: 400, code: 'bad_input', message: 'لانیکەم یەک ڕۆژ هەڵبژێرە' };
    const text = message == null ? null : String(message).trim().slice(0, 300) || null;
    const { data, error } = await db.rpc('ex_admin_site_schedule_save', {
      p_key: key, p_open: open_at, p_close: close_at, p_days: dayList, p_message: text, p_active: is_active !== false, p_admin: ctx.user.id
    });
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    await audit(ctx.user.id, 'site_schedule_save', null, { key, open_at, close_at, days: dayList, is_active: is_active !== false });
    return data;
  },
  async site_schedule_delete({ key } = {}, ctx) {
    if (!SITE_KEYS.includes(key)) throw { status: 400, code: 'bad_input', message: 'key is required' };
    const { error } = await db.rpc('ex_admin_site_schedule_delete', { p_key: key, p_admin: ctx.user.id });
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    await audit(ctx.user.id, 'site_schedule_delete', null, { key });
    return { ok: true };
  },
  async site_control_set({ key, paused, message } = {}, ctx) {
    if (!(SITE_KEYS.includes(key) || key === REFUND_AMOUNT_KEY) || typeof paused !== 'boolean') throw { status: 400, code: 'bad_input', message: 'key and paused are required' };
    const text = message == null || key === REFUND_AMOUNT_KEY ? null : String(message).trim().slice(0, 300) || null;
    const { data, error } = await db.rpc('ex_admin_site_control_set', { p_key: key, p_paused: paused, p_message: text, p_admin: ctx.user.id });
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    await audit(ctx.user.id, paused ? 'site_pause' : 'site_resume', null, { key, message: text });
    return data;
  },

  // ── the customer app's Telegram support link (ex_support_links) ──
  async support_link_get(_payload, _ctx) {
    const { data, error } = await db.from('ex_support_links').select('key,url,updated_at,updated_by').eq('key', 'telegram').maybeSingle();
    if (error || !data) throw { status: 500, code: 'db_error', message: 'لینکی پشتگیری بار نەبوو' };
    const { updated_by, ...link } = data;
    if (!updated_by) return { ...link, updated_by_name: null };
    const { data: person } = await db.from('ex_profiles').select('full_name,email').eq('id', updated_by).maybeSingle();
    return { ...link, updated_by_name: person?.full_name || person?.email || null };
  },
  async support_link_set({ url } = {}, ctx) {
    const link = telegramLink(url);
    if (!link) throw { status: 400, code: 'invalid_link', message: 'لینکێکی دروستی تیلیگرام بنووسە، وەک https://t.me/username' };
    // the database keeps who changed it and what it was
    const { error } = await db.rpc('ex_admin_support_link_set', { p_key: 'telegram', p_url: link, p_admin: ctx.user.id });
    if (error) throw error.code === '23514'
      ? { status: 400, code: 'invalid_link', message: 'ئەم لینکەی تیلیگرام قبوڵ نەکرا' }
      : { status: 500, code: 'db_error', message: 'لینکەکە پاشەکەوت نەکرا؛ دووبارە هەوڵ بدەرەوە' };
    return actions.support_link_get({}, ctx);
  },

  // ── banners: dashboard slides and screen banners (ex_banners, bucket "banners") ──
  async banners_list(_payload, _ctx) {
    const [list, seen] = await Promise.all([
      db.from('ex_banners').select('*').order('kind').order('sort_order').order('created_at'),
      db.from('ex_banner_seen').select('banner_id')
    ]);
    if (list.error) throw { status: 500, code: 'db_error', message: list.error.message };
    const views = {};
    (seen.data || []).forEach(r => { views[r.banner_id] = (views[r.banner_id] || 0) + 1; });
    return (list.data || []).map(b => ({ ...b, seen: views[b.id] || 0 }));
  },
  // a one-time upload address for one new WebP image; the browser sends the file straight to storage
  async banner_upload_url({ kind } = {}, _ctx) {
    if (!BANNER_KINDS.includes(kind)) throw { status: 400, code: 'bad_input', message: 'kind is required' };
    const path = (kind === 'slide' ? 'slides/' : 'popups/') + globalThis.crypto.randomUUID() + '.webp';
    const { data, error } = await db.storage.from('banners').createSignedUploadUrl(path);
    if (error) throw { status: 500, code: 'storage_error', message: error.message };
    return { path: data.path || path, token: data.token };
  },
  async banner_save(payload = {}, ctx) {
    const row = bannerRow(payload);
    const id = payload.id == null ? null : payload.id;
    if (id !== null && !isUuid(id)) throw { status: 400, code: 'bad_input', message: 'id is not valid' };
    const [folder, file] = row.image_path.split('/');
    const { data: files, error: fileError } = await db.storage.from('banners').list(folder, { search: file, limit: 1 });
    if (fileError || !(files || []).some(f => f.name === file))
      throw { status: 400, code: 'image_missing', message: 'وێنەکە بار نەکرا؛ دووبارە هەڵیبژێرەوە' };
    let previous = null, saved;
    if (id) {
      const { data: old, error } = await db.from('ex_banners').select('id,kind,image_path').eq('id', id).maybeSingle();
      if (error) throw { status: 500, code: 'db_error', message: error.message };
      if (!old) throw { status: 404, code: 'not_found', message: 'ئەم بانەرە نەدۆزرایەوە' };
      if (old.kind !== row.kind) throw { status: 400, code: 'bad_input', message: 'kind cannot change' };
      previous = old;
      const { data, error: saveError } = await db.from('ex_banners')
        .update({ ...row, updated_at: new Date().toISOString(), updated_by: ctx.user.id }).eq('id', id).select('*').single();
      if (saveError) throw { status: 500, code: 'db_error', message: saveError.message };
      saved = data;
    } else {
      const { data: last } = await db.from('ex_banners').select('sort_order').eq('kind', row.kind)
        .order('sort_order', { ascending: false }).limit(1);
      const sort_order = ((last && last[0] && last[0].sort_order) || 0) + 1;
      const { data, error } = await db.from('ex_banners')
        .insert({ ...row, sort_order, created_by: ctx.user.id, updated_by: ctx.user.id }).select('*').single();
      if (error) throw { status: 500, code: 'db_error', message: error.message };
      saved = data;
    }
    // a replaced picture leaves storage
    if (previous && previous.image_path !== saved.image_path) await db.storage.from('banners').remove([previous.image_path]).catch(() => null);
    await audit(ctx.user.id, id ? 'banner_update' : 'banner_create', null, { id: saved.id, kind: saved.kind });
    return saved;
  },
  async banner_set_active({ id, is_active } = {}, ctx) {
    if (!isUuid(id) || typeof is_active !== 'boolean') throw { status: 400, code: 'bad_input', message: 'id and is_active are required' };
    const { data, error } = await db.from('ex_banners')
      .update({ is_active, updated_at: new Date().toISOString(), updated_by: ctx.user.id }).eq('id', id).select('id,is_active').maybeSingle();
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    if (!data) throw { status: 404, code: 'not_found', message: 'ئەم بانەرە نەدۆزرایەوە' };
    await audit(ctx.user.id, is_active ? 'banner_show' : 'banner_hide', null, { id });
    return data;
  },
  // the new order of one kind, first to last
  async banner_reorder({ ids } = {}, ctx) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 || !ids.every(isUuid)) throw { status: 400, code: 'bad_input', message: 'ids are required' };
    for (let i = 0; i < ids.length; i++) {
      const { error } = await db.from('ex_banners').update({ sort_order: i + 1 }).eq('id', ids[i]);
      if (error) throw { status: 500, code: 'db_error', message: error.message };
    }
    await audit(ctx.user.id, 'banner_reorder', null, { ids });
    return { ok: true };
  },
  async banner_delete({ id } = {}, ctx) {
    if (!isUuid(id)) throw { status: 400, code: 'bad_input', message: 'id is required' };
    const { data, error } = await db.from('ex_banners').delete().eq('id', id).select('id,kind,image_path').maybeSingle();
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    if (data) await db.storage.from('banners').remove([data.image_path]).catch(() => null);
    await audit(ctx.user.id, 'banner_delete', null, { id });
    return { deleted: !!data };
  },

  async list_error_logs({ status = 'unresolved', limit = 200 }, _ctx) {
    const safeLimit = Math.max(1, Math.min(300, Number(limit) || 200));
    const safeStatus = ['unresolved', 'resolved', 'all'].includes(status) ? status : 'unresolved';
    let query = db.from('ex_error_logs').select('*').order('last_seen', { ascending: false }).limit(safeLimit);
    if (safeStatus === 'unresolved') query = query.is('resolved_at', null);
    if (safeStatus === 'resolved') query = query.not('resolved_at', 'is', null);
    const { data, error } = await query;
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    // whose error it was: name and number next to the e-mail
    const ids = [...new Set((data || []).map(row => row.user_id).filter(Boolean))];
    if (ids.length) {
      const { data: people } = await db.from('ex_profiles').select('id,full_name,phone').in('id', ids);
      const byId = new Map((people || []).map(p => [p.id, p]));
      for (const row of data) {
        const p = byId.get(row.user_id);
        if (p) { row.user_name = p.full_name || null; row.user_phone = p.phone || null; }
      }
    }
    return data || [];
  },

  async resolve_error_log({ id }, ctx) {
    if (!id) throw { status: 400, code: 'bad_input', message: 'id is required' };
    const { data, error } = await db.from('ex_error_logs')
      .update({ resolved_at: new Date().toISOString(), resolved_by: ctx.user.id })
      .eq('id', id).is('resolved_at', null).select('id').maybeSingle();
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    await audit(ctx.user.id, 'resolve_error_log', null, String(id).slice(0, 80));
    return { id, resolved: !!data };
  },

  async resolve_all_error_logs(_payload, ctx) {
    const { data, error } = await db.from('ex_error_logs')
      .update({ resolved_at: new Date().toISOString(), resolved_by: ctx.user.id })
      .is('resolved_at', null).select('id');
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    await audit(ctx.user.id, 'resolve_all_error_logs', null, String((data || []).length));
    return { resolved: (data || []).length };
  },

  // ── balance credits and debits that failed (_lib/balance-failures.js) ──
  async balance_failure_list({ status = 'unresolved' }, _ctx) {
    let query = db.from('ex_balance_failures').select('*').order('last_seen', { ascending: false }).limit(300);
    if (status === 'unresolved') query = query.is('resolved_at', null);
    if (status === 'resolved') query = query.not('resolved_at', 'is', null);
    const { data, error } = await query;
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    const rows = data || [];
    const ids = [...new Set(rows.flatMap(row => [row.user_id, row.actor_id, row.resolved_by]).filter(Boolean))];
    const people = await balanceRelationRows('ex_profiles', 'id,full_name,username,phone,email', ids);
    const byId = new Map(people.map(person => [person.id, person]));
    const person = id => byId.get(id) || null;
    return rows.map(({ dedupe_key: _key, ...row }) => ({ ...row,
      user: person(row.user_id), actor: person(row.actor_id), resolver: person(row.resolved_by) }));
  },
  async balance_failure_resolve({ id }, ctx) {
    if (!isUuid(id)) throw { status: 400, code: 'bad_input', message: 'id is required' };
    const { data, error } = await db.from('ex_balance_failures')
      .update({ resolved_at: new Date().toISOString(), resolved_by: ctx.user.id })
      .eq('id', id.toLowerCase()).is('resolved_at', null).select('id').maybeSingle();
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    if (data) await audit(ctx.user.id, 'balance_failure_resolve', null, data.id);
    return { id, resolved: !!data };
  },
  // only what the admin has on screen: an entry that arrives meanwhile, or grows, stays open
  async balance_failure_resolve_all({ before }, ctx) {
    if (!validApprovalTimestamp(before)) throw { status: 400, code: 'bad_input', message: 'before is required' };
    const { data, error } = await db.from('ex_balance_failures')
      .update({ resolved_at: new Date().toISOString(), resolved_by: ctx.user.id })
      .is('resolved_at', null).lte('last_seen', before).select('id');
    if (error) throw { status: 500, code: 'db_error', message: error.message };
    await audit(ctx.user.id, 'balance_failure_resolve_all', null, String((data || []).length));
    return { resolved: (data || []).length };
  },
  // the panel's own report of a failure this server never saw: no connection, a form that stopped it, or an approval with a refund
  async balance_failure_report({ action, payload, code, message, status, network, blocked, occurred_at }, ctx) {
    const id = await logBalanceFailure(ctx.req, String(action || ''), payload, ctx.user,
      { code: typeof code === 'string' ? code : null, message, status, network: network === true, blocked: blocked === true,
        db: network !== true && blocked !== true && typeof message === 'string' ? { code, message } : null }, occurred_at);
    return { logged: !!id };
  }
};

// A failure inside the panel also goes to the error log. The security module
// is loaded on first use (dynamic import), so this file still loads on its own.
let securityLib = null;
async function logAdminFailure(req, options) {
  try {
    securityLib = securityLib || await import('./_lib/security.js');
    await securityLib.recordAppError(securityLib.requestContext(req), options);
  } catch { /* logging must never change the answer */ }
}

// A failed credit or debit of a customer's balance has a log of its own. Returns the entry's id, or null
// when the action does not touch a balance.
async function logBalanceFailure(req, action, payload, user, problem, reportedAt = null) {
  try {
    const failures = await import('./_lib/balance-failures.js');
    const attempt = failures.panelAttempt(action, payload);
    if (!attempt) return null;
    securityLib = securityLib || await import('./_lib/security.js');
    return await failures.recordBalanceFailure(securityLib.requestContext(req),
      { ...attempt, actor_id: user?.id, ...(reportedAt ? { occurred_at: reportedAt, device_report: true, blocked: problem.blocked } : {}) }, problem);
  } catch { return null; }
}

// ── handler ──────────────────────────────────────────────────
export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return fail(res, 405, 'Method not allowed', 'method_not_allowed');
  }
  if (!SUPABASE_URL || !SERVICE_KEY) {
    // Config problem, not the caller's fault — and never echo the key back.
    return fail(res, 500, 'Server is not configured', 'missing_env');
  }

  let adminAction = '', adminPayload = null, adminUser = null;
  try {
    const ctx  = { ...await requireAdmin(req), req };
    adminUser = ctx.user;
    const body = await readBody(req);
    const name = String(body.action || '');
    adminAction = name;
    adminPayload = body.payload || {};
    const run  = actions[name];

    if (!run) return fail(res, 400, 'Unknown action: ' + name, 'unknown_action');

    assertStaffAction(ctx.profile,name);

    const data = await run(adminPayload, ctx);
    return ok(res, data);

  } catch (err) {
    const balanceFailure = await logBalanceFailure(req, adminAction, adminPayload, adminUser, err);
    if (!balanceFailure && (!err?.status || err.status >= 500)) {
      // a real failure inside the panel: it belongs in the error log too
      await logAdminFailure(req, {
        source: 'server', severity: 'error', operation: `admin:${adminAction || 'unknown'}`.slice(0, 100),
        code: err?.code || null, status: err?.status || 500,
        message: err?.message || 'Internal server error', user: adminUser
      });
    }
    if (err && err.status) return fail(res, err.status, err.message, err.code);
    console.error('[api/admin]', err);           // full detail stays in Vercel logs
    return fail(res, 500, 'Internal server error', 'server_error');
  }
}
