// ============================================================
//  START HERE. You don't need to read or change this code.
//  1. Tap the blue "Deploy" button at the top right.
//  2. Tap "New deployment", then "Deploy".
//  3. Allow it. Google warns you because this copy is your own:
//     tap "Advanced", then "Go to Copy of Batwa Email Sync".
//  4. Copy the "Web app URL" and go back to Batwa.
//  Pictures of every tap: batwa.app/email
//
//  یہاں سے شروع کریں۔ اس کوڈ کو پڑھنے یا بدلنے کی ضرورت نہیں۔
//  اوپر دائیں طرف نیلا "Deploy" ٹیپ کریں۔ تصویریں: batwa.app/email
// ============================================================

// Batwa email script
// This copy is yours. It runs in your Google account, as you.
//   Reads:  Gmail, only emails from the banks you choose in Batwa.
//   Saves:  a private "Batwa Bridge" folder in your own Google Drive.
//   Never:  sends, changes or deletes an email, or contacts any other website.
// Only the Batwa app you linked can ask it for those emails.
var BRIDGE_ = Object.freeze({
  version: '3.5.7', schema: 2, recordVersion: 3,
  rootName: 'Batwa Bridge', feedName: 'emails.json', attachmentName: 'Attachments',
  backupName: 'emails.prev.json', feedBackupMaxAgeMs: 60 * 60 * 1000,
  lockWaitMs: 30000, postLockWaitMs: 8000, runBudgetMs: 210000, checkpointEvery: 10,
  releaseBudgetMs: 60000, releaseQueueMax: 150,
  maxChunkBytes: 4 * 1024 * 1024, maxCatalogueBytes: 1024 * 1024, maxSupportBytes: 128 * 1024,
  gmailPageSize: 50,
  scanWindowDays: 7, maxBackfillDays: 732,
  retryBaseMs: 5 * 60 * 1000, retryMaxMs: 24 * 60 * 60 * 1000,
  maxFeedBytes: 8 * 1024 * 1024, maxPdfBytes: 20 * 1024 * 1024,
  prefix: 'BATWA_BRIDGE_V2_', timerHandler: 'scheduledSync_'
});
var DEFAULT_SETTINGS_ = Object.freeze({selected_institution_ids:[],
  collect_transaction_alerts:true,collect_statement_pdfs:true,
  overlapMinutes:15,intervalMinutes:15,gmailEnabled:true});

// ---- Small helpers: errors, saved settings, sender address checks ----
function bridgeError_(code, message) {
  var e = new Error(message); e.bridgeCode = code; return e;
}
function fail_(code, message) { throw bridgeError_(code, message); }
function props_() { return PropertiesService.getUserProperties(); }
function key_(name) { return BRIDGE_.prefix + name; }
function getPropertyJson_(name, fallback) {
  var text = props_().getProperty(key_(name));
  if (text === null) return fallback;
  try { return JSON.parse(text); }
  catch (e) { fail_('STATE_INVALID', 'Saved settings are invalid. Do not delete your email file; consult the recovery guide.'); }
}
function setPropertyJson_(name, value) { props_().setProperty(key_(name), JSON.stringify(value)); }
function isoNow_() { return new Date().toISOString(); }
function utf8Bytes_(text) { return Utilities.newBlob(String(text)).getBytes(); }
function sha256_(value) {
  var bytes = typeof value === 'string' ? utf8Bytes_(value) : value;
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes)
    .map(function(b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join('');
}
function eventKey_(source, accountId, messageId) {
  return source + ':' + accountId + ':' + messageId;
}
function normalizeBody_(body) {
  return String(body == null ? '' : body).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}
function senderAddress_(from) {
  var text = String(from || '').trim();
  if(text.length>2048||/[\x00-\x1f\x7f]/.test(String(from||'')))return '';
  var bracket = text.match(/^[^<>]*<([^<>]+)>$/);
  var value = (bracket ? bracket[1] : text).trim().toLowerCase();
  var parts=value.split('@');
  return value.length<=254&&parts.length===2&&parts[0].length>0&&parts[0].length<=64&&
    /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(parts[0])&&!/^\.|\.$|\.\./.test(parts[0])&&
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(parts[1])?value:'';
}
function validateSettings_(input,strict) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail_('SETTINGS_INVALID', 'Settings must be an object.');
  if(strict!==false&&Object.keys(input).some(function(k){return !['selected_institution_ids',
    'collect_transaction_alerts','collect_statement_pdfs','overlapMinutes','intervalMinutes','gmailEnabled'].includes(k);}))
    fail_('SETTINGS_INVALID','Select listed institutions; custom domain and sender rules are not supported.');
  var merged = Object.assign({}, DEFAULT_SETTINGS_, input);
  var derived=selectedSettings_(merged,strict!==false);
  var overlap = Number(merged.overlapMinutes);
  if (!Number.isInteger(overlap) || overlap < 1 || overlap > 1440) overlap = 15;

  var interval = Number(merged.intervalMinutes);
  if ([5, 10, 15, 30, 60].indexOf(interval) < 0) interval = 15;

  var gmailEnabled = typeof merged.gmailEnabled === 'boolean' ? merged.gmailEnabled : true;

  return Object.assign(derived,{
    overlapMinutes: overlap,
    intervalMinutes: interval,
    gmailEnabled: gmailEnabled
  });
}
function settings_() { return validateSettings_(getPropertyJson_('SETTINGS', DEFAULT_SETTINGS_),false); }
// True only when the sender is one of the banks you chose in Batwa.
function matchesSender_(from, rules) {
  var institution=selectedInstitution_(from,rules);
  return !!(institution&&((rules.collect_transaction_alerts&&institution.email.capabilities.transaction_alerts)||
    (rules.collect_statement_pdfs&&institution.email.capabilities.statement_pdfs)));
}
function isPdfCandidate_(name, mime) {
  return /\.pdf$/i.test(String(name || '')) || String(mime || '').split(';')[0].trim().toLowerCase() === 'application/pdf';
}
function isInWindow_(date, cursor) {
  var ms = new Date(date).getTime();
  return Number.isFinite(ms) && ms >= cursor.startMs && ms < cursor.endMs;
}
function withScriptLock_(operation, waitMs) {
  var lock = LockService.getScriptLock();
  try {
    try { lock.waitLock(waitMs || BRIDGE_.lockWaitMs); }
    catch (e) { fail_('BUSY', 'Another operation is running. Wait a moment and try again.'); }
    return operation();
  } finally { if (lock.hasLock()) lock.releaseLock(); }
}
function assertTimerOwner_() {
  var owner = props_().getProperty(key_('OWNER'));
  if (!owner || String(Session.getEffectiveUser().getEmail() || '').toLowerCase() !== owner)
    fail_('OWNER_ONLY', 'Initialize this script as its owner before enabling automation.');
  return owner;
}
function safeError_(error) {
  console.error('safeError caught:', error, error && error.stack);
  if (error && error.bridgeCode) {
    return {code: error.bridgeCode, message: error.message};
  }
  var detail = (error && error.message) ? error.message : 'A Google service call failed. Check permissions, available Drive space and Apps Script quotas, then try again.';
  return {code: driveFailureCode_(detail) || 'GOOGLE_SERVICE_ERROR', message: detail};
}
function driveFailureCode_(text) {
  if(/storage quota|storageQuotaExceeded/i.test(text)) return 'DRIVE_FULL';
  if(!/Limit Exceeded|too many times|rate limit|quota/i.test(text)) return null;
  try {var limit=DriveApp.getStorageLimit(); if(limit>0&&DriveApp.getStorageUsed()>=limit) return 'DRIVE_FULL';}
  catch(_) {}
  return /drive/i.test(text) ? 'DRIVE_LIMIT' : null;
}


