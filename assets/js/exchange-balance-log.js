/* The balance log (#errBalancePane): every credit or debit of a customer's balance that failed, from this panel
   or the customer app. The servers write the entries (api-handlers/_lib/balance-failures.js); this file shows them
   and reports the failures the panel's server never sees: no connection, a form that stopped a deduction larger than
   the balance, and an approval with a refund. */
(function(){
  'use strict';
  var ACTIONS={
    manual_add:'زیادکردنی دەستیی باڵانس',manual_refund:'گەڕاندنەوەی دەستی بۆ باڵانس',manual_deduct:'کەمکردنەوەی دەستیی باڵانس',
    order_refund:'ڕەتکردنەوەی ئۆردەر و گەڕاندنەوەی پارە',order_full_refund:'گەڕاندنەوەی هەموو پارەی ئۆردەر',
    cancel_refund:'گەڕاندنەوەی پارەی ئۆردەری هەڵوەشێنراوە',approved_refund:'گەڕاندنەوەی پارە دوای پەسەندکردن',
    approval_credit:'گەڕاندنەوەی پارە لەگەڵ پەسەندکردن',amount_correction:'ڕاستکردنەوەی بڕی ئۆردەر',
    payout_release:'گەڕاندنەوەی پارەی گیراو بۆ باڵانس',payout_paid:'تەواوکردنی ناردنی باڵانس',
    balance_order:'ناردنی داواکاری لە باڵانسەوە',order_cancel:'هەڵوەشاندنەوەی داواکاری و گەڕانەوەی پارە',
    payout_request:'داواکاری ناردنی باڵانس',payout_cancel:'هەڵوەشاندنەوەی ناردنی باڵانس'
  };
  var OUTCOMES={refused:'ڕێگەی پێنەدرا',error:'هەڵەی سیستەم',unknown:'ئەنجام نادیارە'};
  // why it failed, in plain words; the code itself is always shown beside it
  var REASONS=[
    ['باڵانسی بەردەست بەشی ئەم بڕە ناکات','INSUFFICIENT_BALANCE'],
    ['باڵانسی کڕیارەکە لە ئەپەکەدا بار نەبوو، بۆیە نەیتوانی بنێرێت','BALANCE_NOT_LOADED'],
    ['ئەو ئادمینە مۆڵەتی ئەم کارەی نییە','ADMIN_REQUIRED','STAFF_PERMISSION_REQUIRED','PAYOUT_NOT_OWNED'],
    ['تەنها سوپەر ئادمین دەتوانێت ئەم کارە بکات','SUPER_ADMIN_REQUIRED'],
    ['هەژمارەکە نەدۆزرایەوە','ACCOUNT_NOT_FOUND','INVALID_USER'],
    ['ئۆردەرەکە نەدۆزرایەوە، یان هی ئەم هەژمارە نییە','ORDER_NOT_FOUND','NOT_FOUND','INVALID_ORDER'],
    ['بڕەکە دروست نییە، یان لە سنووری ڕێگەپێدراو دەرچووە','AMOUNT_INVALID','INVALID_AMOUNT','PAYOUT_AMOUNT_OUT_OF_RANGE','AMOUNT_TOO_LOW','INVALID_PAYOUT_AMOUNT'],
    ['بڕەکە دیناری تەواو نییە','AMOUNT_NOT_WHOLE'],
    ['بڕی وەرگیراو دروست نییە، یان لە بڕی نێردراو زیاترە','INVALID_TOTAL'],
    ['هۆکارەکە نەنووسراوە، یان درێژییەکەی دروست نییە','NOTE_REQUIRED','INVALID_NOTE','INVALID_REASON','REASON_TOO_LONG'],
    ['سنووری ڕۆژانەی کردارەکانی باڵانس (50,000,000 دینار) تەواو بووە','DAILY_LIMIT_EXCEEDED'],
    ['هەمان داواکاری پێشتر بە زانیارییەکی جیاواز نێردرابوو','REQUEST_KEY_REUSED','SHORTFALL_REQUEST_KEY_CONFLICT','SETTLEMENT_REQUEST_KEY_CONFLICT','ORDER_CORRECTION_REQUEST_KEY_CONFLICT','BALANCE_REQUEST_KEY_CONFLICT'],
    ['ئۆردەرەکە لەو نێوانەدا گۆڕابوو؛ پێویست بوو پەڕەکە نوێ بکرێتەوە','ORDER_CORRECTION_STALE','ORDER_SETTLEMENT_STALE','SHORTFALL_STATE_CHANGED','APPROVAL_STALE','APPROVAL_REFRESH_REQUIRED'],
    ['پارەی ئەم ئۆردەرە پێشتر گەڕێندراوەتەوە','ORDER_REFUNDED_LOCKED','ALREADY_REFUNDED','PARTIALLY_REFUNDED','RECEIPT_ALREADY_REFUNDED','RETRY_ORDER_REFUNDED'],
    ['دۆخ یان پسووڵەی ئەم ئۆردەرە ڕێگە بە گەڕاندنەوە نادات','ORDER_NOT_REFUNDABLE','ORDER_NOT_ELIGIBLE_FOR_ADMIN_REFUND','ORDER_NOT_ELIGIBLE_FOR_SHORTFALL','NOT_WAITING_REFUND','NOT_ELIGIBLE'],
    ['بڕی گەڕاندنەوە لە بڕی نێردراو زیاترە','REFUND_EXCEEDS_AMOUNT'],
    ['بڕی گەڕاندنەوە لەو بڕە زیاترە کە لەم ئۆردەرە ماوە','SHORTFALL_EXCEEDS_REMAINING'],
    ['پسووڵەکە لە ئۆردەرێکی تریشدا بەکارهاتووە','RECEIPT_HAS_MULTIPLE_ORDERS'],
    ['تۆماری کەمکردنەوەی باڵانسی ئەم ئۆردەرە نەدۆزرایەوە','BALANCE_DEBIT_PROOF_REQUIRED'],
    ['پسووڵەی پارەی وەرگیراو نییە','RECEIVED_FUNDS_PROOF_REQUIRED'],
    ['ژمارەی پشتڕاستکردنەوە یان هۆکاری گەڕاندنەوە تەواو نییە','RECEIVED_FUNDS_REFERENCE_AND_REFUND_REASON_REQUIRED','INVALID_EVIDENCE','SHORTFALL_EVIDENCE_ALREADY_USED'],
    ['ئۆردەرەکە پەسەندکراوە یان پارەکەی گەڕێندراوەتەوە، بۆیە بڕەکەی ناگۆڕدرێت','ORDER_CORRECTION_PROTECTED_STATE','BALANCE_ORDER_FINANCIALS_IMMUTABLE','BALANCE_ORDER_CORRECTION_SCOPE_VIOLATION','SETTLEMENT_ORDER_IMMUTABLE'],
    ['پێشتر بڕیار لەسەر ئۆردەرەکە درابوو','ORDER_ALREADY_DECIDED','ALREADY_DECIDED','ORDER_NOT_ELIGIBLE_FOR_SETTLEMENT'],
    ['«بڕی گەڕێندراو» لە پانێڵەوە کوژێنراوەتەوە','REFUND_AMOUNT_OFF'],
    ['بڕی ناردن لەگەڵ بڕی ئۆردەرەکە یەک ناگرێتەوە','PAYOUT_AMOUNT_MISMATCH'],
    ['خوێندنەوەی پسووڵەی ناردن هێشتا تەواو نەبووبوو','SMART_RECEIPT_OCR_PENDING'],
    ['پسووڵەی ناردن پێویستی بە پشکنین هەیە','SMART_RECEIPT_VERIFICATION_REQUIRED','SMART_RECEIPT_STALE','SMART_RECEIPT_MANUAL_REVIEW_REQUIRED'],
    ['ژمارەی مامەڵەی پسووڵەکە لەگەڵ تێبینییەکە یەک ناگرێتەوە','SMART_RECEIPT_ID_MISMATCH'],
    ['پسووڵەی ناردن دروست نییە','INVALID_PAYOUT_RECEIPT','INVALID_RECEIPT'],
    ['کردارەکە پشتڕاست نەکرابووەوە','CONFIRMATION_REQUIRED','PROOF_REQUIRED','BANK_CONFIRMED_UNPAID_REQUIRED'],
    ['زانیارییەکانی داواکارییەکە تەواو یان دروست نین','BAD_INPUT','INVALID_REFUND_REQUEST','INVALID_SHORTFALL_REQUEST','INVALID_SETTLEMENT_REQUEST','INVALID_ORDER_CORRECTION','INVALID_REQUEST_KEY','INVALID_REFUND_SNAPSHOT','INVALID_BALANCE_REQUEST','INVALID_PAYOUT_REQUEST','INVALID_ROUTE','INVALID_FIELD','FIELD_INVALID','BALANCE_IS_SEND_ONLY'],
    ['گۆڕینەوە لەم ڕێگایە داخراوە','ROUTE_CLOSED','EXCHANGE_RATE_NOT_AVAILABLE'],
    ['واڵێتەکە داخراوە یان بەردەست نییە','WALLET_UNAVAILABLE','DESTINATION_CLOSED'],
    ['ژمارەی وەرگر دروست نییە','INVALID_RECIPIENT','INVALID_DESTINATION_NUMBER'],
    ['واڵێت، ڕێگا یان ژمارەی وەرگر لەو کاتەدا ڕێگەپێدراو نەبوو','INVALID_BALANCE_ORDER'],
    ['داواکاری ناردنەکە نەدۆزرایەوە، یان پێشتر تەواو بووە','PAYOUT_NOT_FOUND','PAYOUT_ALREADY_FINAL','PAYOUT_ALREADY_FINAL_OR_MISSING','PAYOUT_NOT_PROCESSING'],
    ['بەڵگەی ناردن یان پشتڕاستکردنەوەی وەرگر تەواو نییە','PAID_PROOF_AND_DESTINATION_VERIFICATION_REQUIRED','DESTINATION_VERIFICATION_MISMATCH'],
    ['ناردنی باڵانس کوژێنراوەتەوە','PAYOUTS_NOT_ENABLED'],
    ['ناوی هەژمارەکە تەواو نییە','PROFILE_IDENTITY_REQUIRED'],
    ['ئەم بەشە لە پانێڵەوە ڕاگیرابوو','SECTION_PAUSED'],
    ['هەژمارەکە باندکراوە','ACCOUNT_BANNED'],
    ['داواکاری زۆر لە ماوەیەکی کورتدا نێردرا و سیستەمی ئاسایش ڕایگرت','TOO_MANY_ORDERS','TOO_MANY_PAYOUTS'],
    ['ناسنامەی هەژمارەکە پشتڕاست نەکراوەتەوە','KYC_REQUIRED_FOR_EXCHANGE'],
    ['داواکارییەکە لەژێر پێداچوونەوەدا بوو','ORDER_UNDER_REVIEW'],
    ['دۆخی داواکارییەکە ڕێگە بە هەڵوەشاندنەوە نادات','ORDER_NOT_CANCELLABLE'],
    ['تەنها داواکاری ڕەتکراو دووبارە دەنێردرێتەوە','RETRY_ORDER_NOT_REJECTED'],
    ['چوونەژوورەوەکە بەسەرچووبوو','AUTH_REQUIRED','AUTH_SESSION_MISSING','ADMIN_ID_MISMATCH','ORDER_HTTP_401'],
    ['IP ـی کڕیارەکە بلۆک کراوە','ORDER_HTTP_403'],
    ['هێڵی ئینتەرنێت پچڕابوو و داواکارییەکە نەنێردرا','SESSION_NETWORK_ERROR'],
    ['وەڵامی سێرڤەر نەگەیشت','NO_ANSWER','REFUND_RESULT_MISSING','SHORTFALL_RESULT_MISSING','MANUAL_RESULT_MISSING','SETTLEMENT_RESULT_UNKNOWN'],
    ['هەڵەیەکی چاوەڕواننەکراو لە داتابەیس','DATABASE_ERROR','DB_ERROR'],
    ['هەڵەیەکی چاوەڕواننەکراو لە سێرڤەر','SERVER_ERROR']
  ].reduce(function(map,row){row.slice(1).forEach(function(code){map[code]=row[0];});return map;},{});
  var PANEL_ACTIONS=['balance_manual_adjust','order_refund','balance_credit_refund','order_cancel_refund','balance_credit_shortfall','approve_order',
    'order_update','balance_cancel_payout','balance_abort_processing','balance_mark_payout_paid'];

  var rows=[],filter={status:'unresolved',direction:'all',source:'all'},loads=0;
  function $(id){return document.getElementById(id);}
  function E(s){return esc(s);}
  function money(n){return Number(n||0).toLocaleString('en-US')+' د.ع';}
  function reason(row){
    if(REASONS[row.reason_code])return REASONS[row.reason_code];
    var http=/^ORDER_HTTP_(\d+)$/.exec(row.reason_code);
    if(http)return 'سێرڤەر داواکارییەکەی قبوڵ نەکرد (HTTP '+http[1]+')';
    return /[؀-ۿ]/.test(row.message||'')?row.message:'هۆکارێکی تۆمارنەکراو';
  }
  function action(row){return ACTIONS[row.action]||row.action;}
  function name(p){return p?(p.full_name||p.username||p.phone||p.email||'—'):'—';}
  function contact(p){
    if(!p)return '';
    var mail=p.email&&!/@phone\.proxobalance\.app$/i.test(p.email)?p.email:'';
    return p.phone||(p.username?'@'+p.username:'')||mail;
  }
  function when(row){return (row.occurrences===1&&row.context&&row.context.occurred_at)||row.last_seen;}

  // ── the list ──
  async function load(){
    var box=$('bfList'),n=++loads;if(!box)return;
    box.innerHTML='<div class="loading"><i class="fas fa-circle-notch fa-spin"></i></div>';
    try{
      var answer=await Promise.all([adminApiRequest('balance_failure_list',{status:filter.status}),loadErrorLogSummary(false)]);
      if(n!==loads)return;
      rows=Array.isArray(answer[0])?answer[0]:[];
      render();
    }catch(err){
      if(n===loads)box.innerHTML='<div class="empty"><i class="fas fa-triangle-exclamation"></i><p>'+E(err&&err.message||'لۆگەکە بار نەبوو')+'</p></div>';
    }
  }
  function matches(row,q){
    if(filter.direction!=='all'&&row.direction!==filter.direction)return false;
    if(filter.source!=='all'&&row.source!==filter.source)return false;
    if(!q)return true;
    return [action(row),reason(row),row.reason_code,row.message,row.detail,row.order_code,row.amount_iqd,row.request_key,row.ip_address,
      name(row.user),contact(row.user),row.user&&row.user.username,name(row.actor),OUTCOMES[row.outcome]]
      .some(function(v){return String(v==null?'':v).toLowerCase().indexOf(q)>=0;});
  }
  function render(){
    var box=$('bfList');if(!box)return;
    var q=String(($('bfSearch')||{}).value||'').trim().toLowerCase().replace(/(\d),(?=\d)/g,'$1');
    var shown=rows.filter(function(row){return matches(row,q);});
    box.innerHTML=shown.length?shown.map(card).join(''):
      '<div class="empty"><i class="fas fa-circle-check"></i><p>'+(rows.length?'هیچ تۆمارێک بەم فلتەرە نەدۆزرایەوە':'هیچ هەڵەیەکی باڵانس نییە')+'</p></div>';
  }
  function fact(label,value){return '<div><dt>'+label+'</dt><dd>'+value+'</dd></div>';}
  function ltr(v){return '<bdi dir="ltr">'+E(v)+'</bdi>';}
  function card(row){
    var id=E(row.id),ctx=row.context||{},debit=row.direction==='debit',short=Number(row.amount_iqd)-Number(row.available_iqd);
    var amount=row.amount_iqd?money(row.amount_iqd):ctx.entered_amount?E(ctx.entered_amount):'بڕ نادیارە';
    var facts=fact('هەژمار',E(name(row.user))+(contact(row.user)&&contact(row.user)!==name(row.user)?' '+ltr(contact(row.user)):''))+
      fact('سەرچاوە',row.source==='panel'?'پانێڵ · '+E(name(row.actor)):'ئەپی کڕیار')+
      (row.order_code?fact('ئۆردەر',row.order_id?'<button type="button" class="bf-link" onclick="ProxoBalanceLog.openOrder(\''+id+'\')">'+ltr(row.order_code)+'</button>':ltr(row.order_code)):'')+
      (row.available_iqd!=null?fact('باڵانسی ئەو کاتە',money(row.available_iqd)):'')+
      (debit&&row.reason_code==='INSUFFICIENT_BALANCE'&&short>0?fact('کورتهێنان',money(short)):'')+
      (Number(row.held_iqd)>0?fact('باڵانسی گیراو',money(row.held_iqd)):'')+
      (row.occurrences>1?fact('دووبارەبوونەوە',Number(row.occurrences).toLocaleString('en-US')+' جار'):'');
    return '<article class="bf-card is-'+E(row.direction)+(row.resolved_at?' is-resolved':'')+'">'+
      '<header><span class="bf-dir">'+(debit?'کەمکردنەوە':'زیادکردن')+'</span><b class="bf-amount">'+amount+'</b>'+
        '<span class="bf-state is-'+(row.resolved_at?'resolved':E(row.outcome))+'">'+(row.resolved_at?'چارەسەرکرا':OUTCOMES[row.outcome]||E(row.outcome))+'</span></header>'+
      '<div class="bf-title"><h4>'+E(action(row))+'</h4><time>'+E(fmtDateTime(when(row)))+'</time></div>'+
      '<div class="bf-reason"><p>'+E(reason(row))+'</p><code dir="ltr">'+E(row.reason_code)+'</code>'+
        (row.outcome==='unknown'?'<small>لەوانەیە کردارەکە ئەنجام درابێت؛ پێش دووبارەکردنەوە باڵانس و ئۆردەرەکە بپشکنە.</small>':'')+'</div>'+
      '<dl class="bf-facts">'+facts+'</dl>'+
      '<details class="bf-tech"><summary>وردەکاری تەکنیکی</summary><dl>'+tech(row).map(function(t){return fact(t[0],t[2]?ltr(t[1]):E(t[1]));}).join('')+'</dl>'+
        '<button type="button" class="act-btn" onclick="ProxoBalanceLog.copy(\''+id+'\')"><i class="fas fa-copy"></i> کۆپیکردن</button></details>'+
      (row.resolved_at?'':'<footer><button type="button" class="act-btn gr" onclick="ProxoBalanceLog.resolve(\''+id+'\',this)"><i class="fas fa-check"></i> چارەسەرکرا</button></footer>')+
    '</article>';
  }
  // [label, value, left to right]
  function tech(row){
    var ctx=row.context||{},list=[
      ['دەقی هەڵەکە',row.detail!==row.reason_code?row.detail:'',1],['پەیامی پیشاندراو',row.message!==row.reason_code?row.message:''],
      ['کۆدی داتابەیس',row.db_code,1],['وەڵامی سێرڤەر',row.http_status?'HTTP '+row.http_status:'',1],
      ['هۆکاری نووسراوی ئادمین',ctx.note],['واڵێتی وەرگر',ctx.to_method?walletName(ctx.to_method):''],['ژمارەی وەرگر',ctx.recipient,1],
      ['یەکەم جار',fmtDateTime(row.first_seen)],['دوایین جار',row.occurrences>1?fmtDateTime(row.last_seen):''],
      ['ڕاپۆرتکراوە',ctx.blocked?'فۆڕمەکە پێش ناردن ڕایگرت':ctx.device_report?'لە ئامێرەکەوە':''],
      ['ئامێر',[row.device,row.os,row.browser].filter(Boolean).join(' · '),1],['IP',row.ip_address,1],
      ['کلیلی داواکاری',row.request_key,1],['ژمارەی تۆمار',row.id,1],
      ['چارەسەرکرا لەلایەن',row.resolved_at?name(row.resolver)+' — '+fmtDateTime(row.resolved_at):'']];
    return list.filter(function(t){return t[1]!=null&&t[1]!=='';});
  }
  function find(id){return rows.find(function(row){return row.id===id;});}
  async function copy(id){
    var row=find(id);if(!row)return;
    var text=[['کردار',action(row)],['ئاڕاستە',row.direction==='debit'?'کەمکردنەوە':'زیادکردن'],['بڕ',row.amount_iqd?row.amount_iqd+' IQD':'—'],
      ['ئەنجام',OUTCOMES[row.outcome]],['هۆکار',reason(row)+' ('+row.reason_code+')'],['هەژمار',[name(row.user),contact(row.user)].filter(Boolean).join(' · ')],
      ['سەرچاوە',row.source==='panel'?'پانێڵ · '+name(row.actor):'ئەپی کڕیار'],['ئۆردەر',row.order_code],
      ['باڵانسی ئەو کاتە',row.available_iqd!=null?row.available_iqd+' IQD':'']].concat(tech(row))
      .filter(function(t){return t[1];}).map(function(t){return t[0]+': '+t[1];}).join('\n');
    try{await navigator.clipboard.writeText(text);showToast('وردەکارییەکان کۆپی کران','gr');}
    catch(_){showToast('کۆپی نەکرا','rd');}
  }
  function openOrder(id){
    var row=find(id);if(!row||!row.order_id)return;
    var order=row.order_id;
    goPage('orders');
    Promise.resolve(loadOrders()).then(function(){
      if(allOrders.some(function(o){return o.id===order;}))showOrderDetail(order);else showToast('ئەم ئۆردەرە لە لیستی دوایین ئۆردەرەکاندا نییە','rd');
    });
  }
  async function resolve(id,button){
    if(button)button.disabled=true;
    try{await adminApiRequest('balance_failure_resolve',{id:id});showToast('تۆمارەکە وەک چارەسەرکراو دیاری کرا','gr');load();}
    catch(err){if(button)button.disabled=false;showToast(err&&err.message||'هەڵە','rd');}
  }
  function resolveAll(){
    var open=rows.filter(function(row){return !row.resolved_at;});
    if(!open.length)return showToast('هیچ تۆمارێکی چارەسەرنەکراو نییە','gr');
    // the newest entry on screen: one that arrives after it stays open
    var before=open.map(function(row){return row.last_seen;}).sort(function(a,b){return Date.parse(a)-Date.parse(b)||(a<b?-1:1);}).pop();
    confirm2('هەموو تۆمارەکان چارەسەر کراون؟','هەموو هەڵە چارەسەرنەکراوەکانی باڵانس دەخرێنە دۆخی چارەسەرکراو. هیچ باڵانسێک ناگۆڕدرێت.','fas fa-check-double','#16a34a',async function(){
      try{var done=await adminApiRequest('balance_failure_resolve_all',{before:before});showToast(formatNum(done&&done.resolved||0)+' تۆمار چارەسەرکرا','gr');load();}
      catch(err){showToast(err&&err.message||'هەڵە','rd');}
    });
  }
  function set(key,value,el){
    filter[key]=value;
    Array.prototype.forEach.call(el.parentElement.children,function(c){c.classList.toggle('on',c===el);});
    if(key==='status')load();else render();
  }
  // the counts on the two tabs and the three figures above the list
  function summary(site,balance){
    var b=balance||{},put=function(id,v){var el=$(id);if(el)el.textContent=v;};
    put('errTabSite',site?formatNum(site):'');put('errTabBalance',b.unresolved?formatNum(b.unresolved):'');
    put('bfUnresolved',formatNum(b.unresolved||0));put('bfLast24h',formatNum(b.last_24h||0));put('bfErrors',formatNum(b.errors||0));
  }
  function tab(el){
    var balance=el.dataset.errt==='balance';
    Array.prototype.forEach.call(el.parentElement.children,function(t){t.classList.toggle('on',t===el);t.setAttribute('aria-selected',String(t===el));});
    $('errSitePane').hidden=balance;$('errBalancePane').hidden=!balance;
    if(balance)load();
  }

  // ── failures the panel's server never saw ──
  var QUEUE='zex_admin_balance_failures_v1',sending=false;
  function queued(){try{var q=JSON.parse(localStorage.getItem(QUEUE)||'[]');return Array.isArray(q)?q:[];}catch(_){return [];}}
  function save(q){try{localStorage.setItem(QUEUE,JSON.stringify(q.slice(-20)));}catch(_){}}
  var KEEP=['mode','amount_iqd','user_id','order_code','note','refund_iqd','order_id','reason','failure_reason','expected_total','confirmed_payout_iqd','approval_refund_note','payout_id','request_key'];
  function report(name,payload,problem){
    var p=payload||{},small={};
    KEEP.forEach(function(k){if(p[k]!=null)small[k]=p[k];});
    if(p.fields&&p.fields.amount!=null)small.fields={amount:p.fields.amount};
    save(queued().concat([Object.assign({action:name,payload:small,occurred_at:new Date().toISOString()},problem)]));
    setTimeout(flush,0);
  }
  function noAnswer(name,payload,error){
    if(PANEL_ACTIONS.indexOf(name)<0)return;
    report(name,payload,{network:true,message:String(error&&error.message||'').slice(0,300),status:error&&error.status||null});
  }
  // a form stopped it before anything was sent
  function blocked(name,payload,code,message){report(name,payload,{blocked:true,code:code,message:String(message||'').slice(0,300)});}
  // approving with a refund goes through its own function, so its refusal is read here
  async function approvalRefund(payload,error){
    var res=error&&error.context,answer=null;
    try{if(res&&typeof res.clone==='function')answer=await res.clone().json();}catch(_){}
    report('approve_order_refund',payload,{network:!answer,code:answer&&answer.code||null,
      message:String(answer&&answer.error||error&&error.message||'').slice(0,300),status:answer&&res.status||null});
  }
  async function flush(){
    if(sending||!queued().length)return;
    sending=true;
    try{
      for(var q=queued();q.length;q=queued()){await adminApiRequest('balance_failure_report',q[0]);save(queued().slice(1));}
    }catch(err){
      // refused by the server: it would be refused again. Anything else waits for the connection.
      if(err&&err.status>=400&&err.status<500&&err.status!==401&&err.status!==429)save(queued().slice(1));
    }finally{sending=false;}
  }
  window.addEventListener('online',function(){flush();});
  setInterval(function(){if(document.visibilityState==='visible')flush();},30000);

  window.ProxoBalanceLog={load:load,render:render,set:set,tab:tab,summary:summary,resolve:resolve,resolveAll:resolveAll,copy:copy,openOrder:openOrder,
    noAnswer:noAnswer,blocked:blocked,approvalRefund:approvalRefund,flush:flush,_reason:reason,_actions:ACTIONS,_panelActions:PANEL_ACTIONS};
})();
