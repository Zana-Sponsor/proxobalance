import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { validateIdentityImages, KYC_IMAGE_ERRORS } from '../supabase/functions/receipt-read/identity-validation.js';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const app = read('../assets/js/app.js');
const html = read('../index.html');
const adminHtml = read('../exchange-admin.html');
const admin = read('../assets/js/admin.js');
const adminDetailsCss = read('../assets/css/admin-details.css');
const edge = read('../supabase/functions/receipt-read/index.ts');
const oldMigration = read('../supabase/migrations/20261121230833_identity_verification_ocr.sql');
const migration = read('../supabase/migrations/20261121233709_kyc_customer_ocr_drafts.sql');
const nameModule = read('../assets/js/kyc-name.js');
const KycName = runInNewContext(`${nameModule}\nwindow.KycName;`, { window: {} });

test('the customer app has no identity verification any more: no screen, no gate, no status calls', () => {
  assert.doesNotMatch(html, /id="pageVerify"|id="exchangeKycGate"|openVerifyPage|kyc-screen\.css|kyc-name\.js|pfMenuKycSub|pfVerifiedDot/);
  assert.doesNotMatch(app, /ex_kyc_my_status|ex_kyc_submit|ex_kyc_ocr_draft_|submitKyc|renderVerifyPage|kycExchangeBlocked|showKycExchangeBlocked/);
  assert.doesNotMatch(app, /verify:'pageVerify'/);
  assert.equal(existsSync(new URL('../assets/css/kyc-screen.css', import.meta.url)), false);
  // the database rule that blocked new orders goes with the screen
  const gate = read('../supabase/migrations/20261204114315_remove_customer_kyc_gate.sql');
  assert.match(gate, /drop trigger if exists trg_ex_orders_zz_kyc_gate on public\.ex_orders/);
  assert.match(gate, /create or replace function public\.ex_kyc_exchange_blocked\(p_user_id uuid\)[\s\S]*?select false;/);
});
test('identity OCR classifies each front/back image and rejects mixed types or wrong sides', () => {
  const valid = validateIdentityImages({
    is_identity_document:true, document_type:'driving_license', image_checks:[
      {document_type:'driving_license',side:'front',is_identity_document:true},
      {document_type:'driving_license',side:'back',is_identity_document:true}
    ]
  }, ['front','back']);
  assert.deepEqual(valid, {isIdentityDocument:true,documentType:'driving_license',errorCode:null});

  const mixed = validateIdentityImages({
    is_identity_document:true, document_type:'driving_license', image_checks:[
      {document_type:'driving_license',side:'front',is_identity_document:true},
      {document_type:'national_id',side:'back',is_identity_document:true}
    ]
  }, ['front','back']);
  assert.equal(mixed.errorCode, KYC_IMAGE_ERRORS.mismatch);
  assert.equal(mixed.isIdentityDocument, false);

  const reversed = validateIdentityImages({
    is_identity_document:true, document_type:'national_id', image_checks:[
      {document_type:'national_id',side:'back',is_identity_document:true},
      {document_type:'national_id',side:'front',is_identity_document:true}
    ]
  }, ['front','back']);
  assert.equal(reversed.errorCode, KYC_IMAGE_ERRORS.mismatch);
  assert.equal(validateIdentityImages({is_identity_document:false}, ['front']).errorCode, KYC_IMAGE_ERRORS.invalid);
  assert.equal(validateIdentityImages({is_identity_document:true}, ['front']).errorCode, KYC_IMAGE_ERRORS.uncertain);
  assert.match(edge, /validateIdentityImages\(result, imageSlots\.map\(slot => slot\.side\)\)/);
  assert.match(edge, /image_checks: \{ type: 'ARRAY'/);
});

test('full three-part English, Arabic, and Kurdish spellings are accepted; incomplete names are not', () => {
  assert.equal(KycName.validThreePartName('Zana Ahmed Hassan'), true);
  assert.equal(KycName.validThreePartName('زانا ئەحمەد حەسەن'), true);
  assert.equal(KycName.validThreePartName('أحمد علي حسن'), true);
  assert.equal(KycName.validThreePartName('Zana Ahmed'), false);
  assert.equal(KycName.validThreePartName('Zana'), false);
  assert.equal(KycName.relation('Zana Ahmed Hassan', 'زانا ئەحمەد حەسەن'), 'same_translit');
  assert.equal(KycName.relation('Ahmed Ali Hasan', 'أحمد علي حسن'), 'same_translit');
  assert.equal(KycName.relation('Zana Ahmed Hassan', 'زانا سەعید حەسەن'), 'different_script');
});

test('admin review compares submitted and extracted dates and keeps approval/rejection manual', () => {
  assert.match(admin, /submitted_document_issue_date/);
  assert.match(admin, /submitted_document_expiry_date/);
  assert.match(admin, /extracted_document_issue_date/);
  assert.match(admin, /extracted_document_expiry_date/);
  assert.match(admin, /kycOcrDataCard\('submitted'/);
  assert.match(admin, /kycOcrDataCard\('extracted'/);
  assert.match(admin, /p_decision:decision/);
  assert.match(admin, /if\(reasonEl && !reasonEl\.value\.trim\(\) && review\.suggestion\) reasonEl\.value=review\.suggestion/);
  assert.match(admin, /kyc-ocr-card-grid/);
  assert.match(adminDetailsCss, /\.kyc-ocr-card-grid/);
  assert.match(adminHtml, /assets\/js\/kyc-name\.js\?v=1/);
  assert.match(adminHtml, /admin\.js\?v=47/);
});

test('OCR remains private; customer draft RPCs are owner-scoped and storage uploads are draft-aware', () => {
  assert.match(oldMigration, /alter table public\.ex_identity_verification_ocr enable row level security/i);
  assert.match(oldMigration, /revoke all on table public\.ex_identity_verification_ocr from public, anon, authenticated/i);
  assert.match(migration, /revoke all on table public\.ex_identity_verification_ocr_drafts from public, anon, authenticated/i);
  assert.match(migration, /grant all on table public\.ex_identity_verification_ocr_drafts to service_role/i);
  assert.match(migration, /where d\.draft_id=p_draft_id and d\.user_id=auth\.uid\(\)/);
  assert.match(migration, /d\.draft_id=p_folder::uuid and d\.user_id=v_uid and d\.expires_at>now\(\)/);
  assert.match(migration, /ocr_attempts<3/);
  assert.match(migration, /grant execute on function public\.ex_kyc_ocr_draft_result\(uuid\) to authenticated/i);
  assert.match(migration, /revoke all on function public\.ex_admin_kyc_ocr_result\(uuid\) from public,anon/i);
  assert.match(migration, /perform public\.ex_kyc_assert_admin\(\)/);
  assert.doesNotMatch(migration, /grant select on table public\.ex_identity_verification_ocr(?:_drafts)? to authenticated/i);
});

test('draft OCR uses private Edge authentication and reads only validated owner-path files', () => {
  assert.match(migration, /vault\.decrypted_secrets[\s\S]*name='receipt_read_key'/);
  assert.match(migration, /jsonb_build_object\('identity_draft_id',p_draft_id\)/);
  assert.match(edge, /if \(identityDraftId\)[\s\S]*readIdentity\(identityDraftId, true\)/);
  assert.match(edge, /if \(verificationId\)[\s\S]*readIdentity\(verificationId\)/);
  assert.match(edge, /storage\.from\(KYC_BUCKET\)\.download\(slot\.path\)/);
  assert.match(edge, /extracted_document_issue_date: imageValidation\.isIdentityDocument \? validIssueDate : null/);
  assert.match(edge, /extracted_document_expiry_date: imageValidation\.isIdentityDocument \? validExpiryDate : null/);
  assert.match(edge, /issue_date: S, expiry_date: S/);
  assert.doesNotMatch(edge, /console\.(log|info|warn)\([^\n]*(result|text|full_legal_name|document_number)/i);
});

test('final submit requires three name parts and validates dates while preserving pending/manual-review behavior', () => {
  assert.match(migration, /array_length\(regexp_split_to_array\(v_name,' '\),1\)<>3/);
  assert.match(migration, /p_document_issue_date>\(now\(\) at time zone 'Asia\/Baghdad'\)::date/);
  assert.match(migration, /p_document_expiry_date<=p_document_issue_date/);
  assert.match(migration, /values\(p_verification_id,v_uid,v_req_id,p_document_type,v_name,p_date_of_birth,v_number,p_front_path,p_back_path,p_document_issue_date,p_document_expiry_date,'pending',now\(\)\)/);
  assert.match(migration, /grant execute on function public\.ex_kyc_submit\(uuid,text,text,date,text,text,text,date,date\) to authenticated/i);
  assert.match(migration, /ex_identity_ocr_enqueue/);
});