// ---- Google Drive ----
// The script refuses to use a file or folder that is shared with anyone.
// Everything it writes must be owned by you and private to you.
function requirePrivateDriveItem_(item, owner) {
  if (item.isTrashed()) fail_('OUTPUT_MISSING', 'The configured Drive output is in Trash. Restore it before syncing.');
  var fileOwner=item.getOwner();
  if (!fileOwner || fileOwner.getEmail().toLowerCase() !== owner ||
      item.getSharingAccess() !== DriveApp.Access.PRIVATE || item.getEditors().length || item.getViewers().length)
    fail_('OUTPUT_SHARED', 'The output must be privately owned by you and not shared. Remove sharing before continuing.');
}
function uniqueItem_(iterator, description) {
  if (!iterator.hasNext()) return null;
  var result=iterator.next();
  if(iterator.hasNext()) fail_('AMBIGUOUS_OUTPUT','More than one '+description+' exists. Rename the unwanted duplicate in Drive; nothing was overwritten.');
  return result;
}
function liveItem_(iterator, description) {
  var live=[], trashed=null;
  while(iterator.hasNext()) {var item=iterator.next(); if(item.isTrashed()) trashed=trashed||item; else live.push(item);}
  if(live.length>1) fail_('AMBIGUOUS_OUTPUT','More than one '+description+' exists. Rename the unwanted duplicate in Drive; nothing was overwritten.');
  if(live.length) return live[0];
  if(trashed) trashed.setTrashed(false);
  return trashed;
}
// Finds the "Batwa Bridge" folder in your Drive, or creates it the first time.
function ensureResources_(owner) {
  var store=props_(), rootId=store.getProperty(key_('ROOT_ID')), root=null;
  if(rootId) {
    try { root=DriveApp.getFolderById(rootId); if(root.isTrashed()) root=null; }
    catch(e) { root=null; }
  }
  if(!root) {
    root=DriveApp.getRootFolder().createFolder(BRIDGE_.rootName);
    requirePrivateDriveItem_(root,owner); store.setProperty(key_('ROOT_ID'),root.getId());
  }
  requirePrivateDriveItem_(root,owner);

  var attachmentsId=store.getProperty(key_('ATTACHMENTS_ID')), attachments=null;
  if(attachmentsId) {
    try { attachments=DriveApp.getFolderById(attachmentsId); if(attachments.isTrashed()) attachments=null; }
    catch(e) { attachments=null; }
  }
  if(!attachments) {
    attachments=uniqueItem_(root.getFoldersByName(BRIDGE_.attachmentName),'Attachments folder') || root.createFolder(BRIDGE_.attachmentName);
    requirePrivateDriveItem_(attachments,owner); store.setProperty(key_('ATTACHMENTS_ID'),attachments.getId());
  }
  requirePrivateDriveItem_(attachments,owner);

  var feedId=store.getProperty(key_('FEED_ID')), file=null;
  if(feedId) {
    try { file=DriveApp.getFileById(feedId); if(file.isTrashed()) file=null; }
    catch(e) { file=null; }
  }
  if(!file) {
    file=uniqueItem_(root.getFilesByName(feedNames_().feed),feedNames_().feed+' file');
  }
  if(!file) {
    var initial=newFeed_();
    file=root.createFile(Utilities.newBlob(JSON.stringify(initial),'application/json',feedNames_().feed));
  }
  requirePrivateDriveItem_(file,owner); store.setProperty(key_('FEED_ID'),file.getId());
  return {root:root,attachments:attachments,file:file,owner:owner};
}
function feedNames_() {
  var s=props_().getProperty(key_('FEED_SUFFIX'))||'';
  return {feed:'emails'+s+'.json',backup:'emails'+s+'.prev.json',ack:'sync_ack'+s+'.json'};
}
function newFeed_() {
  return {schema_version:BRIDGE_.schema,ack_schema:2,exporter_version:BRIDGE_.version,
    feed_id:Utilities.getUuid(),updated_at:null,emails:[],sync_state:{version:3,gmail:null,outlook:null,last_completed:{},watermarks:{},backfill:null}};
}
function feedRepair_(what) { console.warn('Bridge feed repair: '+what); }
function parseFeed_(text, gmailAccountId) {
  var feed;
  try {feed=JSON.parse(text);} catch(e) {fail_('FEED_INVALID','emails.json is not valid JSON. It was not replaced. Restore or repair the file.');}
  if(!feed || typeof feed!=='object' || Array.isArray(feed) || !Array.isArray(feed.emails))
    fail_('FEED_INVALID','emails.json must contain an emails array. It was not replaced.');
  var version=feed.schema_version == null ? (feed.version == null ? 1 : feed.version) : feed.schema_version;
  if([1,2].indexOf(version)<0) fail_('FEED_VERSION','This exporter does not support this emails.json version.');
  var seen=new Set(), dropped={};
  function drop(reason) { dropped[reason]=(dropped[reason]||0)+1; return null; }
  feed.emails=feed.emails.map(function(row) {
    if(!row || typeof row!=='object' || typeof row.id!=='string' || !row.id ||
       typeof row.sender!=='string' || typeof row.timestamp!=='string' || !Number.isFinite(Date.parse(row.timestamp)))
      return drop('invalid record');
    var email=Object.assign({},row);
    if(typeof email.body!=='string') {
      if(typeof email.raw_body==='string') email.body=email.raw_body;
      else {email.body='';feedRepair_('a record had no text body; kept with an empty body');}
    }
    if(email.attachments===undefined) email.attachments=[];
    if(!Array.isArray(email.attachments)) {email.attachments=[];feedRepair_('a record had an invalid attachments field; kept without attachments');}
    email.source=email.source||'gmail';
    if(['gmail','outlook'].indexOf(email.source)<0) return drop('unsupported source');
    email.source_account_id=email.source_account_id||(email.source==='gmail'?gmailAccountId:null);
    if(!email.source_account_id) return drop('outlook record without account');
    email.event_id=eventKey_(email.source,email.source_account_id,email.id);
    email.record_version=email.record_version||1;
    email.record_revision=recordRevision_(email);
    if(seen.has(email.event_id)) return drop('duplicate event id');
    seen.add(email.event_id); return email;
  }).filter(function(email){return email!==null;});
  Object.keys(dropped).forEach(function(reason){feedRepair_('dropped '+dropped[reason]+' record(s): '+reason);});
  feed.schema_version=2; feed.ack_schema=2; feed.exporter_version=BRIDGE_.version;
  feed.feed_id=feed.feed_id||Utilities.getUuid();
  feed.sync_state=feed.sync_state||{gmail:null,outlook:null,last_completed:{}};
  if(typeof feed.sync_state!=='object'||Array.isArray(feed.sync_state)) {
    feed.sync_state={gmail:null,outlook:null,last_completed:{}};
    feedRepair_('the sync cursor was not an object; reset (watermarks rebuild from the durable copy)');
  }
  if(!feed.sync_state.last_completed||typeof feed.sync_state.last_completed!=='object'||Array.isArray(feed.sync_state.last_completed))
    feed.sync_state.last_completed={};
  normalizeSyncState_(feed);
  return feed;
}
function replaceCorruptFeed_(res,text,accountId,backup) {
  text=String(text);
  var reason=!text.trim()?'empty':'no emails array', position=null;
  if(reason!=='empty') {
    try {JSON.parse(text);}
    catch(e) {reason='not JSON';var m=/position (\d+)/.exec(String(e&&e.message));position=m?Number(m[1]):null;}
  }
  var bytes=res.file.getSize(), endsLikeJson=/\}\s*$/.test(text.slice(-64));
  var at=isoNow_(), name='emails.corrupt-'+at.replace(/[:.]/g,'-')+'.json';
  var durable=getPropertyJson_('DURABLE_SYNC_STATE',null);
  var head=/"feed_id"\s*:\s*"([A-Za-z0-9-]{1,64})"/.exec(text.slice(0,4096));
  var previous=(durable&&durable.install===secretFingerprint_()&&typeof durable.feed_id==='string'&&durable.feed_id)||
    (head&&head[1])||null;
  res.file.setName(name);
  var fresh=newFeed_();
  fresh.repair={previous_feed_id:previous,repaired_at:at,corrupt_file_name:name,corrupt_bytes:bytes,
    reason:reason,parse_error_position:position,ends_like_json:endsLikeJson,backup:backup||null};
  var serialized=JSON.stringify(fresh);
  res.file=res.root.createFile(Utilities.newBlob(serialized,'application/json',feedNames_().feed));
  requirePrivateDriveItem_(res.file,res.owner); props_().setProperty(key_('FEED_ID'),res.file.getId());
  feedRepair_('emails.json could not be read ('+reason+', '+bytes+' bytes'+
    (position==null?'':', parse error at '+position)+(endsLikeJson?'':', does not end like JSON')+
    '); kept as '+name+' and a new feed was started (no usable '+feedNames_().backup+': '+(backup||'not checked')+')');
  recordFeedWrite_('lastFresh',{at:at,reason:reason,bytes:bytes,backup:backup||null});
  return parseFeed_(serialized,accountId);
}
function recordFeedWrite_(field,value) {
  var state=getPropertyJson_('FEED_WRITE',{});
  state[field]=value; setPropertyJson_('FEED_WRITE',state);
}
function writeFeedFile_(file,text,bytes,stage) {
  var found=null,error=null;
  for(var attempt=0;attempt<2;attempt++) {
    found=null;error=null;
    try {file.setContent(text);found=DriveApp.getFileById(file.getId()).getSize();}
    catch(e) {error=e;}
    if(found===bytes) return;
    if(attempt===0) {
      recordFeedWrite_('lastRetried',{at:isoNow_(),stage:stage,expectedBytes:bytes,foundBytes:found,driveThrew:!!error});
      console.warn('Bridge feed write retried: '+stage+', expected '+bytes+' bytes, found '+
        (found==null?'nothing':found+' bytes')+(error?', Drive threw':''));
    }
  }
  recordFeedWrite_('lastFailure',{at:isoNow_(),stage:stage,expectedBytes:bytes,foundBytes:found,driveThrew:!!error});
  console.warn('Bridge feed write failed: '+stage+', expected '+bytes+' bytes, found '+
    (found==null?'nothing':found+' bytes')+(error?', Drive threw':'')+', twice');
  if(error) throw error;
  fail_('FEED_WRITE_FAILED','Drive did not keep the whole '+(stage==='backup'?feedNames_().backup:feedNames_().feed)+
    ' write. The last good copy is kept; the next call retries.');
}
function ensureFeedBackup_(ctx) {
  var text=ctx.loadedText; ctx.loadedText=null;
  if(text==null) return;
  var backup=getPropertyJson_('FEED_WRITE',{}).backup;
  if(backup&&backup.feed_id===ctx.feed.feed_id&&Date.now()-Date.parse(backup.at)<BRIDGE_.feedBackupMaxAgeMs) return;
  var root=ctx.resources.root, bytes=utf8Bytes_(text).length;
  var name=feedNames_().backup, file=uniqueItem_(root.getFilesByName(name),name+' file');
  if(!file) file=root.createFile(Utilities.newBlob('{}','application/json',name));
  requirePrivateDriveItem_(file,ctx.resources.owner);
  writeFeedFile_(file,text,bytes,'backup');
  recordFeedWrite_('backup',{at:isoNow_(),bytes:bytes,feed_id:ctx.feed.feed_id});
}
function restoreFeedFromBackup_(res,accountId) {
  var name=feedNames_().backup, file=uniqueItem_(res.root.getFilesByName(name),name+' file');
  if(!file) return {reason:'missing'};
  requirePrivateDriveItem_(file,res.owner);
  var bytes=file.getSize();
  if(bytes>BRIDGE_.maxFeedBytes) return {reason:'too large'};
  var text=file.getBlob().getDataAsString('UTF-8'), feed;
  try {feed=parseFeed_(text,accountId);}
  catch(e) {if(e&&e.bridgeCode) return {reason:'unreadable'}; throw e;}
  var durable=getPropertyJson_('DURABLE_SYNC_STATE',null);
  if(durable&&durable.install===secretFingerprint_()&&typeof durable.feed_id==='string'&&durable.feed_id!==feed.feed_id)
    return {reason:'another feed'};
  var liveBytes=res.file.getSize(), saved=getPropertyJson_('FEED_WRITE',{}).backup||null;
  writeFeedFile_(res.file,text,utf8Bytes_(text).length,'restore');
  recordFeedWrite_('lastRestore',{at:isoNow_(),liveBytes:liveBytes,backupBytes:bytes,backupAt:saved&&saved.at});
  console.warn('Bridge feed restore: emails.json could not be read ('+liveBytes+' bytes); restored from '+
    name+' ('+bytes+' bytes'+(saved?', saved '+saved.at:'')+')');
  return {feed:feed};
}
function loadContext_(owner, settings, timer) {
  var res=ensureResources_(owner);
  if(res.file.getSize()>BRIDGE_.maxFeedBytes) fail_('FEED_TOO_LARGE','emails.json reached this exporter\'s 8 MiB safety limit. Archive it using the documented procedure; it was not truncated.');
  var accountId=sha256_('gmail:'+owner), text=res.file.getBlob().getDataAsString('UTF-8'), feed;
  try {feed=parseFeed_(text,accountId);}
  catch(err) {
    if(!err||err.bridgeCode!=='FEED_INVALID') throw err;
    var restored=restoreFeedFromBackup_(res,accountId);
    if(restored.feed) feed=restored.feed;
    else if(timer) throw err;
    else feed=replaceCorruptFeed_(res,text,accountId,restored.reason);
    text=null;
  }
  if(!timer&&feed.writer&&feed.writer!==ScriptApp.getScriptId()) {
    var own=leaveSharedFeed_(res,feed,accountId);
    if(own!==feed) {feed=own;text=null;}
  }
  var positions=new Map(); feed.emails.forEach(function(e,i){positions.set(e.event_id,i);});
  var ctx={resources:res,feed:feed,positions:positions,settings:settings,gmailAccountId:accountId,loadedText:text,
    mode:'incremental',scanUpperMs:Date.now(),
    added:0,updated:0,examined:0,pdfsCreated:0,missingMessages:0,dirty:0};
  registerConnectedSources_(ctx);
  pruneAcknowledgedRecords_(ctx);
  return ctx;
}
function leaveSharedFeed_(res,feed,accountId) {
  var script=ScriptApp.getScriptId(), from=feed.feed_id;
  var own=JSON.parse(JSON.stringify(feed));
  own.feed_id=Utilities.getUuid(); own.writer=script; own.updated_at=isoNow_();
  delete own.sync_state.receipts;
  own.repair={previous_feed_id:from,repaired_at:own.updated_at,reason:'shared'};
  props_().setProperty(key_('FEED_SUFFIX'),'-'+script);
  var name=feedNames_().feed, text=JSON.stringify(own);
  var file=uniqueItem_(res.root.getFilesByName(name),name+' file');
  if(file) {requirePrivateDriveItem_(file,res.owner);writeFeedFile_(file,text,utf8Bytes_(text).length,'live');}
  else {file=res.root.createFile(Utilities.newBlob(text,'application/json',name));requirePrivateDriveItem_(file,res.owner);}
  var shared=res.file;
  res.file=file; props_().setProperty(key_('FEED_ID'),file.getId());
  try {
    feed.writer=script; var old=JSON.stringify(feed);
    writeFeedFile_(shared,old,utf8Bytes_(old).length,'claim');
  } catch(e) {console.warn('Bridge feed move: the old file was not claimed; a leftover project may keep its timer');}
  recordFeedWrite_('lastMove',{at:own.updated_at,records:own.emails.length});
  console.warn('Bridge feed move: another project of this account was writing '+BRIDGE_.feedName+
    '; this project moved to '+name+' with its '+own.emails.length+' records');
  return parseFeed_(text,accountId);
}
// Removes the copy of an email once the app says it has it.
function pruneAcknowledgedRecords_(ctx) {
  try {
    var ackFile=uniqueItem_(ctx.resources.root.getFilesByName(feedNames_().ack),'sync_ack file');
    if(!ackFile) return;
    var ackText=ackFile.getBlob().getDataAsString('UTF-8');
    var ack=JSON.parse(ackText);
    if(!ack || ack.schema_version!==2 || ack.feed_id!==ctx.feed.feed_id ||
       !Array.isArray(ack.receipts) || ack.receipts.length>10000) return;
    var delivered=new Map();
    ack.receipts.forEach(function(r) {
      if(r && typeof r.event_id==='string' && Number.isInteger(r.record_version) &&
         typeof r.record_revision==='string' && r.record_revision.length<=128)
        delivered.set(r.event_id+'\n'+r.record_version+'\n'+r.record_revision,true);
    });
    var ledger=ctx.feed.sync_state.receipts||{};
    var retained=[];
    var prunedCount=0;
    ctx.feed.emails.forEach(function(email) {
      var identity=email.event_id+'\n'+email.record_version+'\n'+email.record_revision;
      if(delivered.has(identity)) {
        prunedCount++;
        ledger[sha256_(email.event_id)]={event_id:email.event_id,
          record_version:email.record_version,record_revision:email.record_revision,
          t:Date.parse(email.timestamp)||Date.now()};
      } else {
        retained.push(email);
      }
    });

    var aged=ageOutLedger_(ctx,ledger);
    if(aged>0&&prunedCount===0) {ctx.feed.sync_state.receipts=ledger;ctx.dirty++;}
    if(prunedCount>0) {
      var ids=Object.keys(ledger);
      ids.slice(0,Math.max(0,ids.length-10000)).forEach(function(k){delete ledger[k];});
      ctx.feed.sync_state.receipts=ledger;
      ctx.feed.emails=retained;
      ctx.positions=new Map();
      ctx.feed.emails.forEach(function(e,i){ctx.positions.set(e.event_id,i);});
      ctx.dirty++;
      console.log('Removed '+prunedCount+' exactly acknowledged email records; attachments preserved.');
    }
  } catch(err) {
    console.warn('ACK pruning error ignored:', err);
  }
}
function ageOutLedger_(ctx,ledger) {
  var marks=ctx.feed.sync_state.watermarks||{},starts=[];
  var overlapMs=((ctx.settings&&ctx.settings.overlapMinutes)||DEFAULT_SETTINGS_.overlapMinutes)*60000;
  Object.keys(marks).forEach(function(k){var w=marks[k];if(w&&Number.isFinite(w.checkedThroughMs))starts.push(w.checkedThroughMs-overlapMs);});
  if(!starts.length) return 0;
  var cutoff=Math.min.apply(null,starts)-86400000,dropped=0;
  Object.keys(ledger).forEach(function(k){
    var r=ledger[k];
    if(!r||!Number.isFinite(r.t)||r.t<cutoff){delete ledger[k];dropped++;}
  });
  return dropped;
}
// Saves progress and the copied emails to the file in your Drive folder.
function commitContext_(ctx) {
  if(!ctx.timer) ctx.feed.writer=ScriptApp.getScriptId();
  ctx.feed.selection=emailSelectionWire_(ctx.settings);
  setPropertyJson_('SELECTION_WIRE',ctx.feed.selection);
  ctx.feed.updated_at=isoNow_();
  var job=ctx.feed.sync_state.backfill;
  if(job) {
    job.retryPending=pendingBackfillRetryCount_(ctx);
    job.sources.forEach(function(source){job.providers[source].retryPending=pendingBackfillRetryCount_(ctx,source);});
  }
  var serialized=JSON.stringify(ctx.feed);
  var size=utf8Bytes_(serialized).length;
  if(size>BRIDGE_.maxFeedBytes) fail_('FEED_TOO_LARGE','emails.json would exceed the 8 MiB safety limit. The previous checkpoint is intact; no records were truncated.');
  ensureFeedBackup_(ctx);
  writeFeedFile_(ctx.resources.file,serialized,size,'live');
  var retryPending=pendingMessageRetryCount_(ctx);
  setPropertyJson_('METRICS',{recordCount:ctx.feed.emails.length,feedBytes:size,
    pdfCount:ctx.feed.emails.reduce(function(n,e){return n+e.attachments.length;},0),
    updatedAt:ctx.feed.updated_at,lastCompleted:ctx.feed.sync_state.last_completed,
    pending:!!(ctx.feed.sync_state.gmail||ctx.feed.sync_state.outlook)||retryPending>0,
    retryPending:retryPending,
    watermarks:ctx.feed.sync_state.watermarks,backfill:backfillSummary_(ctx.feed.sync_state.backfill)});
  setPropertyJson_('DURABLE_SYNC_STATE',{
    install:secretFingerprint_(),
    feed_id:ctx.feed.feed_id,
    watermarks:ctx.feed.sync_state.watermarks,
    last_completed:ctx.feed.sync_state.last_completed,
    updatedAt:ctx.feed.updated_at
  });
  ctx.dirty=0;
}
function needsRecord_(ctx,key) {
  var ledger=ctx.mode==='backfill'?{}:ctx.feed.sync_state.receipts||{}, receipt=ledger[sha256_(key)];
  if(receipt && receipt.event_id===key && receipt.record_version>=BRIDGE_.recordVersion)
    return false;
  return !ctx.positions.has(key) || ctx.feed.emails[ctx.positions.get(key)].record_version<BRIDGE_.recordVersion;
}
function recordRevision_(record) {
  function stable(value) {
    if(Array.isArray(value))return value.map(stable);
    if(value && typeof value==='object') {
      var out={};Object.keys(value).sort().forEach(function(k){
        if(k!=='record_revision')out[k]=stable(value[k]);
      });return out;
    }
    return value;
  }
  return sha256_(JSON.stringify(stable(record)));
}
function putRecord_(ctx,record) {
  record.record_revision=recordRevision_(record);
  if(ctx.positions.has(record.event_id)) {
    var index=ctx.positions.get(record.event_id);
    ctx.feed.emails[index]=Object.assign({},ctx.feed.emails[index],record); ctx.updated++;
    if(ctx.mode==='backfill')ctx.feed.sync_state.backfill.updated++;
  } else {ctx.positions.set(record.event_id,ctx.feed.emails.length);ctx.feed.emails.push(record);ctx.added++;
    if(ctx.mode==='backfill')ctx.feed.sync_state.backfill.added++;}
  ctx.dirty++;
}
function record_(source,accountId,id,sender,timestamp,subject,body,bodyFormat,attachments) {
  return {id:id,event_id:eventKey_(source,accountId,id),record_version:BRIDGE_.recordVersion,
    source:source,source_account_id:accountId,sender:senderAddress_(sender),timestamp:new Date(timestamp).toISOString(),
    timestamp_source:'gmail_message_date',
    subject:String(subject||''),body:normalizeBody_(body),body_format:bodyFormat,
    attachments:attachments};
}
// Saves a statement PDF from a chosen bank into your Drive folder, unchanged.
function savePdf_(ctx,eventId,attachment,sourceId,originalName,mime,seen) {
  var bytes=attachment.getBytes();
  if(bytes.length>BRIDGE_.maxPdfBytes)
    fail_('ATTACHMENT_TOO_LARGE','A PDF exceeds the 20 MiB attachment limit. It remains in the mailbox and this message has not been marked exported.');
  var hash=sha256_(bytes);
  if(seen.has(hash)) {
    seen.get(hash).occurrences.push({source_attachment_id:String(sourceId),original_file_name:originalName});
    return null;
  }
  var dirName=sha256_(eventId), root=ctx.resources.attachments;
  var folder=liveItem_(root.getFoldersByName(dirName),'message attachment folder')||root.createFolder(dirName);
  requirePrivateDriveItem_(folder,ctx.resources.owner);
  var name=hash+'.pdf';
  var file=liveItem_(folder.getFilesByName(name),'content-addressed attachment');
  if(file) {
    requirePrivateDriveItem_(file,ctx.resources.owner);
    if(file.getSize()!==bytes.length || sha256_(file.getBlob().getBytes())!==hash)
      fail_('ATTACHMENT_CHANGED','A previously saved PDF was modified. Restore it or move that file aside before retrying.');
  } else {
    file=folder.createFile(Utilities.newBlob(bytes,'application/pdf',name)); ctx.pdfsCreated++;
  }
  var item={drive_file_id:file.getId(),file_name:name,original_file_name:originalName,
    mime_type:'application/pdf',source_mime_type:String(mime||''),size_bytes:bytes.length,sha256:hash,
    occurrences:[{source_attachment_id:String(sourceId),original_file_name:originalName}]};
  seen.set(hash,item); return item;
}

