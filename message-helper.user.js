// ==UserScript==
// @name         Black Ledger OC Message Helper
// @namespace    https://www.torn.com/
// @version      1.8.36
// @description  Prepare personal OC assignment messages from the Manager draft. Review and send each through Torn.
// @match        https://www.torn.com/*
// @match        https://torn.com/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @license      MIT
// @downloadURL https://update.greasyfork.org/scripts/599035/Black%20Ledger%20OC%20Message%20Helper.user.js
// @updateURL https://update.greasyfork.org/scripts/599035/Black%20Ledger%20OC%20Message%20Helper.meta.js
// ==/UserScript==
(function () {
  'use strict';
  const blPda = typeof PDA_storage !== 'undefined' ? PDA_storage : window.PDA_storage;
  let blSaving=false;
  function blFlushMail() {
    return new Promise((resolve,reject)=>{
      const id=crypto.randomUUID(),channel='bl-mail-flushed-'+id;
      const done=event=>{
        clearTimeout(timer);
        document.removeEventListener(channel,done);
        if (event?.detail==='ok') resolve();
        else reject(new Error(event?.detail || 'Manager did not confirm native storage. Enable Manager 1.9.48 and reload.'));
      };
      const timer=setTimeout(()=>done(null),15000);
      document.addEventListener(channel,done);
      document.dispatchEvent(new CustomEvent('bl-mail-flush-v1',{detail:id}));
    });
  }
  const blChecked=new Set();
  async function blSavePda(key,readHistory,receipt) {
    if (blSaving) throw new Error('Waiting for native receipt storage.');
    blSaving=true;
    const slot='bl-unconfirmed-storage-v1:'+key;
    try {
      let pending=await blPda.get(slot,null);
      if (!pending && typeof GM_getValue==='function') pending=GM_getValue(slot,null);
      if (pending) {
        const previous=JSON.parse(pending);
        await reconcile(previous);
        if (receipt && previous.recipient_id===receipt.recipient_id && previous.assignment_key===receipt.assignment_key) receipt=null;
      }
      if (receipt) {
        const raw=JSON.stringify(receipt);
        await blPda.set(slot,raw);
        if (await blPda.get(slot,null)!==raw) throw new Error('PDA did not verify the receipt backup.');
        await reconcile(receipt);
      }
      blChecked.add(key);
    } catch (error) {
      blChecked.delete(key);
      throw error;
    } finally { blSaving=false; }

    async function reconcile(row) {
      const h=readHistory();
      if (key!=='black-ledger-oc-pm-shared-v1:'+h.viewerId+':'+h.factionId) throw new Error('Mail account changed.');
      const id=row.recipient_id,old=h.members[id];
      if (!old || old.sentAt<row.sent_at) {
        h.members[id]={key:row.assignment_key,sentAt:row.sent_at,eventId:row.event_id};
        h.pending[id]=row;
        blStorageSet(key,JSON.stringify(h));
      } else if (old.sentAt===row.sent_at && old.eventId!==row.event_id) {
        throw new Error('Conflicting sent assignments. Check Torn before continuing.');
      }
      await blFlushMail();
      await blPda.delete(slot);
      try { localStorage.removeItem(slot); } catch (_) {}
    }
  }

  // Shared, device-local membership contract. Never infer departures from OC slots.
  // Recover space from expired drafts, finished messages and replaceable caches.
  // Only these records belong to the shared mail workflow.
  function blMailKey(key) {
    return key === 'black-ledger-oc-newsletter-draft-v1' || key === 'black-ledger-oc-pm-queue-v1' ||
      /^black-ledger-(?:oc-pm-shared|message-claim|spawn-review|invitation-decisions)-v1:[1-9]\d*:[1-9]\d*(?::request|:status)?$/.test(key);
  }
  // Use a string payload across isolated userscript worlds (including Firefox).
  // Never create a second, stale local queue if Manager is missing.
  function blMailRequest(key,op,value) {
    const id=crypto.randomUUID(), channel='bl-mail-reply-'+id;
    let reply;
    const receive=event=>{reply=JSON.parse(event.detail);};
    document.addEventListener(channel,receive);
    try {
      document.dispatchEvent(new CustomEvent('bl-mail-store-v1',{detail:JSON.stringify({id,key,op,value})}));
    } finally { document.removeEventListener(channel,receive); }
    if (!reply) throw new Error('Enable OC Manager 1.9.47 or later and reload this page. Mail storage is unavailable.');
    if (reply.error) throw new Error(reply.error);
    if (op==='set' && reply.ok!==true) throw new Error('Manager did not confirm mail storage.');
    return reply.raw;
  }

  // Keep one unacknowledged send per sender/faction. A new send must
  // reconcile this record first. Never replay a click or send a message.
  function blReceiptBackup(key,receipt) {
    if (typeof GM_getValue!=='function' || typeof GM_setValue!=='function') return null;
    const slot='bl-unconfirmed-storage-v1:'+key;
    if (receipt===undefined) return JSON.parse(GM_getValue(slot,'') || 'null');
    const raw=receipt ? JSON.stringify(receipt) : '';
    GM_setValue(slot,raw);
    if (GM_getValue(slot,null)!==raw) throw new Error('Helper could not verify its native receipt backup. Check PDA storage.');
  }
  function blRecoverReceipt(key,h) {
    if (typeof blPda!=='undefined' && blPda) return;
    const receipt=blReceiptBackup(key);
    if (!receipt) return;
    const id=receipt.recipient_id, old=h.members[id];
    if (!old || old.sentAt<receipt.sent_at) {
      h.members[id]={key:receipt.assignment_key,sentAt:receipt.sent_at,eventId:receipt.event_id};
      h.pending[id]=receipt;
      blStorageSet(key,JSON.stringify(h));
    } else if (old.sentAt===receipt.sent_at && old.eventId!==receipt.event_id) {
      throw new Error('Conflicting sent assignments. Check Torn before continuing.');
    }
    blReceiptBackup(key,null);
  }

  function blSessionKey(key) {
    return key === 'black-ledger-oc-newsletter-draft-v1' || key === 'black-ledger-oc-pm-queue-v1' || /^black-ledger-oc-pm-shared-v1:[1-9]\d*:[1-9]\d*:(request|status)$/.test(key);
  }
  function blSessionStored(key) {
    try { return blSessionKey(key) && sessionStorage.getItem('bl-mail-fallback:'+key)!==null; } catch (_) { return false; }
  }
  function blStorageGet(key) {
    if (typeof blMailKey==='function' && blMailKey(key)) return blMailRequest(key,'get');
    if (blSessionKey(key)) {
      try { const value=sessionStorage.getItem('bl-mail-fallback:'+key); if(value!==null)return value; } catch (_) {}
    }
    const raw = localStorage.getItem(key);
    if (raw?.startsWith('{"blReceipts":2,') && /^black-ledger-oc-pm-shared-v1:[1-9]\d*:[1-9]\d*$/.test(key))
      return blExpandHistory(raw);
    return raw;
  }

  // Shared with the other mail script. Older readers reject this envelope
  // because it has no top-level version, rather than treating it as empty.
  function blExpandHistory(raw) {
    const {meta, rows, pending} = JSON.parse(raw);
    const members = {};
    for (const [id, key, sentAt, eventId, queued] of rows) {
      if (!/^[1-9]\d*$/.test(id) || members[id] || typeof key !== 'string' ||
          !Number.isSafeInteger(sentAt) || typeof eventId !== 'string')
        throw new Error('Message history is unreadable.');
      members[id] = {key, sentAt, eventId};
      if (queued) pending[id] = {recipient_id:id, assignment_key:key, sent_at:sentAt, event_id:eventId};
    }
    return JSON.stringify({...meta, members, pending});
  }
  function blStorageRemove(key) {
    if(blSessionKey(key))try{sessionStorage.removeItem('bl-mail-fallback:'+key);}catch(_){}
    localStorage.removeItem(key);
  }

  function blCompactMessageItem(item) {
    if (item.status === 'sent' && item.receiptSaved !== true) return item;
    if (!['sent', 'skipped', 'deferred'].includes(item.status)) return item;
    const {id, name, status, receiptSaved} = item;
    return {id, name, status, receiptSaved};
  }

  function blReclaimMessageStorage(exclude, now = Date.now()) {
    const draftKey = 'black-ledger-oc-newsletter-draft-v1';
    const queueKey = 'black-ledger-oc-pm-queue-v1';
    const expired = row => Number.isFinite(row?.createdAt) && row.createdAt > 0 &&
      now > Math.min(row.createdAt + 3600000, Number(row.expiresAt || Infinity));
    let reclaimed = false;
    for (const store of [localStorage, typeof sessionStorage === 'undefined' ? null : sessionStorage]) {
      if (!store) continue;
      const prefix = store === localStorage ? '' : 'bl-mail-fallback:';
      try {
        const draft = JSON.parse(store.getItem(prefix + draftKey));
        if (exclude !== draftKey && expired(draft)) {
          store.removeItem(prefix + draftKey);
          reclaimed ||= store === localStorage;
        }
      } catch (_) {}
      if (exclude === queueKey) continue;
      try {
        const raw = store.getItem(prefix + queueKey), queue = JSON.parse(raw);
        if (!Array.isArray(queue?.items) || queue.sendAttempt) continue;
        const legacySent = queue.items.some(item => item.status === 'sent' && item.receiptSaved !== true);
        if (expired(queue) && !legacySent) {
          store.removeItem(prefix + queueKey);
          reclaimed ||= store === localStorage;
          continue;
        }
        const compact = JSON.stringify({...queue, items:queue.items.map(blCompactMessageItem)});
        if (compact.length < raw.length) {
          store.setItem(prefix + queueKey, compact);
          reclaimed ||= store === localStorage;
        }
      } catch (_) {}
    }
    return reclaimed;
  }

  function blStorageSet(key, value) {
    if (typeof blMailKey==='function' && blMailKey(key)) return blMailRequest(key,'set',value);
    if(blSessionKey(key)) {
      try { if(sessionStorage.getItem('bl-mail-fallback:'+key)!==null) { sessionStorage.setItem('bl-mail-fallback:'+key,value);return; } } catch (_) {}
    }
    const quota = error => error && (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED' || error.code === 22 || error.code === 1014);
    const saveLocal = () => {
      localStorage.setItem(key, value);
      if (blSessionKey(key))try{sessionStorage.removeItem('bl-mail-fallback:'+key);}catch(_){}
    };
    try { saveLocal(); return; }
    catch (error) { if (!quota(error)) throw error; }
    // On quota pressure, store identical pending receipts only once. Verify
    // the complete round trip before atomically replacing the previous value.
    const historyKey = /^black-ledger-oc-pm-shared-v1:[1-9]\d*:[1-9]\d*$/.test(key);
    if (historyKey) {
      let packed;
      try {
        const {members, pending, ...meta} = JSON.parse(value);
        if (meta.version === 1 && members && pending) {
          const original = JSON.stringify({...meta, members, pending});
          const rows = Object.entries(members).map(([id, row]) => {
            const {key, sentAt, eventId} = row;
            const tuple = [id, key, sentAt, eventId];
            const receipt = {recipient_id:id, assignment_key:key, sent_at:sentAt, event_id:eventId};
            if (JSON.stringify(pending[id]) === JSON.stringify(receipt)) {
              tuple.push(1);
              delete pending[id];
            }
            return tuple;
          });
          const candidate = JSON.stringify({blReceipts:2, meta, rows, pending});
          if (candidate.length < value.length && blExpandHistory(candidate) === original) packed = candidate;
        }
      } catch (_) {} // Unknown formats use the existing recovery path.
      if (packed) {
        try { localStorage.setItem(key, packed); return; }
        catch (error) { if (!quota(error)) throw error; }
        value = packed;
      }
    }
    if (blReclaimMessageStorage(key)) {
      try { saveLocal(); return; }
      catch (error) { if (!quota(error)) throw error; }
    }
    const caches = [];
    for (let i=0; i<localStorage.length; i++) {
      const candidate=localStorage.key(i);
      if (candidate !== key && (/^black-ledger-planner-snapshot-v1:[1-9]\d*$/.test(candidate) || candidate === 'oc_smart_targets_weights_cache_v2' || /^black-ledger-planning-items-v1:[1-9]\d*:[1-9]\d*$/.test(candidate)))
        caches.push(candidate);
    }
    caches.sort((a,b)=>(localStorage.getItem(b) || '').length-(localStorage.getItem(a) || '').length);
    for (const cache of caches) {
      localStorage.removeItem(cache);
      try { saveLocal(); return; }
      catch (error) { if (!quota(error)) throw error; }
    }
    if (/^black-ledger-oc-pm-shared-v1:[1-9]\d*:[1-9]\d*$/.test(key)) {
      const draftKey = 'black-ledger-oc-newsletter-draft-v1', fallbackKey = 'bl-mail-fallback:' + draftKey;
      const raw = localStorage.getItem(draftKey);
      let moved = false;
      try {
        const draft = JSON.parse(raw), fallback = sessionStorage.getItem(fallbackKey);
        if (draft && key === 'black-ledger-oc-pm-shared-v1:' + draft.viewerId + ':' + draft.factionId &&
            (fallback === null || fallback === raw) && Array.isArray(draft.recipients)) {
          sessionStorage.setItem(fallbackKey, raw);
          if (sessionStorage.getItem(fallbackKey) !== raw) throw new Error('Draft backup failed.');
          localStorage.removeItem(draftKey);
          moved = true;
        }
      } catch (_) {}
      if (moved) {
        try { saveLocal(); return; }
        catch (error) {
          try {
            localStorage.setItem(draftKey, raw);
            sessionStorage.removeItem(fallbackKey);
          } catch (_) {} // Keep the tab copy if restoring local storage fails.
          if (!quota(error)) throw error;
        }
      }
    }
    if(blSessionKey(key)) {
      try { sessionStorage.setItem('bl-mail-fallback:'+key,value);return; } catch (_) {}
    }
    const record = key==='black-ledger-oc-pm-queue-v1' ? 'the private-message queue' :
      key.endsWith(':request') ? 'the message sync request' : 'sent message history';
    throw new Error('Torn browser storage is full. Could not save '+record+'. Existing OC data and sent history were kept.');
  }

  function blViewer() {
    try { return String(JSON.parse(document.getElementById('torn-user')?.value || 'null')?.id || ''); }
    catch (_) { return ''; }
  }
  function blRoster() {
    try {
      const raw=blStorageGet('black-ledger-verified-roster-v1');
      if (!raw) return null;
      const r=JSON.parse(raw);
      if (r.version!==1 || r.ready!==true || r.viewerId!==blViewer() ||
          !/^[1-9]\d*$/.test(r.factionId) || !Array.isArray(r.memberIds) || !r.memberIds.length ||
          r.memberIds.some(id=>typeof id!=='string' || !/^[1-9]\d*$/.test(id)) ||
          new Set(r.memberIds).size!==r.memberIds.length || !r.memberIds.includes(r.viewerId) ||
          !Number.isFinite(r.checkedAt) || r.checkedAt>Date.now()+60000) return false;
      return r;
    } catch (_) { return false; }
  }
  function blAllowed(id) {
    const r=blRoster();
    return r===null ? true : !!r && r.memberIds.includes(String(id));
  }
  function blRequireRoster() {
    const r=blRoster();
    if (!r || Date.now()-r.checkedAt>15*60000)
      throw new Error('Verify faction members first: complete the Manager two-page roster check or optional membership API check (within 15 minutes).');
    return r;
  }
  function blFilterMap(value, r) {
    const out={};
    for (const [key,row] of Object.entries(value || {})) {
      const id=String(row?.user_id || key.split('|')[0]);
      if (r.memberIds.includes(id)) out[key]=row;
    }
    return out;
  }
  function blFilterStore(key,value, roster) {
    const r=roster===undefined?blRoster():roster;
    if (r===null || !value || typeof value!=='object') return value;
    const scope=r || {memberIds:[]};
    if (['hf-cached-local-oc-data','black-ledger-cpr-member-names-v1','black-ledger-cpr-last-seen-v1',
      'black-ledger-cpr-latest-observations-v1','black-ledger-cpr-sync-queue-v1','black-ledger-cpr-sync-fingerprints-v1'].includes(key))
      return blFilterMap(value,scope);
    if (key==='black-ledger-oc-manager-meta-v2') return {...value,names:blFilterMap(value.names,scope),seen:blFilterMap(value.seen,scope)};
    if (key==='black-ledger-oc-pm-history-v1') return {...value,members:blFilterMap(value.members,scope)};
    if (key==='black-ledger-active-roster-v1') return {...value,member_ids:scope.memberIds.slice(),member_count:scope.memberIds.length};
    if (key==='black-ledger-oc-newsletter-draft-v1') {
      if (!Array.isArray(value.recipients) || value.recipients.some(x=>!scope.memberIds.includes(String(x.id)))) return null;
      return value;
    }
    if (key==='black-ledger-oc-pm-queue-v1') {
      if (!Array.isArray(value.items)) return null;
      const items=value.items.filter(x=>scope.memberIds.includes(String(x.id)));
      const activeId=items.some(x=>String(x.id)===String(value.activeId))?value.activeId:null;
      return {...value,items,activeId,workflowActive:!!activeId && !!value.workflowActive};
    }
    return value;
  }
  function blForWrite(key,value) {
    if(blRoster()===false)throw new Error('Membership scope is not verified for this account. Storage left unchanged.');
    return blFilterStore(key,value);
  }
  function blCleanLocal(r, reset) {
    const keys=['hf-cached-local-oc-data','black-ledger-cpr-member-names-v1','black-ledger-cpr-last-seen-v1',
      'black-ledger-cpr-latest-observations-v1','black-ledger-cpr-sync-queue-v1','black-ledger-cpr-sync-fingerprints-v1',
      'black-ledger-oc-manager-meta-v2','black-ledger-active-roster-v1','black-ledger-oc-pm-history-v1',
      'black-ledger-oc-newsletter-draft-v1','black-ledger-oc-pm-queue-v1','black-ledger-cpr-sync-last-result-v1'];
    for (const key of keys) {
      const raw=blStorageGet(key); if (!raw) continue;
      if (reset || key==='black-ledger-cpr-sync-last-result-v1') { blStorageRemove(key); continue; }
      let value;
      try { value=JSON.parse(raw); } catch (_) { blStorageRemove(key); continue; }
      const clean=blFilterStore(key,value,r);
      if (clean===null) blStorageRemove(key);
      else if (JSON.stringify(clean)!==raw) blStorageSet(key,JSON.stringify(clean));
    }
  }

  function pmLaunchStamp() {
    var match = String(location.hash || '').match(/&blpm=(\d+)(?:&|$)/);
    return match ? Number(match[1]) : null;
  }

  // Quiet during normal startup; keep actionable failures visible.
  function startupStatus(text) {
    if(!document.body || !['/factions.php','/organizedcrimes.php','/messages.php'].includes(location.pathname))return;
    var marker=document.getElementById('black-ledger-pm-diagnostic');
    if(!marker){marker=document.createElement('div');marker.id='black-ledger-pm-diagnostic';marker.style.cssText='position:fixed;left:8px;right:8px;bottom:90px;z-index:2147483647;background:#542a20;color:white;border:1px solid #ffb875;padding:9px;font:14px sans-serif';document.body.appendChild(marker);}
    marker.textContent='OC Message Helper: '+text;
  }
  function boot() {
    if (!document.body) { setTimeout(boot,250); return; }
    try {
      (function () {
        'use strict';
        var draftKey = 'black-ledger-oc-newsletter-draft-v1';
        var queueKey = 'black-ledger-oc-pm-queue-v1';
        var historyKey = 'black-ledger-oc-pm-history-v1';
        var panelId = 'black-ledger-oc-message-panel';
        var launcherId = 'black-ledger-oc-message-launcher';
        var maxAge = 3600000;
        var filledId = null;
        var sendError = '';
        var sendTimeout = 45000;
        var pmRecipient = null, pmInbox = false, lastUrl = '', renderedSig = '', preparationError = '', preparationBusy = false, preparationStage = '', toolbarActionBusy = false;
        var buttonCss = 'background:#245679;color:#fff;-webkit-text-fill-color:#fff;border:1px solid #72caff;border-radius:6px;padding:8px 12px;margin:0;min-height:44px;font:bold 13px sans-serif';
        function read(key) { var raw = blStorageGet(key); return raw ? blFilterStore(key,JSON.parse(raw)) : null; }
        function write(q) {
          var filtered = blForWrite(queueKey,q);
          filtered.items = filtered.items.map(blCompactMessageItem);
          blStorageSet(queueKey, JSON.stringify(filtered));
          document.dispatchEvent(new Event('black-ledger-workspace-dirty'));
        }
        function fresh(d) { return d && Number(d.createdAt) > 0 && Date.now() - Number(d.createdAt) <= maxAge && Date.now() <= Number(d.expiresAt || Number(d.createdAt) + maxAge); }
        function getDraft() { var d = read(draftKey); return fresh(d) && Array.isArray(d.recipients) && d.recipients.length && d.text ? d : null; }
        function getQueue() { var q = read(queueKey); return fresh(q) && Array.isArray(q.items) ? q : null; }
        function ocUrl(id) { return 'https://www.torn.com/factions.php?step=your&type=12#/tab=crimes&crimeId=' + id; }
        function heading(line) { return String(line).match(/^\s*LEVEL\s+(\d+)\s+[\u2014-]\s+(.+?)\s+\(#(\d+)\)\s*$/i); }
        function sharedHistoryKey() {
          var r=blRequireRoster();
          return 'black-ledger-oc-pm-shared-v1:'+r.viewerId+':'+r.factionId;
        }
        function historyRead() {
          var r=blRequireRoster(),raw=blStorageGet(sharedHistoryKey());
          var h=raw?JSON.parse(raw):{version:1,viewerId:r.viewerId,factionId:r.factionId,members:{},pending:{}};
          if(h.version!==1 || h.viewerId!==r.viewerId || h.factionId!==r.factionId || !h.members || !h.pending)
            throw new Error('Message history is unreadable. Nothing changed.');
          if (typeof blRecoverReceipt==='function') blRecoverReceipt(sharedHistoryKey(),h);
          return h;
        }
        function historySyncStatus() {
          try{var status=JSON.parse(blStorageGet(sharedHistoryKey()+':status') || 'null');
            if(Object.keys(historyRead().pending).length && (!status || status.ok))return Object.assign({},status,{ok:false,message:'Sent locally; awaiting upload to your other devices.'});
            return status;
          }catch(_){return null;}
        }
        async function refreshMessageHistory() {
          var r=blRequireRoster(),key=sharedHistoryKey(),id=crypto.randomUUID();
          blStorageSet(key+':request',JSON.stringify({id:id,at:Date.now(),viewerId:r.viewerId,factionId:r.factionId}));
          for(var i=0;i<900;i++) {
            await new Promise(function(resolve){setTimeout(resolve,100);});
            if(key!==sharedHistoryKey())throw new Error('Account or faction changed. Prepare messages again.');
            var status=historySyncStatus();
            if(status && status.requestId===id && status.message!=='Syncing sent assignments…') {
              if(!status.ok)throw new Error(status.message+' Sending paused until sync succeeds.');
              return;
            }
          }
          throw new Error('Message sync did not respond. Install Manager v1.8.50 and configure shared CPR Manager access on this device.');
        }
        function requireSyncedAssignment(item) {
          var status=historySyncStatus();
          if(!status || !status.ok || Date.now()-status.at>15000)
            throw new Error('Refresh sent history with the helper Send button before sending.');
          var history=historyRead(),r=blRequireRoster();
          var previous=history.members[item.id];
          if(previous && previous.key===itemKey(item))
            throw new Error('This assignment was already sent on one of your devices. Prepare or refresh the queue to skip it.');
          var decisions=read('black-ledger-invitation-decisions-v1:'+r.viewerId+':'+r.factionId) || {};
          var wanted=JSON.parse(itemKey(item) || '[]');
          for(var id of Object.keys(history.members)){
            if(String(id)===String(item.id))continue;
            var row=history.members[id],decision=decisions[id];
            if(decision?.mode==='release' && decision.fingerprint===JSON.stringify([row.key,row.sentAt]))continue;
            var keys;try{keys=JSON.parse(row.key);}catch(_){throw new Error('Sent role history is unreadable. Review invitations in Manager before sending.');}
            if(!Array.isArray(keys))throw new Error('Sent role history is unreadable. Review invitations in Manager before sending.');
            if(keys.some(function(key){return wanted.indexOf(key)>=0;}))throw new Error('This OC role already has a sent invitation for member '+id+'. Review and release that invitation in Manager before assigning someone else.');
          }
        }
        function assignmentKey(assignments) {
          var keys = assignments.map(function (p) {
            if (!/^\d+$/.test(String(p.crimeId)) || !String(p.role || '').trim()) throw new Error('Cannot identify an assignment.');
            return JSON.stringify([String(p.crimeId),String(p.role).trim().replace(/\s+/g,' ').toLowerCase()]);
          });
          keys = keys.filter(function (key,index) { return keys.indexOf(key) === index; }).sort();
          return keys.length ? JSON.stringify(keys) : null;
        }
        function itemKey(item) {
          if (Array.isArray(item.assignments) && item.assignments.length) return assignmentKey(item.assignments);
          var placements = [], current = null;
          String(item.text || '').split('\n').forEach(function (line) {
            var h = heading(line), r = line.match(/^Your role:\s*(.+)$/i);
            if (h) current = h[3];
            if (r && current) { placements.push({crimeId:current,role:r[1]}); current = null; }
          });
          return assignmentKey(placements);
        }
        function recordSent(item,at) {
          blRequireRoster();
          if(!blAllowed(item.id))throw new Error('This member is no longer in the verified roster.');
          var key=itemKey(item);
          if(!key)throw new Error('Cannot save assignment history for '+item.name);
          const storageKey=sharedHistoryKey(),id=String(item.id),eventId=crypto.randomUUID();
          const receipt={recipient_id:id,assignment_key:key,sent_at:at,event_id:eventId};
          if (typeof blPda!=='undefined' && blPda) return blSavePda(storageKey,historyRead,receipt);
          if (typeof blReceiptBackup==='function' && typeof GM_getValue==='function' && typeof GM_setValue==='function') {
            // Journal before even reading Manager. If its script is interrupted
            // after Torn confirms, the same event ID is retried on next load.
            const previous=blReceiptBackup(storageKey);
            if (previous) {
              historyRead();
              if (previous.recipient_id===id && previous.assignment_key===key) return;
            }
            let saved=false;
            try { blReceiptBackup(storageKey,receipt); saved=true; }
            catch (_) { /* Still try the independent Manager store after a confirmed send. */ }
            if (saved) {
              historyRead(); // Reconcile and clear only after Manager acknowledges.
              return;
            }
          }
          const h=historyRead();
          h.members[id]={key:key,sentAt:at,eventId:eventId};
          h.pending[id]=receipt;
          blStorageSet(storageKey,JSON.stringify(h));
        }
        function importSentQueue() {
          // Only migrate receipts whose queue explicitly identifies this sender/faction.
          var r=blRequireRoster(),q=read(queueKey),h=historyRead(),changed=false;
          if(!q || q.viewerId!==r.viewerId || q.factionId!==r.factionId || !Array.isArray(q.items))return;
          var settled = [];
          q.items.forEach(function(item){
            if(item.status!=='sent' || item.receiptSaved || !blAllowed(item.id))return;
            var at=Number(item.markedAt || q.createdAt),key=itemKey(item),old=h.members[String(item.id)];
            if(key && at>0 && at<=Date.now()+60000 && (!old || at>Number(old.sentAt))) {
              var eventId=crypto.randomUUID();
              h.members[String(item.id)]={key:key,sentAt:at,eventId:eventId};
              h.pending[String(item.id)]={recipient_id:String(item.id),assignment_key:key,sent_at:at,event_id:eventId};
              changed=true;
            }
            if (key && at>0 && at<=Date.now()+60000 && h.members[String(item.id)]?.sentAt>=at)
              settled.push(item);
          });
          if(changed)blStorageSet(sharedHistoryKey(),JSON.stringify(h));
          if (!q.sendAttempt && settled.length) {
            settled.forEach(function(item){item.receiptSaved=true;});
            write(q);
          }
        }
        function newerDraft(q,d) { return d && Number(d.createdAt) !== Number(q.draftCreatedAt); }
        function checkSpawnReview(d) {
          var r=blRequireRoster(),status=read('black-ledger-spawn-review-v1:'+r.viewerId+':'+r.factionId);
          if(!status && !d.spawnReviewSignature)return; // Older Manager compatibility.
          if(!status || status.viewerId!==r.viewerId || status.factionId!==r.factionId || !status.approved || Date.now()>=status.expiresAt || !d.spawnReviewSignature || status.signature!==d.spawnReviewSignature)
            throw new Error('Spawn review expired or the OC plan changed. Return to Manager, rescan, review spawning and prepare fresh messages.');
        }
        function checkDraft(q) {
          var r=blRequireRoster();
          if(q && (q.viewerId!==r.viewerId || q.factionId!==r.factionId || q.items.some(function(i){return !blAllowed(i.id);})))throw new Error("Membership changed. Prepare a new queue in Manager.");
          if (!q || !fresh(q)) throw new Error('Queue expired. Prepare fresh assignments.');
          checkSpawnReview(q);
          if (newerDraft(q,getDraft())) throw new Error('New assignments are ready. Tap Refresh queue first.');
        }
        function buildQueue(d) {
          var r=blRequireRoster();
          if(!d || d.viewerId!==r.viewerId || d.factionId!==r.factionId || d.recipients.some(function(i){return !blAllowed(i.id);}))throw new Error("Prepare a verified draft in the updated Manager.");
          if (!fresh(d)) throw new Error('Assignment draft expired. Prepare a fresh draft in OC Manager.');
          checkSpawnReview(d);
          importSentQueue();
          var history = historyRead();
          var byId = {}, placements = {}, order = [];
          d.recipients.forEach(function (r) {
            var id = String(r.id), name = String(r.name || '').trim();
            if (!/^\d+$/.test(id) || !name) throw new Error('A draft recipient has an invalid ID or name.');
            if (byId[id] && byId[id] !== name) throw new Error('Conflicting recipient names for ID ' + id);
            if (!byId[id]) order.push(id);
            byId[id] = name; placements[id] = [];
          });
          var current = null;
          String(d.text).replace(/\r\n?/g, '\n').split('\n').forEach(function (line) {
            var h = heading(line);
            if (h) { current = {level:h[1],crime:h[2],id:h[3]}; return; }
            if (/^\s*LEVEL\s+/i.test(line)) { current = null; return; }
            var row = line.match(/^\s*[\u2022*-]\s+(.+?)\s+\[(\d+)\]\s+[\u2014-]\s+(.+?)\s*$/);
            if (!row) return;
            if (!current) throw new Error('An assignment has no recognised OC ID. Prepare a fresh draft.');
            if (!byId[row[2]] || byId[row[2]] !== row[1].trim()) throw new Error('Assignment and recipient list disagree for ' + row[2]);
            var assignment = {level:current.level,crime:current.crime,crimeId:current.id,role:row[3]};
            var duplicate = placements[row[2]].some(function (p) { return p.crimeId === assignment.crimeId && p.role === assignment.role; });
            if (!duplicate) placements[row[2]].push(assignment);
          });
          var items = order.map(function (id) {
            if (!placements[id].length) throw new Error('No assignment found for ' + byId[id] + ' [' + id + '].');
            var key = assignmentKey(placements[id]), previous = history.members[id];
            var unchanged = previous && previous.key === key, updated = previous && !unchanged;
            var future = d.messageScope === 'future';
            var lines = ['Hi ' + byId[id] + ','];
            if (updated) lines.push('', 'UPDATED ASSIGNMENT: This replaces my previous OC assignment message.');
            if (future) lines.push('', 'FUTURE ASSIGNMENT: This is your next assignment. Wait until your current OC is complete before joining.');
            lines.push('', 'Your ' + (updated ? 'updated ' : '') + 'Black Ledger OC assignment' + (placements[id].length > 1 ? 's:' : ':'));
            placements[id].forEach(function (p) {
              lines.push('', 'LEVEL ' + p.level + ' \u2014 ' + p.crime + ' (#' + p.crimeId + ')', 'Your role: ' + p.role);
            });
            if (!future) lines.push('', 'Please join the assigned OC/role when available.');
            lines.push('', 'Thanks!');
            return {id:id,name:byId[id],title:'Black Ledger \u2014 ' + (updated ? (future ? 'Updated future OC assignment' : 'Updated OC assignment') : (future ? 'Future OC assignment' : 'Your OC assignment')),text:lines.join('\n'),assignments:placements[id],assignmentKey:key,updated:!!updated,status:unchanged ? 'skipped' : 'pending'};
          });
          return {version:2,viewerId:r.viewerId,factionId:r.factionId,createdAt:Date.now(),expiresAt:Math.min(Number(d.expiresAt || Number(d.createdAt) + maxAge),Number(d.createdAt) + maxAge),draftCreatedAt:d.createdAt,spawnReviewSignature:d.spawnReviewSignature,items:items,activeId:null,openedAt:null};
        }
        function currentItem(q) { return q && q.items.filter(function (item) { return item.id === q.activeId; })[0]; }
        function composeId() { var match = location.hash.match(/(?:[?&])XID=(\d+)(?:&|$)/i); return match ? match[1] : null; }
        function onCompose() { return location.pathname === '/messages.php' && /(?:^#\/?|[&])p=compose(?:&|$)/i.test(location.hash); }
        function setStatus(text) { var el = document.getElementById('bl-pm-status'); if (el) el.textContent = text; }
        function report(error) {
          var text = 'Message Helper: ' + (error.message || String(error)); sendError=text;renderedSig='';setStatus(text);
          var button = document.getElementById(launcherId); if (button) button.textContent = text;
        }
        function element(tag, text) { var el = document.createElement(tag); if (text !== undefined) el.textContent = text; return el; }
        function action(parent, title, handler) {
          var button = element('button',title); button.type = 'button'; button.style.cssText = buttonCss;
          button.onclick = function () {
            if(button.disabled || toolbarActionBusy)return;
            try {
              var result=handler();
              if(result && typeof result.then==='function'){
                toolbarActionBusy=true;renderedSig='';
                if(document.getElementById(panelId))render();
                return Promise.resolve(result).catch(report).finally(function(){
                  toolbarActionBusy=false;renderedSig='';
                  if(document.getElementById(panelId))render();
                });
              }
            } catch (error) { report(error); }
          };
          parent.appendChild(button); return button;
        }
        function openItem(q, item) {
          checkDraft(q);
          q.activeId = item.id; q.openedAt = Date.now(); q.workflowActive = true; write(q);
          if (typeof blPda!=='undefined' && blPda) return blFlushMail().then(navigate).catch(report);
          navigate();
          function navigate(){ location.href = 'https://' + location.hostname + '/messages.php#/p=compose&XID=' + item.id + '&blpm=' + q.openedAt; }
        }
        function openNext(q) {
          checkDraft(q);
          var item = q.items.filter(function (i) { return i.status === 'pending'; })[0];
          if (!item) { setStatus('All members are marked sent by you.'); return; }
          openItem(q,item);
        }
        function all(selector) { return Array.prototype.slice.call(document.querySelectorAll(selector)); }
        function available(el) {
          if (el.closest('#' + panelId)) return false;
          var r = el.getBoundingClientRect(); return r.width > 20 && r.height > 12;
        }
        function tinyFor(editor) {
            var page = typeof unsafeWindow!=='undefined' ? unsafeWindow : window;
            var api = page.tinymce || page.tinyMCE, match = null;
            if (!api) return null;
            if (editor && editor.id && api.get) { var byId = api.get(editor.id); if (byId && byId.getBody) match = byId; }
            if (!match && api.editors) Array.prototype.forEach.call(api.editors, function (ed) {
              if (ed.getBody && ed.getBody() === editor) match = ed;
            });
            return match;
          }
          function editorFind() {
            // Rich editing surfaces take priority over larger backing textareas.
            var fields = all('[contenteditable="true"],[contenteditable="plaintext-only"]');
            var best = null, size = 0;
            fields.forEach(function (el) { var r = el.getBoundingClientRect(); if (available(el) && r.height > 70 && r.width * r.height > size) { best = el; size = r.width * r.height; } });
            if (best) return best;
            var frames = all('iframe');
            frames.forEach(function (frame) {
              if (best || !available(frame)) return;
              try {
                var doc = frame.contentDocument, body = doc && doc.body;
                if (body && (body.isContentEditable || body.getAttribute('contenteditable') === 'true' || doc.designMode === 'on')) best = body;
              } catch (ignored) {}
            });
            if (best) return best;
            var textareas = all('textarea[name="message"],textarea');
            textareas.forEach(function (el) {
              if (best || el.closest('#' + panelId)) return;
              var ed = tinyFor(el), body = ed && ed.getBody();
              if (body) best = body;
            });
            if (best) return best;
            // Do not push plain text into Torn's backing HTML source field.
            return null;
          }
          function subjectFind() {
          return all('input.subject,input[name="subject"],input[placeholder*="Subject"],input[placeholder*="subject"],input[class*="titleField"]').filter(available)[0] || null;
        }
        function setValue(el, value) {
          var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          var desc = Object.getOwnPropertyDescriptor(proto,'value');
          if (desc && desc.set) desc.set.call(el,value); else el.value = value;
          el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true}));
        }
        function bodyNodes(text) {
          var container = element('div');
          String(text).split('\n').forEach(function (line) {
            var row = element('div'), h = heading(line);
            if (h) { var a = element('a',line); a.href = ocUrl(h[3]); a.style.color = '#62c7ff'; a.style.textDecoration = 'underline'; row.appendChild(a); }
            else row.textContent = line || '\u00a0';
            container.appendChild(row);
          });
          return container;
        }
        function fillCurrent() {
          var q = getQueue(), item = currentItem(q);
          checkDraft(q);
          if (!item || item.status !== 'pending') throw new Error('No pending selected member. Open the next PM from the queue.');
          if (!onCompose() || composeId() !== item.id) throw new Error('This compose page does not target ' + item.name + ' [' + item.id + ']. Use Open next PM.');
          var editor = editorFind(), subject = subjectFind();
          if (!editor || !subject) throw new Error('Rich message editor not ready. Wait briefly and tap Fill this PM again. If this persists, tap Page details.');
          var nodes = bodyNodes(item.text);
          if (editor.tagName === 'TEXTAREA') {
            setValue(editor,item.text.split('\n').map(function (line) { var h = heading(line); return h ? line + '\n' + ocUrl(h[3]) : line; }).join('\n'));
          } else {
            var tiny = tinyFor(editor);
            if (tiny) { tiny.setContent(nodes.innerHTML); tiny.fire('change'); tiny.fire('input'); if (tiny.save) tiny.save(); }
            else {
              while (editor.firstChild) editor.removeChild(editor.firstChild);
              while (nodes.firstChild) editor.appendChild(nodes.firstChild);
              editor.dispatchEvent(new Event('input',{bubbles:true})); editor.dispatchEvent(new Event('change',{bubbles:true}));
            }
          }
          setValue(subject,item.title);
          filledId=item.id;
          sendError = ''; renderedSig = ''; render();
        }
        function signature(q,d) { return JSON.stringify([location.href,q,d && d.createdAt]); }
        async function markAndNext(expectedId) {
          var latest = getQueue(), current = currentItem(latest);
          if (!current || current.status !== 'pending' || current.id !== expectedId || (onCompose() && composeId() !== current.id)) throw new Error('Selected member changed or queue expired.');
          var at = Date.now();
          await recordSent(current,at);
          current.status = 'sent'; current.receiptSaved = true; latest.activeId = null; latest.workflowActive = latest.items.some(function (i) { return i.status === 'pending'; }); write(latest);
          if (!newerDraft(latest,getDraft()) && latest.items.some(function (i) { return i.status === 'pending'; })) openNext(latest);
          else { renderedSig = ''; render(); }
        }
        function skipPreviouslySent(expectedId) {
          var q=getQueue(),item=currentItem(q);
          checkDraft(q);
          if(!item || item.id!==expectedId || item.status!=='pending' || !onCompose() || composeId()!==item.id)throw new Error('Open the correct pending recipient before skipping.');
          if(!confirm('Have you already sent this exact OC assignment to '+item.name+' ['+item.id+']?\n\n'+item.text+'\n\nConfirm only after checking the sender and latest assignment in Previous Conversation. An older matching message followed by a different assignment needs an update. This records the current assignment in shared sent history and skips it without sending.'))return;
          checkDraft(getQueue());
          var latest=getQueue(),current=currentItem(latest);
          if(!current || current.id!==expectedId || itemKey(current)!==itemKey(item))throw new Error('Assignment changed. Review again.');
          const saving=recordSent(current,Date.now());
          if (saving) return saving.then(finish);
          finish();
          function finish(){
          current.status='skipped';current.markedAt=Date.now();latest.activeId=null;
          latest.workflowActive=latest.items.some(function(i){return i.status==='pending';});write(latest);
          if(latest.workflowActive)openNext(latest);else{renderedSig='';render();}
          }
        }
        async function rebuild() {
          await refreshMessageHistory();
          var d = getDraft();
          if (!d) throw new Error('Prepare fresh assignments in OC Manager first.');
          write(buildQueue(d)); renderedSig = ''; render();
        }
        function pageDetails() {
          var ed = editorFind();
          setStatus('v1.8 | ' + location.href + '\nEditor: ' + (ed ? ed.tagName + ' #' + (ed.id || '') : 'not found'));
        }
        function nativeSendFind() {
          return all('button,input[type="submit"],input[type="button"],a').filter(function (el) {
            return available(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
              /^send(?: message)?$/i.test(String(el.textContent || el.value || '').trim());
          })[0] || null;
        }
        function successMarkers() {
          // Only Torn's explicit receipt is evidence; route changes alone are not.
          return all('div,p,li').filter(function (el) {
            return !el.closest('#' + panelId) && !el.querySelector('div,p,li') &&
              /^message sent to\s+/i.test(String(el.textContent || '').trim());
          });
        }
        function successFor(item, attempt) {
          return successMarkers().some(function (el) {
            var text=String(el.textContent || '').trim();
            if ((attempt.previousReceipts || []).includes(text)) return false;
            var links=Array.prototype.slice.call(el.querySelectorAll('a[href]'));
            var idMatch=links.some(function (link) {
              return new RegExp('(?:[?&])XID=' + item.id + '(?:&|$)', 'i').test(link.getAttribute('href') || '');
            });
            // PDA may render the receipt without a link, but includes [numeric ID].
            return idMatch || text.includes('[' + item.id + ']');
          });
        }
        function rateLimitWarning() {
          return Array.prototype.some.call(document.querySelectorAll('div,p,li'),function(el){
            return !el.closest('#'+panelId) && /^You can only send a message every 10 seconds\.?$/.test(String(el.textContent || '').trim());
          });
        }
        var conversationReview=null;
        function conversationAssignmentKey(text) {
          var placements=[],pattern=/LEVEL\s+\d+\s+[—-]\s+[^\n]*?\(#(\d+)\)\s*(?:https?:\/\/[^\s]+\s*)?Your role:\s*([^\n]+)/gi,match;
          while((match=pattern.exec(text)))placements.push({crimeId:match[1],role:match[2].trim()});
          return placements.length?assignmentKey(placements):null;
        }
        function conversationWarning(item) {
          if(!item || !onCompose() || composeId()!==item.id)return null;
          var wanted=itemKey(item);if(!wanted)return null;
          var editor=editorFind(),subject=subjectFind(),roots=[];
          document.querySelectorAll('th,h2,h3,h4,div,span').forEach(function(node){
            if(node.children.length>1 || String(node.textContent || '').trim()!=='Previous Conversation')return;
            var root=node.closest('table') || node.parentElement;
            for(var i=0;root && i<4;i++,root=root.parentElement){
              if(root===document.body || root===document.documentElement || root.contains(editor) || root.contains(subject))break;
              if(/Your role:/i.test(root.innerText || root.textContent || '')){if(roots.indexOf(root)<0)roots.push(root);break;}
            }
          });
          var names=[];try{var viewer=JSON.parse(document.getElementById('torn-user')?.value || 'null');[viewer?.name,viewer?.username].forEach(function(n){if(n)names.push(String(n).toLowerCase());});}catch(_){}
          document.querySelectorAll('a[href*="XID="]').forEach(function(a){if(a.getAttribute('href')?.match(/[?&]XID=(\d+)/i)?.[1]===String(blViewer())){var n=String(a.textContent || '').trim().toLowerCase();if(n)names.push(n);}});
          var messages=[];
          roots.forEach(function(root){var rows=Array.from(root.querySelectorAll('tr'));if(!rows.length)rows=Array.from(root.children);rows.slice(0,200).forEach(function(row){
            var text=String(row.innerText || row.textContent || '').replace(/\r/g,'').trim(),key=conversationAssignmentKey(text);if(!key)return;
            // Require the greeting for this recipient, never match the compose editor.
            if(text.toLowerCase().indexOf(('Hi '+item.name+',').toLowerCase())<0)return;
            var author=text.match(/^([^\n:]+):/),own=!!author && names.indexOf(author[1].trim().toLowerCase())>=0;
            var d=text.match(/(\d{2}):(\d{2}):(\d{2})\s+(\d{2})\/(\d{2})\/(\d{2,4})\s*$/),time=d?Date.UTC(Number(d[6])+(d[6].length===2?2000:0),Number(d[5])-1,Number(d[4]),Number(d[1]),Number(d[2]),Number(d[3])):null;
            messages.push({key:key,own:own,time:time,text:text});
          });});
          var datedOwn=messages.filter(function(m){return m.own && m.time!==null;}).sort(function(a,b){return b.time-a.time;});
          if(datedOwn.length){var latest=datedOwn[0];if(latest.key!==wanted)return null;return {fingerprint:item.id+'|'+wanted+'|'+latest.text,message:'Matching latest outgoing assignment is visible in Previous Conversation. Check it before sending again.'};}
          var match=messages.find(function(m){return m.key===wanted;});
          return match?{fingerprint:item.id+'|'+wanted+'|'+match.text,message:'Possible duplicate assignment in Previous Conversation. Check sender and date before sending.'}:null;
        }
        function reviewConversationSend() {
          var q=getQueue(),item=currentItem(q);checkDraft(q);
          var warning=conversationWarning(item);if(!warning)return;
          if(!confirm(warning.message+'\n\nSend this assignment again anyway? No message is sent by this confirmation.'))return;
          conversationReview=warning.fingerprint;sendError='';renderedSig='';render();
        }

        function armSend(q, item) {
          checkDraft(q);
          if (!item || item.status !== 'pending' || !onCompose() || composeId() !== item.id || filledId !== item.id)
            throw new Error('Fill and review this recipient\u2019s message first.');
          requireSyncedAssignment(item);
          var warning=typeof conversationWarning==='function'?conversationWarning(item):null;
          if(warning && conversationReview!==warning.fingerprint)throw new Error(warning.message+' Use Already sent—record and skip, or review explicitly before sending again.');
          if (q.sendAttempt && Date.now()-q.sendAttempt.at < sendTimeout)
            throw new Error('Waiting for Torn to confirm the previous send.');
          if(Number(q.cooldownUntil || 0)>Date.now())throw new Error('Wait for the send countdown to finish.');
          var editor=editorFind(), subject=subjectFind();
          if (!editor || !String(editor.textContent || '').trim() || !subject || !subject.value.trim())
            throw new Error('The message and subject must both contain text.');
          q.sendAttempt={id:item.id,key:itemKey(item),at:Date.now(),previousRateWarning:rateLimitWarning(),previousReceipts:successMarkers().map(function(el){return String(el.textContent || '').trim();})};
          q.cooldownUntil=Date.now()+10000;
          write(q);sendError='';renderedSig='';
        }
        async function claimMessageSend(item) {
          var r=blRequireRoster(),id=crypto.randomUUID(),key='black-ledger-message-claim-v1:'+r.viewerId+':'+r.factionId;
          blStorageSet(key+':request',JSON.stringify({id:id,at:Date.now(),recipient:item.id,assignment:itemKey(item)}));
          document.dispatchEvent(new Event('black-ledger-message-claim'));
          for(var i=0;i<300;i++){
            await new Promise(function(resolve){setTimeout(resolve,100);});
            var current=blRequireRoster();if(current.viewerId!==r.viewerId || current.factionId!==r.factionId)throw new Error('Account changed during send check.');
            var raw=blStorageGet(key+':status'),status=raw?JSON.parse(raw):null;
            if(status?.id===id){if(!status.ok)throw new Error(status.message);return;}
          }
          throw new Error('Cross-device send check timed out. Install Manager v1.8.50 on this device and retry after checking Torn.');
        }
        async function sendCurrent() {
          setStatus('Syncing Manager and messages across your devices…');
          if (typeof blPda!=='undefined' && blPda) await blSavePda(sharedHistoryKey(),historyRead);
          await refreshMessageHistory();
          var q=getQueue(),item=currentItem(q),button=nativeSendFind();
          if (!button) throw new Error('Torn Send is not ready. Wait briefly and try again.');
          if(!item)throw new Error('No pending assignment is selected.');
          var expectedId=item.id,expectedKey=itemKey(item);
          await claimMessageSend(item);
          q=getQueue();item=currentItem(q);
          if(!item || item.id!==expectedId || itemKey(item)!==expectedKey)throw new Error('Assignment changed during cross-device send check. Review again.');
          // Torn may remount compose controls while sync/claim requests are in flight.
          button=nativeSendFind();
          if(!button || button.isConnected===false)throw new Error('Torn Send is not ready. Your message has not been sent.');
          armSend(q,item);
          if (typeof blPda!=='undefined' && blPda) await blFlushMail();
          // Trigger Torn's normal form workflow; never call a messaging API.
          button.click(); render();
        }
        function confirmSend() {
          var q=getQueue(),item=currentItem(q),attempt=q && q.sendAttempt;
          if (!attempt || !item || item.status!=='pending' || attempt.id!==item.id || attempt.key!==itemKey(item))return;
          checkDraft(q);
          if (!attempt.previousRateWarning && rateLimitWarning() && !successFor(item,attempt)) {
            delete q.sendAttempt;q.cooldownUntil=Date.now()+10000;write(q);
            sendError='';renderedSig='';return;
          }
          if (Date.now()-attempt.at>sendTimeout) {
            delete q.sendAttempt;write(q);sendError='Send not confirmed. Check Torn before trying again.';renderedSig='';return;
          }
          if (!successFor(item,attempt))return;
          const saving=recordSent(item,Date.now());
          if (saving) return saving.then(finish);
          finish();
          function finish(){
          item.status='sent';item.receiptSaved=true;
          delete q.sendAttempt;q.cooldownUntil=Date.now()+10000;write(q);filledId=null;sendError='';renderedSig='';
          }
        }
        function skipCurrent() {
          var q=getQueue(),item=currentItem(q);checkDraft(q);
          if (!item || item.status!=='pending' || q.sendAttempt)throw new Error('Cannot skip while a send is awaiting confirmation.');
          // Skipping does not claim that a message was sent or alter sent history.
          item.status='deferred';q.activeId=null;delete q.sendAttempt;write(q);filledId=null;
          if(q.items.some(function(i){return i.status==='pending';}))openNext(q);
          renderedSig='';render();
        }
        function mountToolbar(panel) {
          // Torn replaces and scrolls its own mail views during Send and Next.
          // Keep the helper outside those views and out of their document flow.
          if(panel.parentElement!==document.body)document.body.appendChild(panel);
        }
        function patchMessageToolbar(old,panel) {
          var children=Array.from(panel.childNodes);
          children.forEach(function(next,index){
            var current=old.childNodes[index];
            if(current && /(?:^| )bl-pm-actions(?: |$)/.test(current.className || '') && current.className===next.className){
              var wanted=Array.from(next.children),keys=new Set(wanted.map(function(b){return b.dataset.action;}));
              Array.from(current.children).forEach(function(b){if(!keys.has(b.dataset.action))b.remove();});
              wanted.forEach(function(button,i){
                var existing=Array.from(current.children).find(function(b){return b.dataset.action===button.dataset.action;});
                if(!existing){current.insertBefore(button,current.children[i] || null);return;}
                // Keep the actual tapped element attached during background redraws.
                if(existing.textContent!==button.textContent)existing.textContent=button.textContent;
                existing.onclick=button.onclick;existing.disabled=button.disabled;
                existing.className=button.className;existing.style.cssText=button.style.cssText;existing.title=button.title;
                if(current.children[i]!==existing)current.insertBefore(existing,current.children[i] || null);
              });
            }else if(current)old.replaceChild(next,current);else old.appendChild(next);
          });
          while(old.childNodes.length>children.length)old.lastChild.remove();
        }

        function render() {
          var q=getQueue(),old=document.getElementById(panelId);
          if(!onPmWorkflow(q)){
            if(old)old.remove();
            renderedSig='';
            return;
          }
          var d=getDraft(),item=currentItem(q);
          var ready=!!(item && item.status==='pending' && onCompose() && composeId()===item.id);
          var sending=!!(q && q.sendAttempt) || toolbarActionBusy,newer=q && newerDraft(q,d);
          var cooldown=Math.max(0,Math.ceil((Number(q && q.cooldownUntil || 0)-Date.now())/1000));
          var syncState=historySyncStatus();
          // Background sync timestamps/request IDs do not change the visible toolbar.
          var syncDisplay=syncState?{ok:syncState.ok,message:syncState.message}:null;
          var sig=signature(q,d)+JSON.stringify([syncDisplay,filledId,!!editorFind(),!!subjectFind(),!!nativeSendFind(),sendError,cooldown]);
          var conversation=typeof conversationWarning==='function'?conversationWarning(item):null;
          sig+='|'+(conversation?.fingerprint || '');
          var duplicateBlocked=!!conversation && conversationReview!==conversation.fingerprint;
          if(old && sig===renderedSig)return;
          renderedSig=sig;
          var panel=element('div');panel.id=panelId;
          // Keep Torn's elevated mail search behind the dock. The startup diagnostic stays above it.
          panel.style.cssText='position:fixed;top:clamp(56px, 14vh, 112px);right:16px;z-index:2147483646;box-sizing:border-box;width:calc(100% - 32px);max-width:650px;height:240px;max-height:45vh;overflow:auto;overflow-anchor:none;scrollbar-gutter:stable;background:#142027;color:#fff;border:1px solid #62c7ff;border-radius:7px;padding:12px;font:13px sans-serif';
          var bar=element('div');bar.style.cssText='display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.4fr);height:32px;align-items:center;gap:8px';
          bar.appendChild(element('strong','OC private messages'));
          var totals=element('span',q?counts(q):'No active queue');totals.style.cssText='text-align:right';bar.appendChild(totals);panel.appendChild(bar);
          var recipient=element('div',item?item.name+(item.updated?' · updated assignment':''):'');recipient.hidden=!item;recipient.style.cssText='color:#72caff;-webkit-text-fill-color:#72caff;margin:6px 0;font-weight:bold;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';panel.appendChild(recipient);
          var toolbarStyle=element('style',`
            #black-ledger-oc-message-panel .bl-pm-actions{display:grid!important;grid-template-columns:repeat(4,minmax(0,1fr))!important;gap:6px!important;margin:0!important}
            #black-ledger-oc-message-panel .bl-pm-tools{grid-template-columns:repeat(3,minmax(0,1fr))!important;margin-top:6px!important}
            #black-ledger-oc-message-panel .bl-pm-actions button{box-sizing:border-box!important;width:100%!important;min-width:0!important;height:44px!important;min-height:44px!important;max-height:44px!important;display:flex!important;align-items:center!important;justify-content:center!important;padding:6px 8px!important;margin:0!important;font:600 12px/1.2 sans-serif!important;white-space:normal!important;overflow-wrap:anywhere!important;touch-action:manipulation!important;color:#fff!important;-webkit-text-fill-color:#fff!important;background:#245679!important;border:1px solid #72caff!important;border-radius:5px!important;text-shadow:none!important;cursor:pointer}
            #black-ledger-oc-message-panel .bl-pm-actions button.bl-pm-send{background:#23683e!important}
            #black-ledger-oc-message-panel .bl-pm-actions button:hover:not(:disabled){background:#326e96!important}
            #black-ledger-oc-message-panel .bl-pm-actions button.bl-pm-send:hover:not(:disabled){background:#2e8050!important}
            #black-ledger-oc-message-panel .bl-pm-actions button:focus-visible{outline:2px solid #ffe39c!important;outline-offset:2px!important}
            #black-ledger-oc-message-panel .bl-pm-actions button:disabled{color:#b7c9d5!important;-webkit-text-fill-color:#b7c9d5!important;background:#263c49!important;border-color:#607c8d!important;opacity:1!important;cursor:default}
            @media(max-width:600px),(pointer:coarse){#black-ledger-oc-message-panel .bl-pm-actions button{height:44px!important;min-height:44px!important;max-height:44px!important;padding:6px!important;font-size:12px!important;max-width:100%!important}}
          `);panel.appendChild(toolbarStyle);
          var primary=element('div');primary.className='bl-pm-actions';panel.appendChild(primary);
          function control(label,handler,enabled){var b=action(primary,label,handler);b.dataset.action=label.replace(/ \(\d+s\)/,'');b.disabled=!enabled;if(!enabled)b.style.opacity='.45';return b;}
          control('Fill message',fillCurrent,ready && !sending && !newer && !!editorFind() && !!subjectFind());
          var send=control(cooldown?'Send ('+cooldown+'s)':'Send',sendCurrent,ready && !cooldown && !sending && !newer && !duplicateBlocked && filledId===item.id && !!nativeSendFind());
          send.className='bl-pm-send';send.style.background='#23683e';
          control('Next →',function(){openNext(getQueue());},!!q && !newer && !sending && (!item || item.status==='sent') && q.items.some(function(i){return i.status==='pending';}));
          control('Skip',skipCurrent,ready && !sending && !newer);
          var tools=element('div');tools.className='bl-pm-actions bl-pm-tools';panel.appendChild(tools);
          primary=tools;
          var already=control('Already sent',function(){return skipPreviouslySent(item.id);},ready && !sending && !newer);already.title='Record this exact assignment as already sent and skip it, after confirmation.';
          control('Refresh queue',rebuild,!!q && !sending);
          var status=element('div');status.id='bl-pm-status';status.setAttribute('aria-live','polite');status.style.cssText='margin-top:8px;white-space:pre-wrap;color:#ffe39c;overflow-wrap:anywhere';panel.appendChild(status);
          var sync=historySyncStatus(),syncLabel=element('div',sync?sync.message:'Sent history needs sync.');syncLabel.style.cssText='margin-top:8px;color:#a9c9da';panel.appendChild(syncLabel);
          control('Sync',async function(){await refreshMessageHistory();renderedSig='';render();},!sending).title='Sync Manager and messages across your devices';
          if(conversation){var review=control('Reviewed—allow resend',reviewConversationSend,ready && !sending && !newer && duplicateBlocked);review.style.gridColumn='1 / -1';}
          if(old)patchMessageToolbar(old,panel);
          else mountToolbar(panel);
          setStatus((duplicateBlocked?conversation.message+' Use Already sent—record and skip after checking it.':null) || (ready && !sending && cooldown?'Wait '+cooldown+' seconds before sending. Your message is ready.':sendError) || (newer?'New assignments available. Refresh the queue.':sending?(toolbarActionBusy?'Working… please wait.':'Sending · waiting for Torn confirmation…'):item && item.status==='sent'?'Message sent. Select Next for the next recipient.':ready?(filledId===item.id?'Review the message, then select Send.':'Select Fill message to prepare this recipient\u2019s assignment.'):'Select Next to open the next recipient.'));
        }
        function isOcContext() {
          if (location.pathname === '/organizedcrimes.php') return true;
          if (location.pathname !== '/factions.php') return false;
          var route = String(location.search || '') + ' ' + String(location.hash || '');
          return /tab=crimes|organizedcrimes|organized-crimes|organized crimes|oc=/i.test(route) ||
            !!document.getElementById('oc-smart-target-settings') || !!document.querySelector('[data-oc-id]');
        }
        function counts(q) {
          return q.items.filter(function (i) { return i.status === 'pending'; }).length + ' to send | ' +
            q.items.filter(function (i) { return i.status === 'sent'; }).length + ' sent | ' +
            q.items.filter(function (i) { return i.status === 'skipped'; }).length + ' unchanged' + (q.items.some(function(i){return i.status==='deferred';}) ? ' | ' + q.items.filter(function(i){return i.status==='deferred';}).length + ' skipped' : '');
        }
        function mountManagerControl() {
          var id = 'black-ledger-oc-manager-pm', root = document.getElementById(id);
          if (!isOcContext()) { if (root) root.remove(); return; }
          var manager = document.getElementById('black-ledger-oc-manager-panel');
          var prepare = manager && manager.querySelector('#blom-prepare-newsletter');
          if (!prepare) { if (root) root.remove(); return; }
          var card = prepare.closest('.blom-newsletter-card');
          if (!card)return;
          var diagnostic=document.getElementById('black-ledger-pm-diagnostic');if(diagnostic)diagnostic.remove();
          prepare.style.display = 'none';
          var copy = card.querySelector('#blom-copy-recipients'); if (copy) copy.style.display = 'none';
          var title = card.querySelector('.blom-newsletter-head strong'); if (title) title.textContent = 'Private messages';
          var badge = card.querySelector('.blom-mini-badge'); if (badge) badge.style.display = 'none';
          var note = card.querySelector('.blom-newsletter-note');
          if (note) note.textContent = 'Messages go only to allocated members in the selected scope. The prepared queue below may be from an earlier scan or a single slot invitation; prepare again to use the current assignments. Identical latest sent assignments are skipped.';
          if (!root || !card.contains(root)) {
            if (root) root.remove();
            root = element('div'); root.id = id;
            root.style.cssText = 'margin-top:7px';
            var status = element('div'); status.id = 'black-ledger-oc-manager-pm-status';
            status.style.cssText = 'color:#ffe39c;-webkit-text-fill-color:#ffe39c;background:#142129;font-size:11px;line-height:1.5;overflow-wrap:anywhere;margin-bottom:5px'; root.appendChild(status);
            var actions = element('div'); actions.className = 'blom-newsletter-actions'; root.appendChild(actions);
            var preparePm=action(actions,'Prepare private messages',async function () {
              if(preparationBusy)return;
              preparationBusy=true;preparationError='';preparationStage='Checking sent assignments…';
              root.dataset.blPreparationBusy='1';
              mountManagerControl();
              try {
                if (!isOcContext() || !document.documentElement.contains(prepare)) throw new Error('Reopen the Manager planner first.');
                preparationError='';
                importSentQueue();
                await refreshMessageHistory();
                if(!isOcContext() || !document.documentElement.contains(prepare))throw new Error('The planner changed. Prepare again from the current assignments.');
                if(prepare.disabled)throw new Error('Review spawning before preparing messages.');
                preparationStage='Preparing current assignments…';mountManagerControl();
                var before = blStorageGet(draftKey), started = Date.now();
                // PDA may isolate userscript JS properties. Dispatch the normal
                // button click instead of reading/calling another script's onclick.
                prepare.click();
                var after = blStorageGet(draftKey), d = getDraft();
                for(var attempt=0;attempt<900 && (!d || before===after || Number(d.createdAt)<started);attempt++){
                  if(prepare.dataset.blPreparationError)throw new Error(prepare.dataset.blPreparationError);
                  preparationStage=(prepare.dataset.blPreparationStage || 'Waiting for the Manager draft…')+(attempt>=50?' ('+Math.floor(attempt/10)+'s)':'');
                  mountManagerControl();
                  await new Promise(function(resolve){setTimeout(resolve,100);});
                  after=blStorageGet(draftKey);d=getDraft();
                }
                if(prepare.dataset.blPreparationError)throw new Error(prepare.dataset.blPreparationError);
                if (!d || before === after || Number(d.createdAt) < started) throw new Error('The Manager did not finish preparing within 90 seconds. Verify members and rescan, then prepare again.');
                preparationStage='Building private messages…';mountManagerControl();
                var next = buildQueue(d); write(next);
              } catch (error) { preparationError=error.message || String(error); }
              finally { preparationBusy=false;preparationStage='';delete root.dataset.blPreparationBusy;mountManagerControl(); }
            });
            preparePm.id='black-ledger-oc-manager-pm-prepare';
            var compose = action(actions,'Compose next PM',function () {
              try { openNext(getQueue()); } catch (error) { preparationError=error.message || String(error);status.textContent=preparationError; }
            });
            compose.id = 'black-ledger-oc-manager-pm-compose';
            card.appendChild(root);
          }
          var q = getQueue(), d = getDraft(), status = document.getElementById('black-ledger-oc-manager-pm-status');
          var compose = document.getElementById('black-ledger-oc-manager-pm-compose');
          var sync=historySyncStatus();
          var preparePm=document.getElementById('black-ledger-oc-manager-pm-prepare');
          if(root) { if(preparationBusy)root.dataset.blPreparationBusy='1';else delete root.dataset.blPreparationBusy; }
          if(preparePm){preparePm.disabled=preparationBusy || prepare.disabled;preparePm.textContent=preparationBusy?'Preparing…':'Prepare private messages';preparePm.style.cssText=buttonCss+(preparePm.disabled?';background:#263b49;color:#c6d5df;-webkit-text-fill-color:#c6d5df;border-color:#607d90;opacity:1;cursor:wait':'');}
          if(preparationBusy){if(status)status.textContent=preparationStage;if(compose)compose.style.display='none';return;}
          if (status) status.textContent = preparationError || (q ? 'Last prepared queue ('+q.items.length+' recipients): '+counts(q) + (newerDraft(q,d) ? ' - prepare again to refresh' : '') : 'Prepare messages from these scanned assignments.')+' · '+(sync?sync.message:'Sent history needs sync.');
          if(status && !preparationError && (blSessionStored(draftKey) || blSessionStored(queueKey)))status.textContent+=' · Draft/queue saved in this tab. Keep this tab open until finished.';
          if (compose) compose.style.display = q && !newerDraft(q,d) && q.items.some(function (i) { return i.status === 'pending'; }) ? '' : 'none';
        }
        function onPmWorkflow(q) {
          var roster=blRoster(),item=currentItem(q);
          if (roster && q && q.viewerId===roster.viewerId && q.factionId===roster.factionId && location.pathname==='/messages.php') {
            var hasPending=q.items.some(function(i){return i.status==='pending';});
            if (onCompose()) {
              var recipient=composeId(),stamp=pmLaunchStamp();
              // The Manager identifies its compose launch across the page navigation.
              if (item && recipient===item.id && stamp && stamp===q.openedAt) {
                pmRecipient=recipient;
                pmInbox=false;
              }
              if (hasPending && recipient && recipient===pmRecipient && !pmInbox && (!item || item.id===recipient)) return true;
            } else if (pmRecipient && (/^#\/?p=inbox(?:[&/]|$)/i.test(location.hash || '') || !location.hash)) {
              if (item && item.id===pmRecipient && (q.sendAttempt || item.status==='sent')) pmInbox=true;
              if (pmInbox && (q.sendAttempt || hasPending)) return true;
            }
          }
          pmRecipient=null;
          pmInbox=false;
          filledId=null;
          return false;
        }
        function guardFilledMessage(event) {
          if(!filledId || !onCompose() || composeId()!==filledId)return;
          if(event && event.type==='click') {
            var button=event.target.closest && event.target.closest('button,input[type="submit"],a');
            if(!button || button.closest('#'+panelId) || !/^send(?: message)?$/i.test(String(button.textContent || button.value || '').trim()))return;
          }
          try {
            blRequireRoster();
            if(!blAllowed(filledId))throw new Error('Recipient is no longer in the verified faction roster.');
            if(event){var q=getQueue();if(q && !q.sendAttempt)armSend(q,currentItem(q));}
          } catch(error) {
            if(event) {event.preventDefault();event.stopImmediatePropagation();}
            if(!blAllowed(filledId)) {
              var ed=editorFind(),subject=subjectFind(),tiny=ed && tinyFor(ed);
              if(tiny){tiny.setContent('');tiny.fire('change');if(tiny.save)tiny.save();}
              else if(ed){if(ed.tagName==='TEXTAREA')setValue(ed,'');else {ed.textContent='';ed.dispatchEvent(new Event('input',{bubbles:true}));}}
              if(subject)setValue(subject,'');
              filledId=null;
            }
            report(error);
          }
        }
        document.addEventListener('click',guardFilledMessage,true);
        document.addEventListener('submit',guardFilledMessage,true);
        window.addEventListener('black-ledger-roster-updated',function(){guardFilledMessage();tick();});
        window.addEventListener('storage',function(event){if(event.key==='black-ledger-verified-roster-v1'){guardFilledMessage();tick();}});
        let pollRunning=false;
        async function tick() {
          if (!document.body || blSaving || pollRunning) return;
          const mailPage=location.pathname==='/messages.php';
          if(!mailPage && !document.getElementById('black-ledger-oc-manager-panel'))return;
          pollRunning=true;
          try {
            const roster=blRoster();
            if (roster && Date.now()-roster.checkedAt<=15*60000) {
              const key=sharedHistoryKey();
              if (blPda && !blChecked.has(key)) await blSavePda(key,historyRead);
              if (!blPda && blReceiptBackup(key)) historyRead();
            }
            var launcher = document.getElementById(launcherId); if (launcher) launcher.remove();
            mountManagerControl();
            if (lastUrl !== location.href) { lastUrl = location.href; renderedSig = ''; }
            await confirmSend();
            render();
            const diagnostic=document.getElementById('black-ledger-pm-diagnostic');
            if (diagnostic) diagnostic.remove();
          } catch (error) {
            if((isOcContext() && document.getElementById('black-ledger-oc-manager-panel')) || pmRecipient || pmLaunchStamp())startupStatus(error.message || String(error));
            var status = document.getElementById('black-ledger-oc-manager-pm-status');
            if (status) status.textContent = error.message || String(error);
            else if (location.pathname === '/messages.php' && pmRecipient) report(error);
          } finally {
            pollRunning=false;
          }
        }
        window.addEventListener('hashchange',tick);
        window.addEventListener('focus',tick);
        try{importSentQueue();blReclaimMessageStorage();}catch(_){}
        document.addEventListener('black-ledger-workspace-updated',function(){renderedSig='';render();});
        document.addEventListener('black-ledger-inline-invitation',async function () {
          try {
            if(!isOcContext())throw new Error('Open the OC page to prepare an invitation.');
            var draft=getDraft();if(!draft || draft.recipients.length!==1)throw new Error('Prepare one inline invitation first.');
            var initial=blStorageGet(draftKey);
            await refreshMessageHistory();
            if(initial!==blStorageGet(draftKey))throw new Error('Draft changed during sync. Click the invitation again.');
            var queue=buildQueue(draft);write(queue);openNext(queue);
          }catch(error){report(error);}
        });
        document.addEventListener('black-ledger-manager-rendered',function(){try{mountManagerControl();}catch(_) {}});
        tick(); setInterval(tick,750);
      })();

    } catch (error) {
      if (location.pathname !== '/factions.php' && location.pathname !== '/organizedcrimes.php' && !(location.pathname === '/messages.php' && pmLaunchStamp())) return;
      var marker = document.createElement('div'); marker.id = 'black-ledger-pm-startup';
      marker.style.cssText = 'position:fixed;left:8px;right:8px;bottom:85px;z-index:2147483647;background:#542a20;color:white;border:1px solid #ffb875;padding:8px;font:12px sans-serif';
      marker.textContent = 'OC PM v1.8: ' + (error.message || String(error)); document.body.appendChild(marker);
    }
  }
  if (['/factions.php','/organizedcrimes.php','/messages.php'].includes(location.pathname)) boot();
})();
