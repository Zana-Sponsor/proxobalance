/* Admin: the Telegram link behind the customer app's support button, at the top of «کەیسەکانی کڕیار».
   Data: /api/admin (support_link_get, support_link_set), super admin only. A saved link reaches every open app at once. */
(function(){
  'use strict';
  var saved=null,busy=false;
  function $(id){return document.getElementById(id);}
  function sync(){
    var value=$('slUrl').value.trim();
    $('slUrl').disabled=!saved||busy;
    $('slSave').disabled=!saved||busy||!value||value===saved.url;
    $('slSave').textContent=busy?'پاشەکەوت دەکرێت...':'پاشەکەوتکردن';
  }
  function fail(text){
    $('slErr').textContent=text||'';
    if(text)$('slUrl').setAttribute('aria-invalid','true');else $('slUrl').removeAttribute('aria-invalid');
  }
  function show(link){
    saved=link;
    $('slUrl').value=link.url;
    $('slOpen').href=link.url;$('slOpen').hidden=false;
    $('slInfo').textContent=link.updated_by_name?'دوایین گۆڕین: '+link.updated_by_name+' · '+fmtDateTime(link.updated_at):'';
    fail('');
  }
  async function load(){
    var card=$('slCard');
    if(!card)return;
    card.hidden=!(typeof isSuperAdmin==='function'&&isSuperAdmin());
    // a link being typed is not replaced
    if(card.hidden||busy||(saved&&$('slUrl').value.trim()!==saved.url))return;
    try{show(await adminApiRequest('support_link_get',{}));}
    catch(err){fail(err&&err.message||'لینکی پشتگیری بار نەبوو');}
    sync();
  }
  async function save(ev){
    ev.preventDefault();
    if($('slSave').disabled)return;
    busy=true;fail('');sync();
    try{show(await adminApiRequest('support_link_set',{url:$('slUrl').value.trim()}));showToast('لینکی تیلیگرام پاشەکەوت کرا','gr');}
    catch(err){fail(err&&err.message||'لینکەکە پاشەکەوت نەکرا');}
    busy=false;sync();
    if($('slErr').textContent)$('slUrl').focus();
  }
  window.ProxoSupportLink={load:load,save:save,typed:function(){fail('');sync();}};
  // it opens with its page
  if(typeof pageConfig==='object'&&pageConfig&&pageConfig.cases){
    var cases=pageConfig.cases.load;
    pageConfig.cases.load=function(){load();return cases();};
  }
})();