// ---- Progress: which dates were checked, and which emails to try again ----
function normalizeSyncState_(feed) {
  var s=feed.sync_state;
  if(!s.watermarks) s.watermarks={};
  if(typeof s.watermarks!=='object'||Array.isArray(s.watermarks)) {
    s.watermarks={};feedRepair_('the mailbox watermarks were not an object; rebuilt from the durable copy');
  }
  Object.keys(s.watermarks).forEach(function(k){
    var w=s.watermarks[k];
    if(w&&Number.isFinite(w.checkedThroughMs)&&Number.isFinite(w.coverageStartMs)&&
       typeof w.accountId==='string'&&['gmail','outlook'].includes(w.source)&&w.coverageStartMs<=w.checkedThroughMs&&
       k===watermarkKey_(w.source,w.accountId)) return;
    var colon=k.indexOf(':'),source=k.slice(0,colon),accountId=k.slice(colon+1);
    if(w&&typeof w==='object'&&Number.isFinite(w.checkedThroughMs)&&colon>0&&accountId&&['gmail','outlook'].includes(source)) {
      w.source=source;w.accountId=accountId;
      if(!Number.isFinite(w.coverageStartMs)||w.coverageStartMs>w.checkedThroughMs) w.coverageStartMs=w.checkedThroughMs;
      feedRepair_('repaired the '+source+' watermark');
    } else {delete s.watermarks[k];feedRepair_('removed an unreadable watermark; it is rebuilt');}
  });
  if(s.backfill===undefined) s.backfill=null;
  var job=s.backfill;
  if(job && (typeof job!=='object'||!['pending','completed','cancelled'].includes(job.status)||
     !Array.isArray(job.sources)||!job.providers||typeof job.providers!=='object'||
     !job.sources.every(function(source){return job.providers[source]&&typeof job.providers[source]==='object';})||
     !Number.isFinite(job.startMs)||!Number.isFinite(job.endMs)||job.endMs<=job.startMs||!job.selectors)) {
    var lostId=job&&typeof job.id==='string'?job.id:null;
    s.backfill=null;feedRepair_('the history import checkpoint was invalid; ended it, its retries kept');
    if(lostId&&s.retry_ledger&&typeof s.retry_ledger==='object')
      Object.keys(s.retry_ledger).forEach(function(k){
        var r=s.retry_ledger[k];if(r&&r.backfillId===lostId){r.backfillId=null;r.incrementalOrigin=true;}
      });
  }
  if(s.retry_ledger===undefined) s.retry_ledger={};
  if(!s.retry_ledger||typeof s.retry_ledger!=='object'||Array.isArray(s.retry_ledger)) {
    s.retry_ledger={};feedRepair_('the mailbox retry ledger was not an object; reset');
  }
  var iso=isoNow_();
  Object.keys(s.retry_ledger).forEach(function(k){
    var r=s.retry_ledger[k];
    if(!r||typeof r!=='object'||!['message','attachment'].includes(r.kind)||!['gmail','outlook'].includes(r.source)||
       typeof r.accountId!=='string'||!r.accountId||typeof r.messageId!=='string'||!r.messageId||
       (r.kind==='attachment'&&(typeof r.attachmentId!=='string'||!r.attachmentId))) {
      delete s.retry_ledger[k];feedRepair_('removed an unreadable retry entry');return;
    }
    var fixed=false;
    if(r.backfillId!=null&&(typeof r.backfillId!=='string'||!r.backfillId||r.backfillId.length>128)){r.backfillId=null;fixed=true;}
    if(r.incrementalOrigin!==undefined&&typeof r.incrementalOrigin!=='boolean'){delete r.incrementalOrigin;fixed=true;}
    if(!Number.isInteger(r.attempts)||r.attempts<1){r.attempts=1;fixed=true;}
    if(!Number.isFinite(r.nextRetryMs)){r.nextRetryMs=0;fixed=true;}
    if(typeof r.lastErrorCode!=='string'){r.lastErrorCode='MESSAGE_READ_FAILED';fixed=true;}
    if(typeof r.firstFailedAt!=='string'){r.firstFailedAt=iso;fixed=true;}
    if(typeof r.lastFailedAt!=='string'){r.lastFailedAt=iso;fixed=true;}
    if(fixed) feedRepair_('repaired a retry entry');
  });
  s.version=4;
}
function retryKey_(kind,source,accountId,messageId,attachmentId) {
  return sha256_([kind,source,accountId,messageId,attachmentId||''].join('\n'));
}
function retryDelayMs_(attempts) {
  return Math.min(BRIDGE_.retryMaxMs,BRIDGE_.retryBaseMs*Math.pow(2,Math.max(0,attempts-1)));
}
function retryErrorCode_(error) {
  var code=error&&error.bridgeCode;
  return String(code||'MESSAGE_READ_FAILED').slice(0,96);
}
function retryHasIncrementalOrigin_(retry) {
  return retry.incrementalOrigin===undefined?!retry.backfillId:retry.incrementalOrigin;
}
function noteRetryFailure_(ctx,kind,source,accountId,messageId,attachmentId,error) {
  var ledger=ctx.feed.sync_state.retry_ledger||(ctx.feed.sync_state.retry_ledger={});
  var key=retryKey_(kind,source,accountId,messageId,attachmentId),previous=ledger[key];
  var attempts=previous&&Number.isInteger(previous.attempts)?previous.attempts+1:1;
  var now=Date.now(),iso=new Date(now).toISOString();
  var job=ctx.mode==='backfill'&&ctx.feed.sync_state.backfill;
  ledger[key]={kind:kind,source:source,accountId:accountId,messageId:messageId,
    attachmentId:kind==='attachment'?String(attachmentId):null,attempts:attempts,
    backfillId:job?job.id:(previous&&previous.backfillId||null),
    incrementalOrigin:previous?retryHasIncrementalOrigin_(previous):!job,
    nextRetryMs:now+retryDelayMs_(attempts),lastErrorCode:retryErrorCode_(error),
    firstFailedAt:previous&&previous.firstFailedAt||iso,lastFailedAt:iso};
  ctx.dirty++;
  return ledger[key];
}
function clearMessageRetry_(ctx,source,accountId,messageId) {
  var ledger=ctx.feed.sync_state.retry_ledger||{},changed=false;
  Object.keys(ledger).forEach(function(k){
    var r=ledger[k];
    if(r&&r.source===source&&r.accountId===accountId&&r.messageId===messageId){delete ledger[k];changed=true;}
  });
  if(changed)ctx.dirty++;
}
function dueMessageRetries_(ctx,source,accountId) {
  var now=Date.now(),ledger=ctx.feed.sync_state.retry_ledger||{};
  var job=ctx.mode==='backfill'&&ctx.feed.sync_state.backfill;
  return Object.keys(ledger).map(function(k){return ledger[k];}).filter(function(r){
    return r&&r.kind==='message'&&r.source===source&&r.accountId===accountId&&r.nextRetryMs<=now&&
      (job?r.backfillId===job.id:!r.backfillId);
  }).sort(function(a,b){return a.nextRetryMs-b.nextRetryMs||a.firstFailedAt.localeCompare(b.firstFailedAt);});
}
function pendingBackfillRetryCount_(ctx,source) {
  var job=ctx.feed.sync_state.backfill,ledger=ctx.feed.sync_state.retry_ledger||{};
  if(!job)return 0;
  return Object.keys(ledger).reduce(function(count,key){
    var r=ledger[key],provider=r&&job.providers[r.source];
    return count+(r&&r.kind==='message'&&r.backfillId===job.id&&
      job.sources.includes(r.source)&&provider&&provider.accountId===r.accountId&&
      (!source||r.source===source)?1:0);
  },0);
}
function retainBackfillRetry_(ctx,source,accountId,messageId) {
  var job=ctx.mode==='backfill'&&ctx.feed.sync_state.backfill;
  var ledger=ctx.feed.sync_state.retry_ledger||{};
  if(!job)return;
  Object.keys(ledger).forEach(function(key){
    var r=ledger[key];
    if(r.source===source&&r.accountId===accountId&&r.messageId===messageId&&r.backfillId!==job.id){
      r.incrementalOrigin=retryHasIncrementalOrigin_(r);
      r.backfillId=job.id;ctx.dirty++;
    }
  });
}
function pendingMessageRetryCount_(ctx) {
  if(!ctx.settings.selected_institutions||!ctx.settings.selected_institutions.length)return 0;
  var ledger=ctx.feed.sync_state.retry_ledger||{};
  return Object.keys(ledger).reduce(function(count,key){
    var r=ledger[key];
    if(!r||r.kind!=='message'||r.backfillId)return count;
    var active=r.source==='gmail'&&ctx.settings.gmailEnabled&&r.accountId===ctx.gmailAccountId;
    return count+(active?1:0);
  },0);
}
function messageRetryDeferred_(ctx,source,accountId,messageId) {
  var ledger=ctx.feed.sync_state.retry_ledger||{};
  var r=ledger[retryKey_('message',source,accountId,messageId,null)];
  return !!(r&&(r.nextRetryMs>Date.now()||(r.backfillId&&ctx.mode!=='backfill')));
}
function shouldParkRecordError_(error) {
  return !(error&&error.bridgeCode==='YIELD');
}
function providerAccount_(ctx,source) {
  if(source!=='gmail') fail_('BACKFILL_INVALID','Only Gmail can be read.');
  return ctx.gmailAccountId;
}
function watermarkKey_(source,accountId) { return source+':'+accountId; }
function ensureWatermark_(ctx,source,accountId) {
  var s=ctx.feed.sync_state,k=watermarkKey_(source,accountId),w=s.watermarks[k];
  if(w) {
    if(w.source!==source||w.accountId!==accountId) fail_('FEED_INVALID','A watermark belongs to the wrong mailbox.');
    return w;
  }
  var now=ctx.scanUpperMs,anchor=now,coverageStart=now,origin='activation';
  var persistent=getPropertyJson_('DURABLE_SYNC_STATE',null);
  if(persistent&&persistent.install===secretFingerprint_()&&persistent.watermarks&&persistent.watermarks[k]) {
    var pw=persistent.watermarks[k];
    if(pw&&pw.source===source&&pw.accountId===accountId&&Number.isFinite(pw.checkedThroughMs)&&pw.checkedThroughMs<=now) {
      anchor=pw.checkedThroughMs;
      coverageStart=Math.min(coverageStart,pw.coverageStartMs||anchor);
      origin='durable_properties_watermark';
    }
  }
  var pending=s[source],last=s.last_completed[source];
  if(source==='gmail'&&last&&Number.isFinite(Date.parse(last.checked_through))&&Date.parse(last.checked_through)<=now) {
    anchor=Date.parse(last.checked_through);coverageStart=0;origin='v2_completion';
  }
  if(source==='gmail'&&pending&&!pending.mode&&Number.isFinite(pending.startMs)&&Number.isFinite(pending.endMs)&&pending.startMs<=now) {
    anchor=Math.min(anchor,pending.startMs);coverageStart=Math.min(coverageStart,anchor);origin='v2_pending_restart';
  }
  w={source:source,accountId:accountId,coverageStartMs:coverageStart,checkedThroughMs:anchor,
    activatedAt:isoNow_(),finishedAt:null,origin:origin};
  s.watermarks[k]=w;
  if(pending&&!pending.mode) s[source]=null;
  return w;
}
function registerConnectedSources_(ctx) {
  if(ctx.settings.gmailEnabled) ensureWatermark_(ctx,'gmail',ctx.gmailAccountId);
}
function sourceSelectors_(ctx) {
  if(ctx.mode==='backfill') {
    var saved=ctx.feed.sync_state.backfill.selectors;
    if(!saved||saved.revision!==ctx.settings.revision)
      fail_('SELECTION_CHANGED','Institution selection or approval changed. Cancel this historical import and start a new one.');
  }
  return ctx.settings;
}
function cursor_(ctx,source,accountId) {
  var state=ctx.feed.sync_state,mode=ctx.mode||'incremental',rules=sourceSelectors_(ctx);
  var signature=sha256_(JSON.stringify({selection:rules.revision,account:accountId}));
  var holder=mode==='backfill'?state.backfill.providers[source]:state;
  var field=mode==='backfill'?'cursor':source,existing=holder[field];
  if(existing&&existing.mode===mode&&existing.accountId===accountId&&existing.signature===signature&&
     Number.isFinite(existing.startMs)&&Number.isFinite(existing.endMs)) return existing;
  var start,end;
  if(mode==='backfill') {
    if(holder.accountId!==accountId) fail_('SOURCE_CHANGED','The historical import belongs to a different mailbox. Reconnect that mailbox or cancel this import.');
    start=holder.nextStartMs;end=Math.min(state.backfill.endMs,start+BRIDGE_.scanWindowDays*86400000);
  } else {
    var w=ensureWatermark_(ctx,source,accountId);
    if(w.checkedThroughMs>ctx.scanUpperMs) fail_('WATERMARK_IN_FUTURE','This mailbox checkpoint is in the future. Check the clock or restore a valid feed.');
    start=Math.max(w.coverageStartMs,w.checkedThroughMs-ctx.settings.overlapMinutes*60000);
    end=Math.min(ctx.scanUpperMs,w.checkedThroughMs+BRIDGE_.scanWindowDays*86400000);
  }
  var fresh={mode:mode,accountId:accountId,signature:signature,startMs:start,endMs:end,
    nextToken:null,pendingIds:null,pageIndex:0,nextUrl:null,retryAfterMs:0};
  holder[field]=fresh;return fresh;
}
function finishSource_(ctx,source,cursor) {
  var state=ctx.feed.sync_state;
  if(ctx.mode==='backfill') {
    var p=state.backfill.providers[source];
    p.nextStartMs=cursor.endMs;p.cursor=null;
    p.status=p.nextStartMs>=state.backfill.endMs?'completed':'pending';
    return p.status==='completed';
  }
  var w=ensureWatermark_(ctx,source,cursor.accountId);
  w.checkedThroughMs=Math.max(w.checkedThroughMs,cursor.endMs);w.finishedAt=isoNow_();
  state.last_completed[source]={account_id:cursor.accountId,checked_through:new Date(w.checkedThroughMs).toISOString(),finished_at:w.finishedAt};
  state[source]=null;
  return cursor.endMs>=ctx.scanUpperMs;
}
function backfillSummary_(job) {
  if(!job) return null;
  return {id:job.id,status:job.status,startAt:new Date(job.startMs).toISOString(),endAt:new Date(job.endMs).toISOString(),
    requestedAt:job.requestedAt,finishedAt:job.finishedAt||null,added:job.added||0,updated:job.updated||0,
    retryPending:job.retryPending||0,
    sources:job.sources.slice(),providers:job.sources.map(function(source){
      var p=job.providers[source];return {source:source,status:p.status,checkedThrough:new Date(p.nextStartMs).toISOString(),
        pendingPage:!!p.cursor,retryPending:p.retryPending||0};
    })};
}
function validateBackfillRequest_(input,now) {
  if(!input||typeof input!=='object'||Array.isArray(input)) fail_('BACKFILL_INVALID','Choose a historical date range.');
  var iso=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
  var start=Date.parse(input.startAt),end=Date.parse(input.endAt);
  if(!iso.test(String(input.startAt))||!iso.test(String(input.endAt))||!Number.isFinite(start)||!Number.isFinite(end)||
     start<now-BRIDGE_.maxBackfillDays*86400000||end<=start||end>now||
     new Date(start).toISOString().slice(0,19)!==input.startAt.slice(0,19)||
     new Date(end).toISOString().slice(0,19)!==input.endAt.slice(0,19))
    fail_('BACKFILL_INVALID','Choose a valid past range, with the end after the start, no more than two years back.');
  if(!Array.isArray(input.sources)||!input.sources.length||input.sources.length!==1||
     input.sources[0]!=='gmail')
    fail_('BACKFILL_INVALID','Only Gmail can be read.');
  return {startMs:start,endMs:end,sources:input.sources.slice()};
}
// Importing older emails. Runs only when you ask for it in Batwa.
function startBackfill_(owner,input) {
  return withScriptLock_(function(){
    var request=validateBackfillRequest_(input,Date.now()),ctx=loadContext_(owner,settings_());
    requireSelectedInstitutions_(ctx.settings);
    var previous=ctx.feed.sync_state.backfill;
    if(previous&&previous.status==='pending') fail_('BACKFILL_PENDING','Continue or cancel the current historical import before starting another.');
    var providers={};request.sources.forEach(function(source){
      providers[source]={accountId:providerAccount_(ctx,source),status:'pending',nextStartMs:request.startMs,cursor:null};
    });
    ctx.feed.sync_state.backfill={id:Utilities.getUuid(),status:'pending',requestedAt:isoNow_(),
      startMs:request.startMs,endMs:request.endMs,sources:request.sources,providers:providers,
      selectors:emailSelectionWire_(ctx.settings),added:0,updated:0};
    commitContext_(ctx);return runBackfillBatch_(ctx);
  },BRIDGE_.postLockWaitMs);
}
function continueBackfill_(owner) {
  return withScriptLock_(function(){
    var ctx=loadContext_(owner,settings_());
    if(!ctx.feed.sync_state.backfill||ctx.feed.sync_state.backfill.status!=='pending')
      fail_('NO_BACKFILL','There is no pending historical import. Choose a new date range to start one.');
    return runBackfillBatch_(ctx);
  },BRIDGE_.postLockWaitMs);
}
function cancelBackfill_(owner) {
  return withScriptLock_(function(){
    var ctx=loadContext_(owner,settings_()),job=ctx.feed.sync_state.backfill;
    if(!job||job.status!=='pending') fail_('NO_BACKFILL','There is no pending historical import to cancel.');
    var ledger=ctx.feed.sync_state.retry_ledger||{};
    Object.keys(ledger).forEach(function(key){
      var retry=ledger[key];
      if(retry.backfillId!==job.id)return;
      if(retryHasIncrementalOrigin_(retry))retry.backfillId=null;
      else delete ledger[key];
    });
    job.status='cancelled';job.finishedAt=isoNow_();commitContext_(ctx);
    return {kind:'backfill',ok:true,partial:false,backfill:backfillSummary_(job)};
  },BRIDGE_.postLockWaitMs);
}
function runBackfillBatch_(ctx) {
  var started=isoNow_(),job=ctx.feed.sync_state.backfill,errors=[];
  ctx.mode='backfill';
  sourceSelectors_(ctx);requireSelectedInstitutions_(ctx.settings);
  var sources=job.sources.filter(function(s){return job.providers[s].status!=='completed'||pendingBackfillRetryCount_(ctx,s)>0;});
  var budget=Math.floor(BRIDGE_.runBudgetMs/Math.max(1,sources.length));
  for(var i=0;i<sources.length;i++) {
    var source=sources[i];
    try {
      if(providerAccount_(ctx,source)!==job.providers[source].accountId)
        fail_('SOURCE_CHANGED','Reconnect the mailbox selected when this historical import was started.');
      var deadline=Date.now()+budget;
      while(Date.now()<deadline) {
        scanGmail_(ctx,deadline);
        commitContext_(ctx);
        if(job.providers[source].cursor||job.providers[source].status==='completed')break;
      }
    } catch(e) {if(e.bridgeCode!=='YIELD'){var safe=safeError_(e);errors.push({source:source,code:safe.code,message:safe.message});}}
    commitContext_(ctx);
  }
  var retryPending=pendingBackfillRetryCount_(ctx);
  var complete=job.sources.every(function(s){return job.providers[s].status==='completed';})&&retryPending===0;
  if(complete){job.status='completed';job.finishedAt=isoNow_();}
  commitContext_(ctx);
  var result={kind:'backfill',ok:!errors.length,partial:!complete,retryPending:retryPending,startedAt:started,finishedAt:isoNow_(),
    added:ctx.added,updated:ctx.updated,pdfsCreated:ctx.pdfsCreated,examined:ctx.examined,recordCount:ctx.feed.emails.length,
    missingMessages:ctx.missingMessages,errors:errors,backfill:backfillSummary_(job)};
  setPropertyJson_('LAST_BACKFILL_RUN',result);
  console.log('Bridge historical batch: '+JSON.stringify({added:result.added,partial:result.partial,errorCodes:errors.map(function(e){return e.code;})}));
  return result;
}

