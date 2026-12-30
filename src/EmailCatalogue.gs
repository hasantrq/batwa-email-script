// The list of banks comes from the Batwa app and is kept in your own Drive folder.
// This file reads that list and checks which banks you chose.
function emailCatalogue_() {
  var json=typeof INITIAL_EMAIL_CATALOGUE_JSON_==='string'?INITIAL_EMAIL_CATALOGUE_JSON_:'';
  var rootId=props_().getProperty(key_('ROOT_ID'));
  if(rootId) {
    var owner=props_().getProperty(key_('OWNER'));
    var root=DriveApp.getFolderById(rootId);
    requirePrivateDriveItem_(root,owner);
    var file=uniqueItem_(root.getFilesByName('institution_catalog.json'),'institution catalogue');
    if(file) {requirePrivateDriveItem_(file,owner);if(file.getSize()>1024*1024)fail_('CATALOGUE_INVALID','Institution catalogue is too large.');
      json=file.getBlob().getDataAsString('UTF-8');}
  }
  if(!json)return {schema_version:1,revision:'empty',valid_until:'1970-01-01T00:00:00Z',institutions:[],current:false};
  return parseEmailCatalogue_(json);
}
function parseEmailCatalogue_(json) {
  var data;try {data=JSON.parse(json);}catch(_){fail_('CATALOGUE_INVALID','Refresh institution support from Batwa.');}
  if(!data||data.schema_version!==1||!Array.isArray(data.institutions)||data.institutions.length>5000||
     typeof data.revision!=='string'||data.revision.length>128||!Number.isFinite(Date.parse(data.valid_until)))
    fail_('CATALOGUE_INVALID','Refresh institution support from Batwa.');
  var ids=new Set();
  data.institutions.forEach(function(i){
    if(!i||!/^[A-Za-z0-9_-]{1,128}$/.test(i.id)||typeof i.name!=='string'||!i.name||i.name.length>160||
       !/^[A-Z]{2}$/.test(i.country)||!['bank','digital_wallet','amc','mutual_fund','stock_broker','fintech','crypto_exchange'].includes(i.type)||ids.has(i.id))
      fail_('CATALOGUE_INVALID','Invalid institution metadata. Refresh in Batwa.');
    ids.add(i.id);
    var e=i.email;
    var valid=i.id===i.id.toLowerCase()&&i.is_active===true&&e&&e.status==='approved'&&Number.isInteger(e.revision)&&e.revision>0&&e.revision<=2147483647&&
      Array.isArray(e.sender_rules)&&e.sender_rules.length>0&&e.sender_rules.length<=100&&e.capabilities&&
      typeof e.capabilities.transaction_alerts==='boolean'&&typeof e.capabilities.statement_pdfs==='boolean'&&
      (e.capabilities.transaction_alerts||e.capabilities.statement_pdfs)&&e.sender_rules.every(validEmailRule_);
    if(!valid)i.email={status:'unavailable',revision:0,sender_rules:[],capabilities:{transaction_alerts:false,statement_pdfs:false}};
  });
  data.current=Date.parse(data.valid_until)>Date.now();return data;
}
// A whole public mail service, such as gmail.com, is never accepted as a bank.
function validEmailRule_(r) {
  if(!r||Object.keys(r).some(function(k){return !['kind','value','include_subdomains'].includes(k);})||
     typeof r.value!=='string'||r.value!==r.value.trim().toLowerCase()||
     (r.include_subdomains!==undefined&&typeof r.include_subdomains!=='boolean'))return false;
  var domain=/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
  if(r.kind==='exact_address')return senderAddress_(r.value)===r.value&&r.include_subdomains!==true;
  if(r.kind!=='exact_domain'||!domain.test(r.value))return false;
  return !['gmail.com','googlemail.com','outlook.com','hotmail.com','live.com','yahoo.com','icloud.com',
    'aol.com','proton.me','protonmail.com','sendgrid.net','amazonses.com','mailgun.org','onmicrosoft.com']
    .some(function(d){return r.value===d||r.value.endsWith('.'+d);});
}
function emailRuleMatches_(sender,r) {
  if(r.kind==='exact_address')return sender===r.value;
  var domain=sender.slice(sender.lastIndexOf('@')+1);
  return domain===r.value||(r.include_subdomains===true&&domain.endsWith('.'+r.value));
}
function selectedSettings_(input,strict) {
  var catalogue=emailCatalogue_(), ids=Array.isArray(input.selected_institution_ids)?input.selected_institution_ids:[];
  if(ids.length>100||ids.some(function(id){return typeof id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(id);}))
    fail_('SELECTION_INVALID','Choose at most 100 listed institutions.');
  ids=Array.from(new Set(ids)).sort();
  var approved=catalogue.institutions.filter(function(i){return catalogue.current&&i.email.status==='approved';});
  var available=new Set(approved.map(function(i){return i.id;}));
  var invalid=ids.filter(function(id){return !available.has(id);});
  if(strict&&invalid.length)fail_('SELECTION_UNAVAILABLE','One selected institution is unavailable. Refresh the list or request support.');
  ids=ids.filter(function(id){return available.has(id);});
  var alerts=input.collect_transaction_alerts!==false,pdfs=input.collect_statement_pdfs!==false;
  if((input.collect_transaction_alerts!==undefined&&typeof input.collect_transaction_alerts!=='boolean')||
    (input.collect_statement_pdfs!==undefined&&typeof input.collect_statement_pdfs!=='boolean'))
    fail_('SELECTION_INVALID','Choose the email types to collect.');
  var selected=approved.filter(function(i){return ids.includes(i.id)&&
    ((alerts&&i.email.capabilities.transaction_alerts)||(pdfs&&i.email.capabilities.statement_pdfs));});
  if(strict&&ids.length&&(!alerts&&!pdfs))fail_('SELECTION_INVALID','Choose alerts or statement PDFs.');
  if(strict&&selected.length!==ids.length)
    fail_('SELECTION_UNAVAILABLE','A selected institution does not support the chosen email types. Change the selection or request support.');
  var senders=[],domains=[];
  selected.forEach(function(i){i.email.sender_rules.forEach(function(r){(r.kind==='exact_address'?senders:domains).push(r.value);});});
  if(new Set(senders.concat(domains)).size>200)
    fail_('SELECTION_TOO_LARGE','Select fewer institutions for this bridge. The combined sender list is too large.');
  var selection={schema_version:1,catalogue_revision:catalogue.revision,
    selected_institution_ids:ids,collect_transaction_alerts:alerts,collect_statement_pdfs:pdfs};
  selection.revision=sha256_(JSON.stringify(selection));
  return Object.assign({},selection,{domains:Array.from(new Set(domains)).sort(),senders:Array.from(new Set(senders)).sort(),
    approved_institutions:approved,selected_institutions:selected,
    catalogue_current:catalogue.current,unavailable_selection_count:invalid.length});
}
function emailSelectionWire_(settings) {
  return {schema_version:1,catalogue_revision:settings.catalogue_revision,revision:settings.revision,
    selected_institution_ids:settings.selected_institution_ids,
    collect_transaction_alerts:settings.collect_transaction_alerts,
    collect_statement_pdfs:settings.collect_statement_pdfs};
}
function requireSelectedInstitutions_(settings) {
  if(!settings.catalogue_current)fail_('CATALOGUE_REFRESH_REQUIRED','Open Batwa and sync to refresh reviewed institutions.');
  if(!settings.selected_institutions||!settings.selected_institutions.length)
    fail_('NO_INSTITUTIONS','Select at least one approved institution and save before collecting emails.');
}
function selectedInstitution_(from,settings) {
  var address=senderAddress_(from);if(!address||!settings.catalogue_current)return null;
  var matches=(settings.approved_institutions||[]).filter(function(i){return i.email.sender_rules.some(function(r){return emailRuleMatches_(address,r);});});
  return matches.length===1&&(settings.selected_institution_ids||[]).includes(matches[0].id)?matches[0]:null;
}
function collectSelectedPdf_(ctx,sender) {
  var s=sourceSelectors_(ctx),i=selectedInstitution_(sender,s);
  return !!(i&&s.collect_statement_pdfs&&i.email.capabilities.statement_pdfs);
}

function supportStatus_(resources,feedId) {
  var file=uniqueItem_(resources.root.getFilesByName('institution_support_status.json'),'support status');
  if(!file)return [];
  requirePrivateDriveItem_(file,resources.owner);
  if(file.getSize()>128*1024)fail_('REQUEST_INVALID','Support status is too large.');
  var data;try{data=JSON.parse(file.getBlob().getDataAsString('UTF-8'));}catch(_){return [];}
  if(!data||data.schema_version!==1||data.feed_id!==feedId||!Array.isArray(data.receipts)||data.receipts.length>100)return [];
  return data.receipts.filter(function(r){return r&&typeof r.requestId==='string'&&
    /^[A-Za-z0-9_-]{1,64}$/.test(r.requestId)&&typeof r.fingerprint==='string'&&
    /^[a-f0-9]{64}$/.test(r.fingerprint)&&typeof r.status==='string'&&r.status.length<=80&&typeof r.submitted==='boolean';});
}