// ---- Gmail (read only) ----
// The search names only the banks you chose. Spam, trash and drafts are left out.
function gmailQuery_(settings,cursor) {
  requireSelectedInstitutions_(settings);
  var selectors=settings.domains.map(function(d){return 'from:('+d+')';})
    .concat(settings.senders.map(function(s){return 'from:('+s+')';}));
  return 'after:'+(Math.floor(cursor.startMs/1000)-1)+' before:'+(Math.floor(cursor.endMs/1000)+1)+
    ' -in:trash -in:spam -is:draft {'+selectors.join(' ')+'}';
}
function gmailApi_(operation) {
  if(typeof Gmail==='undefined'||!Gmail.Users||!Gmail.Users.Messages)
    fail_('GMAIL_API_SETUP','Install the v3 appsscript.json with the Gmail advanced service enabled. See the upgrade guide.');
  try {return operation();}
  catch(e) {
    if(e.bridgeCode) throw e;
    if(e.code===404||/Requested (?:entity|resource) was not found|\b404\b/.test(String(e.message||'')))
      fail_('GMAIL_NOT_FOUND','A message was removed before it could be copied.');
    fail_('GMAIL_API_ERROR','Gmail could not list or read messages. Check that the Gmail advanced service/API is enabled and authorization and quotas are available. Progress was not advanced past the failed page.');
  }
}
function gmailHeader_(metadata,name) {
  var headers=metadata.payload&&metadata.payload.headers||[];
  for(var i=0;i<headers.length;i++)if(String(headers[i].name).toLowerCase()===name.toLowerCase()) return String(headers[i].value||'');
  return '';
}
function gmailPdfs_(ctx,message,eventId,deadline,retryIdentity) {
  var found=[], seen=new Map();
  var attachments=message.getAttachments({includeInlineImages:false,includeAttachments:true});
  for(var i=0;i<attachments.length;i++) {
    var a=attachments[i], name=a.getName()||('attachment-'+(i+1)), mime=a.getContentType()||'';
    if(!isPdfCandidate_(name,mime)) continue;
    if(Date.now()>=deadline) fail_('YIELD','This run reached its time budget; it will resume safely.');
    var item;
    try { item=savePdf_(ctx,eventId,a,String(i),name,mime,seen); }
    catch(e) {
      if(retryIdentity&&shouldParkRecordError_(e))
        noteRetryFailure_(ctx,'attachment','gmail',retryIdentity.accountId,retryIdentity.messageId,String(i),e);
      throw e;
    }
    if(item) found.push(item);
  }
  return found;
}

// Reads one email that the search found. The sender is checked before the text
// is read; an email from anyone else is skipped.
function processGmailMessage_(ctx,rules,id,deadline,cursor) {
  var eventId=eventKey_('gmail',ctx.gmailAccountId,id);
  if(!needsRecord_(ctx,eventId)){clearMessageRetry_(ctx,'gmail',ctx.gmailAccountId,id);return 'already_recorded';}
  var meta;
  try {meta=gmailApi_(function(){return Gmail.Users.Messages.get('me',id,{format:'metadata',metadataHeaders:['From','Subject','Date']});});}
  catch(e){
    if(e.bridgeCode==='GMAIL_NOT_FOUND'){ctx.missingMessages++;clearMessageRetry_(ctx,'gmail',ctx.gmailAccountId,id);return 'missing';}
    throw e;
  }
  ctx.examined++;
  var received=Number(meta.internalDate),from=gmailHeader_(meta,'From'),labels=meta.labelIds||[];
  if(!Number.isFinite(received)) fail_('GMAIL_RESPONSE','Gmail did not provide a usable received timestamp.');
  if((cursor&&!isInWindow_(received,cursor))||!matchesSender_(from,rules)||labels.some(function(l){return ['DRAFT','TRASH','SPAM'].includes(l);})){
    clearMessageRetry_(ctx,'gmail',ctx.gmailAccountId,id);return 'ignored';
  }
  var message=GmailApp.getMessageById(id);
  var body=message.getPlainBody(),pdfs=collectSelectedPdf_(ctx,from)?gmailPdfs_(ctx,message,eventId,deadline,{accountId:ctx.gmailAccountId,messageId:id}):[];
  var selectedBank=selectedInstitution_(from,rules);
  if(!(rules.collect_transaction_alerts&&selectedBank.email.capabilities.transaction_alerts)&&!pdfs.length){
    clearMessageRetry_(ctx,'gmail',ctx.gmailAccountId,id);return 'ignored';
  }
  var record=record_('gmail',ctx.gmailAccountId,id,from,received,message.getSubject(),body,'text/plain',pdfs);
  record.timestamp_source='gmail_internal_date';record.message_date=message.getDate().toISOString();
  putRecord_(ctx,record);clearMessageRetry_(ctx,'gmail',ctx.gmailAccountId,id);return 'recorded';
}
function retryGmailMessages_(ctx,rules,deadline) {
  var due=dueMessageRetries_(ctx,'gmail',ctx.gmailAccountId);
  for(var i=0;i<due.length;i++) {
    if(Date.now()>=deadline)return false;
    try {
      processGmailMessage_(ctx,rules,due[i].messageId,deadline,
        ctx.mode==='backfill'?ctx.feed.sync_state.backfill:null);
      commitContext_(ctx);
    } catch(e) {
      if(!shouldParkRecordError_(e))throw e;
      noteRetryFailure_(ctx,'message','gmail',ctx.gmailAccountId,due[i].messageId,null,e);
      commitContext_(ctx);
    }
  }
  return true;
}

function retainGmailBackfillRetry_(ctx,rules,id,cursor) {
  var job=ctx.mode==='backfill'&&ctx.feed.sync_state.backfill;
  if(!job)return;
  var retry=ctx.feed.sync_state.retry_ledger[retryKey_('message','gmail',ctx.gmailAccountId,id,null)];
  if(!retry||retry.backfillId===job.id)return;
  var meta;
  try {meta=gmailApi_(function(){return Gmail.Users.Messages.get('me',id,{format:'metadata',metadataHeaders:['From','Date']});});}
  catch(e){
    if(e.bridgeCode==='GMAIL_NOT_FOUND'){ctx.missingMessages++;clearMessageRetry_(ctx,'gmail',ctx.gmailAccountId,id);return;}
    throw e;
  }
  ctx.examined++;
  var received=Number(meta.internalDate),labels=meta.labelIds||[];
  if(!Number.isFinite(received))fail_('GMAIL_RESPONSE','Gmail did not provide a usable received timestamp.');
  if(isInWindow_(received,cursor)&&matchesSender_(gmailHeader_(meta,'From'),rules)&&
     !labels.some(function(label){return ['DRAFT','TRASH','SPAM'].includes(label);}))
    retainBackfillRetry_(ctx,'gmail',ctx.gmailAccountId,id);
}

function scanGmail_(ctx,deadline) {
  requireSelectedInstitutions_(sourceSelectors_(ctx));
  var cursor=cursor_(ctx,'gmail',ctx.gmailAccountId),rules=sourceSelectors_(ctx),query=gmailQuery_(rules,cursor);
  if(!retryGmailMessages_(ctx,rules,deadline))return false;
  if(cursor.endMs<=cursor.startMs) return finishSource_(ctx,'gmail',cursor);
  while(Date.now()<deadline) {
    if(cursor.pendingIds===null) {
      var options={q:query,maxResults:BRIDGE_.gmailPageSize,includeSpamTrash:false};
      if(cursor.nextToken)options.pageToken=cursor.nextToken;
      var page=gmailApi_(function(){return Gmail.Users.Messages.list('me',options);});
      if(page.messages!==undefined&&!Array.isArray(page.messages)) fail_('GMAIL_RESPONSE','Gmail returned an invalid message list.');
      cursor.pendingIds=(page.messages||[]).map(function(m){if(!m.id)fail_('GMAIL_RESPONSE','Gmail returned a message without an ID.');return String(m.id);});
      cursor.pageIndex=0;cursor.nextToken=page.nextPageToken||null;
      commitContext_(ctx);
    }
    while(cursor.pageIndex<cursor.pendingIds.length) {
      if(Date.now()>=deadline) return false;
      var id=cursor.pendingIds[cursor.pageIndex],eventId=eventKey_('gmail',ctx.gmailAccountId,id);
      if(!needsRecord_(ctx,eventId)){cursor.pageIndex++;continue;}
      if(messageRetryDeferred_(ctx,'gmail',ctx.gmailAccountId,id)){
        retainGmailBackfillRetry_(ctx,rules,id,cursor);cursor.pageIndex++;continue;
      }
      var parked=false;
      try {processGmailMessage_(ctx,rules,id,deadline,cursor);}
      catch(e) {
        if(!shouldParkRecordError_(e))throw e;
        noteRetryFailure_(ctx,'message','gmail',ctx.gmailAccountId,id,null,e);
        cursor.pageIndex++;
        commitContext_(ctx);
        parked=true;
      }
      if(!parked)cursor.pageIndex++;
      if(ctx.dirty>=BRIDGE_.checkpointEvery)commitContext_(ctx);
    }
    cursor.pendingIds=null;cursor.pageIndex=0;
    if(!cursor.nextToken) return finishSource_(ctx,'gmail',cursor);
    commitContext_(ctx);
  }
  return false;
}

// ---- Linking with the Batwa app ----
// Lost your phone or reinstalled Batwa? Choose this function, tap Run, then tap
// "Try again" in Batwa.
function resetBatwaLink() {
  unpair_();
  console.log('Batwa link reset. Go back to Batwa and tap "Try again". / '+
    'بٹوا کا لنک ری سیٹ ہو گیا۔ بٹوا پر واپس جائیں اور "دوبارہ کوشش کریں" دبائیں۔');
}

// The app and this script share a long random key that is made on your phone.
// Without it, the script answers nothing about your email.
var SECRET_RE_=/^[A-Za-z0-9_-]{43}$/;
function bridgeSecret_() {
  var paired=props_().getProperty(key_('PAIR_SECRET'));
  if(paired&&SECRET_RE_.test(paired)) return paired;
  return typeof BRIDGE_SECRET_==='string'?BRIDGE_SECRET_:'';
}
function secretFingerprint_() { return sha256_('batwa-bridge-secret:'+bridgeSecret_()); }
function secretMatches_(given) {
  var expected=bridgeSecret_();
  if(typeof given!=='string'||given.length>256||!SECRET_RE_.test(expected)) return false;
  var a=sha256_('batwa-bridge-secret:'+given),b=secretFingerprint_(),diff=0;
  for(var i=0;i<b.length;i++) diff|=a.charCodeAt(i)^b.charCodeAt(i);
  return diff===0&&a.length===b.length;
}
// Too many wrong keys lock the script for a while.
var SECRET_FAIL_LIMIT_=30,SECRET_FAIL_WINDOW_MS_=60*60*1000,SECRET_LOCK_MS_=60*60*1000;
function secretLocked_() {
  return Number(props_().getProperty(key_('SECRET_LOCKED_UNTIL'))||0)>Date.now();
}
function noteSecretRefused_() {
  if(!SECRET_RE_.test(bridgeSecret_())) return;
  var now=Date.now(),fails=null;
  try {fails=JSON.parse(props_().getProperty(key_('SECRET_FAILS'))||'null');} catch(_) {fails=null;}
  if(!fails||typeof fails.n!=='number'||typeof fails.since!=='number'||!(now-fails.since<SECRET_FAIL_WINDOW_MS_))
    fails={n:0,since:now};
  fails.n++;
  if(fails.n<SECRET_FAIL_LIMIT_) {props_().setProperty(key_('SECRET_FAILS'),JSON.stringify(fails));return;}
  props_().setProperty(key_('SECRET_LOCKED_UNTIL'),String(now+SECRET_LOCK_MS_));
  props_().deleteProperty(key_('SECRET_FAILS'));
}
function secretLockedResponse_() {
  return errorResponse_('BUSY','Too many wrong secrets: the script is locked for a while.');
}
function effectiveOwner_() {
  var effective=String(Session.getEffectiveUser().getEmail()||'').toLowerCase();
  if(!effective) fail_('OWNER_ONLY','The bridge cannot confirm the Google account it runs as.');
  var pinned=props_().getProperty(key_('OWNER'));
  if(pinned&&pinned!==effective) fail_('OWNER_ONLY','This script belongs to a different account.');
  return effective;
}
function pinEffectiveOwner_() {
  var owner=effectiveOwner_();props_().setProperty(key_('OWNER'),owner);return owner;
}
function automationStopped_() {
  var stopped=props_().getProperty(key_('AUTO_STOPPED'));
  return !!stopped&&(!bridgeSecret_()||stopped===secretFingerprint_());
}
function deleteOurTriggers_() {
  ourTriggers_().forEach(function(t){ScriptApp.deleteTrigger(t);});
  props_().deleteProperty(key_('TIMER_MINUTES'));
  props_().deleteProperty(key_('TIMER_FAILURE'));
  props_().deleteProperty(key_('RUN_STARTED'));
}

// Opening the web app link in a browser shows only this page. It reads nothing.
function doGet(e) {
  var lang=e&&e.parameter&&typeof e.parameter.lang==='string'?e.parameter.lang:'';
  return linkPage_(lang);
}
var LINK_COPY_=Object.freeze({
  en:{title:'Your Batwa email script',
    body:'This is your own Batwa email script. Copy this link from the Deploy window and paste it in Batwa.',
    connect:'This is your own Batwa email script. Tap Back to Batwa to link it. If Batwa does not open, copy the Web app URL from the Deploy window and paste it in Batwa.',
    button:'Back to Batwa',dir:'ltr'},
  ur:{title:'آپ کی بٹوا ای میل اسکرپٹ',
    body:'یہ آپ کی اپنی بٹوا ای میل اسکرپٹ ہے۔ Deploy والی ونڈو سے یہ لنک کاپی کریں اور بٹوا میں پیسٹ کریں۔',
    connect:'یہ آپ کی اپنی بٹوا ای میل اسکرپٹ ہے۔ اسے جوڑنے کے لیے "بٹوا پر واپس جائیں" پر ٹیپ کریں۔ اگر بٹوا نہ کھلے تو Deploy والی ونڈو سے Web app URL کاپی کریں اور بٹوا میں پیسٹ کریں۔',
    button:'بٹوا پر واپس جائیں',dir:'rtl'}
});
var BATWA_DONE_URL_='intent://batwa.app/email/done#Intent;scheme=https;package=com.batwa.app;'+
  'S.browser_fallback_url=https%3A%2F%2Fbatwa.app%2Femail%2Fdone;end';
var BATWA_DONE_URL_IOS_='batwa://email/done';
function ownExecUrl_() {
  try {
    var url=String(ScriptApp.getService().getUrl()||'');
    return /^https:\/\/script\.google\.com\/[^?#]*\/exec$/.test(url)?url:'';
  } catch(e) {return '';}
}
function connectUrls_(execUrl) {
  var u=encodeURIComponent(execUrl);
  return {android:'intent://email/connect?u='+u+'#Intent;scheme=batwa;package=com.batwa.app;'+
      'S.browser_fallback_url='+encodeURIComponent('https://batwa.app/email/connect#u='+u)+';end',
    ios:'batwa://email/connect?u='+u};
}
function escapeHtml_(text) {
  return String(text).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});
}
function linkPage_(lang) {
  var langs=lang==='ur'?['ur']:lang==='en'?['en']:['en','ur'];
  var execUrl=ownExecUrl_(), links=execUrl?connectUrls_(execUrl):{android:BATWA_DONE_URL_,ios:BATWA_DONE_URL_IOS_};
  var blocks=langs.map(function(l){
    var c=LINK_COPY_[l];
    return '<section lang="'+l+'" dir="'+c.dir+'"><h1>'+escapeHtml_(c.title)+'</h1><p>'+escapeHtml_(execUrl?c.connect:c.body)+'</p></section>';
  }).join('');
  var label=langs.map(function(l){return LINK_COPY_[l].button;}).join(' · ');
  var html='<!doctype html><html><head><meta charset="utf-8"><style>'+
    'body{font-family:system-ui,-apple-system,sans-serif;margin:0;padding:32px 24px;color:#1b1b1b;background:#fafaf7}'+
    'h1{font-size:24px;margin:0 0 8px}p{font-size:16px;line-height:1.5;margin:0 0 16px}'+
    'section{margin-bottom:24px}a.button{display:block;text-align:center;padding:14px 20px;border-radius:12px;'+
    'background:#1b1b1b;color:#fff;text-decoration:none;font-size:16px;font-weight:600}'+
    'a.ios{display:none}@supports (-webkit-touch-callout:none){a.ios{display:block}a.intent{display:none}}'+
    '</style></head><body>'+
    blocks+'<a class="button intent" href="'+escapeHtml_(links.android)+'" target="_blank">'+escapeHtml_(label)+'</a>'+
    '<a class="button ios" href="'+escapeHtml_(links.ios)+'" target="_top">'+escapeHtml_(label)+'</a></body></html>';
  return HtmlService.createHtmlOutput(html).setTitle('Batwa Bridge')
    .addMetaTag('viewport','width=device-width, initial-scale=1');
}

function jsonOutput_(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}
function errorResponse_(code,message) {
  return {ok:false,v:1,code:String(code||'GOOGLE_SERVICE_ERROR'),message:String(message||'')};
}
// Every request from the app arrives here. The key is checked first.
function doPost(e) {
  var request=null;
  try {request=JSON.parse(e&&e.postData&&typeof e.postData.contents==='string'?e.postData.contents:'');}
  catch(_) {request=null;}
  return jsonOutput_(handlePost_(request));
}
function handlePost_(request) {
  if(!request||typeof request!=='object'||Array.isArray(request))
    return errorResponse_('BAD_REQUEST','The request is not a JSON object.');
  if(request.op==='pair') return pair_(request.secret);
  if(secretLocked_()) return secretLockedResponse_();
  if(!secretMatches_(request.secret)) {
    noteSecretRefused_();
    return errorResponse_('FORBIDDEN','The bridge secret was refused.');
  }
  if(typeof request.op!=='string'||!Object.prototype.hasOwnProperty.call(POST_OPS_,request.op))
    return errorResponse_('UNKNOWN_OP','Unknown operation.');
  try {
    var result=POST_OPS_[request.op](request)||{};
    return Object.assign({},result,{ok:true,v:1});
  } catch(err) {
    var safe=safeError_(err);
    return errorResponse_(safe.code,safe.message);
  }
}
// Links this script to one phone. A second phone is refused until you unlink.
function pair_(secret) {
  if(typeof secret!=='string'||!SECRET_RE_.test(secret))
    return errorResponse_('BAD_REQUEST','Send a 43-character pairing secret.');
  var free=function(){return !bridgeSecret_()||secretMatches_(secret);};
  var refused=errorResponse_('ALREADY_PAIRED','This script is already linked to another Batwa install.');
  if(bridgeSecret_()&&secretLocked_()) return secretLockedResponse_();
  if(!free()) {noteSecretRefused_();return refused;}
  var step=null;
  try {
    return withScriptLock_(function(){
      if(!free()) return refused;
      step='owner';var owner=pinEffectiveOwner_();
      step='gmail';
      try {Gmail.Users.getProfile('me');}
      catch(_) {fail_('GMAIL_UNAVAILABLE','The Gmail service is off or not authorized for this script.');}
      step='drive';var settings;
      try {
        settings=settings_();var ctx=loadContext_(owner,settings);
        props_().deleteProperty(key_('CATALOGUE_REVISION'));
        commitContext_(ctx);
      } catch(err) {
        if(err&&err.bridgeCode) throw err;
        fail_('DRIVE_UNAVAILABLE','Google Drive could not be used. Check permissions and free space.');
      }
      step='timer';
      try {installTimer_(settings.intervalMinutes);if(!(settings.selected_institutions||[]).length) deleteOurTriggers_();}
      catch(_) {fail_('TIMER_FAILED','The script timer could not be created.');}
      step=null;
      props_().setProperty(key_('PAIR_SECRET'),secret);
      props_().deleteProperty(key_('AUTO_STOPPED'));
      return Object.assign(POST_OPS_.ping(),{owner:owner,scriptId:ScriptApp.getScriptId(),
        checks:{owner:true,gmail:true,drive:true,timer:true},ok:true,v:1});
    },BRIDGE_.postLockWaitMs);
  } catch(err) {
    var safe=safeError_(err),answer=errorResponse_(safe.code,safe.message);
    if(step) answer.step=step;
    try {
      var auth=ScriptApp.getAuthorizationInfo(ScriptApp.AuthMode.FULL);
      if(String(auth.getAuthorizationStatus())==='REQUIRED') answer.authUrl=auth.getAuthorizationUrl();
    } catch(_) {}
    return answer;
  }
}
function unpair_() {
  POST_OPS_.disableAuto();
  props_().deleteProperty(key_('PAIR_SECRET'));
}
function requireInt_(value,min,max,fallback) {
  if(value===undefined||value===null) return fallback;
  if(!Number.isInteger(value)||value<min||value>max) fail_('BAD_REQUEST','A number in the request is out of range.');
  return value;
}
function utf8Length_(text) {
  var n=0;
  for(var i=0;i<text.length;i++) {
    var c=text.charCodeAt(i);
    if(c<0x80)n+=1;else if(c<0x800)n+=2;
    else if(c>=0xd800&&c<0xdc00&&i+1<text.length){n+=4;i++;}
    else n+=3;
  }
  return n;
}
function rootFolder_(owner) {
  var rootId=props_().getProperty(key_('ROOT_ID'));
  if(!rootId) return null;
  var root;
  try {root=DriveApp.getFolderById(rootId);} catch(_) {return null;}
  if(root.isTrashed()) return null;
  requirePrivateDriveItem_(root,owner);
  return root;
}
function writeRootJson_(root,owner,name,text) {
  var file=uniqueItem_(root.getFilesByName(name),name);
  if(file){requirePrivateDriveItem_(file,owner);file.setContent(text);}
  else {file=root.createFile(Utilities.newBlob(text,'application/json',name));requirePrivateDriveItem_(file,owner);}
  return file;
}
function readRootJson_(root,owner,name,limit) {
  var file=uniqueItem_(root.getFilesByName(name),name);
  if(!file) return null;
  requirePrivateDriveItem_(file,owner);
  if(file.getSize()>limit) fail_('FILE_TOO_LARGE',name+' is too large.');
  try {return JSON.parse(file.getBlob().getDataAsString('UTF-8'));}
  catch(_) {fail_('FILE_INVALID',name+' is not valid JSON.');}
}

function releaseQueued_(ctx,deadline) {
  var queue=getPropertyJson_('RELEASE_QUEUE',[]);
  if(!queue.length) return 0;
  var named=new Set(),attachmentsId=ctx.resources.attachments.getId(),left=[],released=0;
  ctx.feed.emails.forEach(function(e){(e.attachments||[]).forEach(function(a){named.add(a.drive_file_id);});});
  queue.forEach(function(id){
    if(Date.now()>=deadline) {left.push(id);return;}
    var outcome;
    try {outcome=releaseAttachment_(id,ctx.resources.owner,attachmentsId,named);}
    catch(err) {console.warn('Release kept after a Drive error: '+safeError_(err).code);outcome='kept';}
    if(outcome==='kept') left.push(id); else if(outcome==='released') released++;
  });
  setPropertyJson_('RELEASE_QUEUE',left);
  return released;
}
// Moves one PDF to your Drive trash after the app has finished with it. It only
// accepts files this script saved. The original stays in your Gmail.
function releaseAttachment_(id,owner,attachmentsId,named) {
  var file;
  try {file=DriveApp.getFileById(id);} catch(_) {return 'gone';}
  if(file.isTrashed()) return 'gone';
  try {
    requirePrivateDriveItem_(file,owner);
    var folder=uniqueItem_(file.getParents(),'attachment folder');
    var parent=folder?uniqueItem_(folder.getParents(),'attachments folder'):null;
    if(!/^[a-f0-9]{64}\.pdf$/.test(file.getName())||!parent||parent.getId()!==attachmentsId) return 'refused';
  } catch(_) {return 'refused';}
  if(named.has(id)) return 'kept';
  file.setTrashed(true);
  function live(iterator) {while(iterator.hasNext()) if(!iterator.next().isTrashed()) return true; return false;}
  if(!live(folder.getFiles())&&!live(folder.getFolders())) folder.setTrashed(true);
  return 'released';
}

// What the app can ask for. There is nothing here that sends, changes or deletes
// an email.
var POST_OPS_={
  ping:function() {
    effectiveOwner_();
    var d=dashboard_(true);
    return {version:d.version,schema:BRIDGE_.schema,approved:true,ownerEmail:d.ownerEmail,
      initialized:d.initialized,automationEnabled:d.automationEnabled,automationStopped:automationStopped_(),
      selection:d.selection,catalogueRevision:d.catalogue.revision,
      metrics:d.metrics,lastRun:d.lastRun,lastBackfillRun:d.lastBackfillRun,backfill:d.backfill,
      feedWrite:getPropertyJson_('FEED_WRITE',null),
      releaseQueued:getPropertyJson_('RELEASE_QUEUE',[]).length};
  },
  setCatalogue:function(request) {
    var catalogue=request.catalogue;
    if(!catalogue||typeof catalogue!=='object'||Array.isArray(catalogue)) fail_('CATALOGUE_INVALID','Send the reviewed institution list as an object.');
    var text=JSON.stringify(catalogue);
    if(utf8Length_(text)>BRIDGE_.maxCatalogueBytes) fail_('CATALOGUE_INVALID','Institution catalogue is too large.');
    var parsed=parseEmailCatalogue_(text);
    var remember=function(){props_().setProperty(key_('CATALOGUE_REVISION'),parsed.revision);};
    var owner=effectiveOwner_(),root=rootFolder_(owner);
    var stored=root&&uniqueItem_(root.getFilesByName('institution_catalog.json'),'institution catalogue');
    if(stored){requirePrivateDriveItem_(stored,owner);
      var storedText=stored.getBlob().getDataAsString('UTF-8');
      if(storedText===text) {remember();return {catalogueRevision:parsed.revision,changed:false};}
      var storedRevision=null;try {storedRevision=JSON.parse(storedText).revision;} catch(_) {}
      if(storedRevision===parsed.revision) {stored.setContent(text);remember();props_().deleteProperty(key_('SELECTION_WIRE'));return {catalogueRevision:parsed.revision,changed:false};}}
    return withScriptLock_(function(){
      var owner=pinEffectiveOwner_(),ctx=loadContext_(owner,settings_()),root=ctx.resources.root;
      var existing=uniqueItem_(root.getFilesByName('institution_catalog.json'),'institution catalogue');
      if(existing){requirePrivateDriveItem_(existing,owner);
        if(existing.getBlob().getDataAsString('UTF-8')===text) {remember();return {catalogueRevision:parsed.revision,changed:false};}}
      writeRootJson_(root,owner,'institution_catalog.json',text);remember();
      ctx.settings=settings_();commitContext_(ctx);
      return {catalogueRevision:parsed.revision,changed:true};
    },BRIDGE_.postLockWaitMs);
  },
  saveSelection:function(request) {
    if(typeof request.catalogue_revision!=='string') fail_('SETTINGS_INVALID','The selection must name its institution list.');
    if(request.intervalMinutes!=null&&[5,10,15,30,60].indexOf(request.intervalMinutes)<0)
      fail_('SETTINGS_INVALID','Choose a check interval of 5, 10, 15, 30 or 60 minutes.');
    return withScriptLock_(function(){
      var owner=pinEffectiveOwner_(),current=settings_();
      var next=validateSettings_({selected_institution_ids:request.selected_institution_ids,
        collect_transaction_alerts:request.collect_transaction_alerts,collect_statement_pdfs:request.collect_statement_pdfs,
        overlapMinutes:current.overlapMinutes,gmailEnabled:current.gmailEnabled,
        intervalMinutes:request.intervalMinutes==null?current.intervalMinutes:request.intervalMinutes});
      if(request.catalogue_revision!==next.catalogue_revision)
        fail_('CATALOGUE_MISMATCH','Send the current institution list before saving this selection.');
      setPropertyJson_('SETTINGS',Object.assign(emailSelectionWire_(next),{
        overlapMinutes:next.overlapMinutes,intervalMinutes:next.intervalMinutes,gmailEnabled:next.gmailEnabled}));
      var ctx=loadContext_(owner,next);
      commitContext_(ctx);
      if(!next.selected_institutions.length) deleteOurTriggers_();
      else if(!automationStopped_()) installTimer_(next.intervalMinutes);
      return {selection:emailSelectionWire_(next)};
    },BRIDGE_.postLockWaitMs);
  },
  enableAuto:function() {
    return withScriptLock_(function(){
      var owner=pinEffectiveOwner_(),settings=settings_(),ctx=loadContext_(owner,settings);
      requireSelectedInstitutions_(settings);
      var control=uniqueItem_(ctx.resources.root.getFilesByName('bridge_control.json'),'bridge control');
      if(control) {
        requirePrivateDriveItem_(control,owner);
        control.setContent(JSON.stringify({schema_version:1,feed_id:ctx.feed.feed_id,action:'enabled'}));
      }
      writeBridgeControlStatus_(ctx,{schema_version:1,feed_id:ctx.feed.feed_id,status:'enabled'});
      props_().deleteProperty(key_('AUTO_STOPPED'));
      commitContext_(ctx);installTimer_(settings.intervalMinutes);
      return {automationEnabled:true};
    },BRIDGE_.postLockWaitMs);
  },
  disableAuto:function() {
    effectiveOwner_();
    props_().setProperty(key_('AUTO_STOPPED'),secretFingerprint_());
    deleteOurTriggers_();
    if(ourTriggers_().length) fail_('STOP_FAILED','A bridge timer could not be removed. Try again.');
    return {automationEnabled:false};
  },
  unpair:function() {
    unpair_();
    return {automationEnabled:false,unpaired:!bridgeSecret_()};
  },
  runSync:function(request) {
    var kind=request.kind;
    if(kind==='incremental')
      return {result:withScriptLock_(function(){return runSync_(pinEffectiveOwner_());},BRIDGE_.postLockWaitMs)};
    if(kind==='backfill')
      return {result:startBackfill_(pinEffectiveOwner_(),{startAt:request.from,endAt:request.to,
        sources:Array.isArray(request.sources)?request.sources:['gmail']})};
    if(kind==='backfillContinue') return {result:continueBackfill_(pinEffectiveOwner_())};
    if(kind==='backfillCancel') return {result:cancelBackfill_(pinEffectiveOwner_())};
    fail_('BAD_REQUEST','Unknown sync kind.');
  },
  feed:function(request) {
    var owner=effectiveOwner_(),store=props_(),feedFileId=store.getProperty(key_('FEED_ID'));
    var afterIndex=requireInt_(request.afterIndex,0,10000,0);
    var maxBytes=requireInt_(request.maxBytes,1024,BRIDGE_.maxFeedBytes,BRIDGE_.maxChunkBytes);
    var file=null;
    if(feedFileId) {
      try {file=DriveApp.getFileById(feedFileId);if(file.isTrashed())file=null;} catch(_) {file=null;}
    }
    if(!file) return {initialized:false,records:[],nextIndex:0,hasMore:false,feedBytes:0};
    requirePrivateDriveItem_(file,owner);
    var size=file.getSize();
    if(size>BRIDGE_.maxFeedBytes) fail_('FEED_TOO_LARGE','emails.json is larger than the 8 MiB limit.');
    var feed=null;
    try {feed=JSON.parse(file.getBlob().getDataAsString('UTF-8'));} catch(_) {feed=null;}
    if(!feed||typeof feed!=='object'||!Array.isArray(feed.emails)) {
      if(request.afterRepair) fail_('FEED_INVALID','emails.json must contain an emails array.');
      withScriptLock_(function(){commitContext_(loadContext_(pinEffectiveOwner_(),settings_()));},BRIDGE_.postLockWaitMs);
      return POST_OPS_.feed(Object.assign({},request,{afterRepair:true}));
    }
    if(feed.writer&&feed.writer!==ScriptApp.getScriptId()&&!request.afterRepair) {
      withScriptLock_(function(){commitContext_(loadContext_(pinEffectiveOwner_(),settings_()));},BRIDGE_.postLockWaitMs);
      return POST_OPS_.feed(Object.assign({},request,{afterRepair:true}));
    }
    var records=[],bytes=0,index=afterIndex;
    for(;index<feed.emails.length;index++) {
      var length=utf8Length_(JSON.stringify(feed.emails[index]));
      if(records.length&&bytes+length>maxBytes) break;
      records.push(feed.emails[index]);bytes+=length;
    }
    return {initialized:true,feed_id:feed.feed_id,feed_file_id:file.getId(),
      folder_id:store.getProperty(key_('ROOT_ID')),schema_version:feed.schema_version,ack_schema:feed.ack_schema,
      updated_at:feed.updated_at||null,selection:feed.selection||null,repair:feed.repair||null,records:records,nextIndex:index,
      timer_failure:getPropertyJson_('TIMER_FAILURE',null),
      hasMore:index<feed.emails.length,recordCount:feed.emails.length,feedBytes:size};
  },
  ack:function(request) {
    if(typeof request.feed_id!=='string'||!Array.isArray(request.acks)||request.acks.length>10000)
      fail_('BAD_REQUEST','Send feed_id and an acks array.');
    return withScriptLock_(function(){
      var owner=pinEffectiveOwner_(),ctx=loadContext_(owner,settings_()),root=ctx.resources.root;
      if(request.feed_id!==ctx.feed.feed_id) fail_('FEED_CHANGED','The acknowledgement names another feed.');
      var current=new Map();ctx.feed.emails.forEach(function(e){current.set(e.event_id,e);});
      var receipts=new Map();
      function include(r) {
        var e=r&&typeof r.event_id==='string'?current.get(r.event_id):null;
        if(!e||r.record_version!==e.record_version||r.record_revision!==e.record_revision) return false;
        receipts.set(e.event_id,{event_id:e.event_id,record_version:e.record_version,record_revision:e.record_revision});
        return true;
      }
      var prior=readRootJson_(root,owner,feedNames_().ack,2*1024*1024);
      if(prior&&prior.schema_version===2&&prior.feed_id===ctx.feed.feed_id&&Array.isArray(prior.receipts))
        prior.receipts.forEach(include);
      var acked=request.acks.filter(include).length;
      writeRootJson_(root,owner,feedNames_().ack,JSON.stringify({schema_version:2,feed_id:ctx.feed.feed_id,
        receipts:Array.from(receipts.values()),client:'batwa_mobile'}));
      pruneAcknowledgedRecords_(ctx);commitContext_(ctx);
      return {acked:acked};
    },BRIDGE_.postLockWaitMs);
  },
  attachment:function(request) {
    var owner=effectiveOwner_(),attachmentsId=props_().getProperty(key_('ATTACHMENTS_ID'));
    var id=request.file_id;
    if(typeof id!=='string'||!/^[A-Za-z0-9_-]{10,256}$/.test(id)) fail_('BAD_REQUEST','Send the attachment file_id.');
    var offset=requireInt_(request.offset,0,BRIDGE_.maxPdfBytes,0);
    var length=requireInt_(request.length,1,BRIDGE_.maxChunkBytes,BRIDGE_.maxChunkBytes);
    if(!attachmentsId) fail_('ATTACHMENT_NOT_FOUND','The bridge has no attachments folder.');
    var file;
    try {file=DriveApp.getFileById(id);} catch(_) {fail_('ATTACHMENT_NOT_FOUND','The PDF is no longer in the bridge folder.');}
    if(file.isTrashed()) fail_('ATTACHMENT_NOT_FOUND','The PDF is in the Drive trash.');
    requirePrivateDriveItem_(file,owner);
    var folder=uniqueItem_(file.getParents(),'attachment folder');
    var parent=folder?uniqueItem_(folder.getParents(),'attachments folder'):null;
    if(!/^[a-f0-9]{64}\.pdf$/.test(file.getName())||!parent||parent.getId()!==attachmentsId)
      fail_('ATTACHMENT_NOT_FOUND','That file is not a bridge attachment.');
    var size=file.getSize();
    if(size>BRIDGE_.maxPdfBytes) fail_('ATTACHMENT_TOO_LARGE','The PDF exceeds the 20 MiB limit.');
    if(offset>size) fail_('BAD_REQUEST','The offset is past the end of the PDF.');
    var bytes=file.getBlob().getBytes(),end=Math.min(size,offset+length),chunk=bytes.slice(offset,end);
    return {data:Utilities.base64Encode(chunk),offset:offset,length:chunk.length,size:size,sha256:sha256_(bytes)};
  },
  releaseAttachments:function(request) {
    var ids=request.file_ids;
    if(!Array.isArray(ids)||!ids.length||ids.length>50||
       !ids.every(function(id){return typeof id==='string'&&/^[A-Za-z0-9_-]{10,256}$/.test(id);}))
      fail_('BAD_REQUEST','Send 1 to 50 attachment file_ids.');
    return withScriptLock_(function(){
      effectiveOwner_();
      var queue=getPropertyJson_('RELEASE_QUEUE',[]),held=new Set(queue),out={queued:[],full:[]};
      ids.forEach(function(id){
        if(held.has(id)) out.queued.push(id);
        else if(queue.length<BRIDGE_.releaseQueueMax) {queue.push(id);held.add(id);out.queued.push(id);}
        else out.full.push(id);
      });
      setPropertyJson_('RELEASE_QUEUE',queue);
      return out;
    },BRIDGE_.postLockWaitMs);
  },
  supportRequests:function() {
    var owner=effectiveOwner_(),root=rootFolder_(owner);
    if(!root) return {schema_version:1,feed_id:null,requests:[],statuses:[]};
    var queue=readRootJson_(root,owner,'institution_support_requests.json',BRIDGE_.maxSupportBytes);
    if(!queue) return {schema_version:1,feed_id:null,requests:[],statuses:[]};
    if(!Array.isArray(queue.requests)) fail_('REQUEST_INVALID','Stored support requests could not be read.');
    return {schema_version:queue.schema_version,feed_id:queue.feed_id,requests:queue.requests,
      statuses:typeof queue.feed_id==='string'?supportStatus_({root:root,owner:owner},queue.feed_id):[]};
  },
  supportStatus:function(request) {
    if(typeof request.feed_id!=='string'||!Array.isArray(request.statuses)||request.statuses.length>100)
      fail_('BAD_REQUEST','Send feed_id and a statuses array.');
    var receipts=request.statuses.filter(function(r){return r&&typeof r==='object'&&typeof r.requestId==='string'&&
      /^[A-Za-z0-9_-]{1,64}$/.test(r.requestId)&&typeof r.fingerprint==='string'&&/^[a-f0-9]{64}$/.test(r.fingerprint)&&
      typeof r.status==='string'&&r.status.length<=80&&typeof r.submitted==='boolean'&&
      (r.name===undefined||(typeof r.name==='string'&&r.name.length<=160));})
      .map(function(r){var out={requestId:r.requestId,fingerprint:r.fingerprint,status:r.status,submitted:r.submitted};
        if(r.name!==undefined)out.name=r.name;return out;});
    var text=JSON.stringify({schema_version:1,feed_id:request.feed_id,receipts:receipts});
    if(utf8Length_(text)>BRIDGE_.maxSupportBytes) fail_('REQUEST_INVALID','Support status is too large.');
    return withScriptLock_(function(){
      var owner=pinEffectiveOwner_(),root=rootFolder_(owner);
      if(!root) fail_('NOT_INITIALIZED','Pair this script with Batwa first.');
      writeRootJson_(root,owner,'institution_support_status.json',text);
      return {stored:receipts.length};
    },BRIDGE_.postLockWaitMs);
  }
};

function catalogueRevision_() {
  var store=props_(),known=store.getProperty(key_('CATALOGUE_REVISION'));
  if(known) return known;
  var revision=emailCatalogue_().revision;
  if(store.getProperty(key_('ROOT_ID'))) store.setProperty(key_('CATALOGUE_REVISION'),revision);
  return revision;
}
function selectionWire_() {
  var wire=getPropertyJson_('SELECTION_WIRE',null);
  if(wire) return wire;
  wire=emailSelectionWire_(settings_());
  setPropertyJson_('SELECTION_WIRE',wire);
  return wire;
}
function dashboard_(lite) {
  var owner=String(Session.getEffectiveUser().getEmail()||''), store=props_(), settings=lite?null:settings_();
  var metrics=getPropertyJson_('METRICS',{recordCount:0,pdfCount:0,feedBytes:0,updatedAt:null,lastCompleted:{},pending:false});
  var feedId=store.getProperty(key_('FEED_ID')), rootId=store.getProperty(key_('ROOT_ID'));
  return {version:BRIDGE_.version,ownerEmail:owner,initialized:!!feedId,settings:settings,metrics:metrics,catalogue:lite?{revision:catalogueRevision_()}:emailCatalogue_(),
    selection:lite?selectionWire_():emailSelectionWire_(settings),
    automationEnabled:ourTriggers_().some(function(t){return t.getHandlerFunction()===BRIDGE_.timerHandler;}),
    lastRun:getPropertyJson_('LAST_RUN',null),lastBackfillRun:getPropertyJson_('LAST_BACKFILL_RUN',null),
    backfill:metrics.backfill||null,watermarks:Object.fromEntries(Object.entries(metrics.watermarks||{}).filter(function(entry){return entry[1]&&entry[1].source==='gmail';})),
    gmail:{enabled:lite?null:settings.gmailEnabled,label:owner},
    feedFileId:feedId||null,folderId:rootId||null,sizeLimitBytes:BRIDGE_.maxFeedBytes};
}
function ourTriggers_() {
  return ScriptApp.getProjectTriggers().filter(function(t){
    return [BRIDGE_.timerHandler,'syncBatwaEmails'].indexOf(t.getHandlerFunction())>=0;
  });
}
// ---- The timer ----
// Checks for new emails every few minutes. Disconnect in Batwa removes it.
function installTimer_(minutes) {
  var old=ourTriggers_(), stored=Number(props_().getProperty(key_('TIMER_MINUTES')));
  if(old.length===1 && old[0].getHandlerFunction()===BRIDGE_.timerHandler && stored===minutes) return;
  var builder=ScriptApp.newTrigger(BRIDGE_.timerHandler).timeBased();
  if(minutes===60) builder=builder.everyHours(1);
  else builder=builder.everyMinutes([5, 10, 15, 30].indexOf(minutes)>=0 ? minutes : 15);
  builder.create();
  old.forEach(function(t){ScriptApp.deleteTrigger(t);});
  props_().setProperty(key_('TIMER_MINUTES'),String(minutes));
}
function syncBatwaEmails() { return scheduledSync_(); }
function scheduledSync_(event) {
  try {
    var result=withScriptLock_(function(){
      var owner=assertTimerOwner_();
      var died=getPropertyJson_('RUN_STARTED',null);
      if(died) setPropertyJson_('TIMER_FAILURE',{at:died.at,code:'TIMED_OUT'});
      setPropertyJson_('RUN_STARTED',{at:isoNow_()});
      try {return runSync_(owner,true);}
      finally {props_().deleteProperty(key_('RUN_STARTED'));}
    });
    if(!result.ok) {
      var first=result.errors[0];
      throw bridgeError_(first.code,first.message);
    }
    props_().deleteProperty(key_('TIMER_FAILURE'));
    return result;
  }
  catch(e) {
    var safe=safeError_(e);console.error('Bridge scheduled sync: '+safe.code);
    if(safe.code!=='BUSY') setPropertyJson_('TIMER_FAILURE',{at:isoNow_(),code:safe.code});
    throw new Error(safe.code+': '+safe.message);
  }
}
// One check for new emails.
function runSync_(owner,timer) {
  var started=isoNow_(), ctx=loadContext_(owner,settings_(),timer===true), errors=[], pending=false;
  ctx.timer=timer===true;
  if(ctx.timer&&ctx.feed.writer&&ctx.feed.writer!==ScriptApp.getScriptId()) {
    deleteOurTriggers_();
    return {kind:'incremental',ok:true,superseded:true,partial:false,errors:[],
      startedAt:started,finishedAt:isoNow_(),recordCount:ctx.feed.emails.length};
  }
  if(consumeBridgeControl_(ctx)) {
    commitContext_(ctx);
    return {kind:'incremental',ok:true,disabled:true,partial:false,errors:[],
      startedAt:started,finishedAt:isoNow_(),recordCount:ctx.feed.emails.length};
  }
  if(!ctx.settings.selected_institutions.length) {
    if(ctx.timer) releaseQueued_(ctx,Date.now()+BRIDGE_.releaseBudgetMs);
    commitContext_(ctx);
    return {kind:'incremental',ok:true,partial:false,added:0,updated:0,pdfsCreated:0,
      recordCount:ctx.feed.emails.length,errors:[],message:'Select approved institutions before collecting emails.'};
  }
  var providers=[];
  if(ctx.settings.gmailEnabled) providers.push('gmail');
  if(!providers.length) fail_('NO_SOURCE','Enable Gmail before syncing.');
  var budget=Math.floor(BRIDGE_.runBudgetMs/providers.length);
  for(var i=0;i<providers.length;i++) {
    var source=providers[i], complete=false;
    try {complete=scanGmail_(ctx,Date.now()+budget);}
    catch(e) {
      if(e.bridgeCode==='YIELD') pending=true;
      else {var safe=safeError_(e);errors.push({source:source,code:safe.code,message:safe.message});}
    }
    if(!complete) pending=true;
    commitContext_(ctx);
  }
  if(ctx.timer) {
    try {releaseQueued_(ctx,Date.now()+BRIDGE_.releaseBudgetMs);}
    catch(e) {console.warn('Bridge release pass: '+safeError_(e).code);}
  }
  var retryPending=pendingMessageRetryCount_(ctx);
  var result={kind:'incremental',ok:errors.length===0,partial:pending||retryPending>0,retryPending:retryPending,startedAt:started,finishedAt:isoNow_(),
    added:ctx.added,updated:ctx.updated,pdfsCreated:ctx.pdfsCreated,examined:ctx.examined,
    missingMessages:ctx.missingMessages,recordCount:ctx.feed.emails.length,errors:errors};
  setPropertyJson_('LAST_RUN',result);
  console.log('Bridge sync: '+JSON.stringify({added:result.added,updated:result.updated,partial:result.partial,errorCodes:errors.map(function(e){return e.code;})}));
  return result;
}

function consumeBridgeControl_(ctx) {
  var file=uniqueItem_(ctx.resources.root.getFilesByName('bridge_control.json'),'bridge control');
  if(!file)return false;
  requirePrivateDriveItem_(file,ctx.resources.owner);
  var text=file.getBlob().getDataAsString('UTF-8');
  if(text.length>16384)fail_('CONTROL_INVALID','Bridge control is too large.');
  var request;
  try {request=JSON.parse(text);}catch(_){fail_('CONTROL_INVALID','Bridge control is invalid.');}
  if(!request || request.schema_version!==1 || request.feed_id!==ctx.feed.feed_id)return false;
  if(request.action==='enabled')return false;
  if(request.action!=='disable_auto_sync' || typeof request.request_id!=='string' ||
     !/^[A-Za-z0-9_-]{1,128}$/.test(request.request_id))
    fail_('CONTROL_INVALID','Bridge stop request is invalid.');
  deleteOurTriggers_();
  writeBridgeControlStatus_(ctx,{schema_version:1,feed_id:ctx.feed.feed_id,
    request_id:request.request_id,status:'disabled'});
  return true;
}

function writeBridgeControlStatus_(ctx,status) {
  var file=uniqueItem_(ctx.resources.root.getFilesByName('bridge_control_status.json'),'bridge control status');
  var text=JSON.stringify(status);
  if(file){requirePrivateDriveItem_(file,ctx.resources.owner);file.setContent(text);}
  else {file=ctx.resources.root.createFile(Utilities.newBlob(text,'application/json','bridge_control_status.json'));
    requirePrivateDriveItem_(file,ctx.resources.owner);}
}
