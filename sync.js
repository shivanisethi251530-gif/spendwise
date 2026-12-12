/* ==========================================================================
   SPENDWISE cloud sync (Supabase)
   --------------------------------------------------------------------------
   Loaded AFTER the main app script in index.html. It does not replace any app
   logic. The app keeps saving to this device exactly as before (localStorage,
   key "spendwise-v1"). This file adds:

     1. Accounts      sign up, sign in, sign out, forgot / reset password
     2. An outbox     every add / edit / delete is noticed when the app calls
                      save(), and queued (it survives closing the app)
     3. Sync          queued changes are sent to Supabase when online, and
                      changes from your other devices are fetched and applied
     4. Safety        first sign-in merges (never overwrites) existing data,
                      conflicts keep the newest edit and remember the other one
     5. UI            status chip in the sidebar + the Account page

   Records are matched across devices by a unique id ("uid") added to each
   transaction. The numeric "id" the app already uses is left untouched.
   Only the public Supabase URL + publishable key (supabase-config.js) are used.
   ========================================================================== */
(function () {
  'use strict';

  var CFG = window.SPENDWISE_SUPABASE || {};
  var ENABLED = !!(CFG.url && CFG.key && window.supabase && window.supabase.createClient);

  var APP_KEY = 'spendwise-v1';            // the app's own data (unchanged)
  var META_KEY = 'spendwise-sync-v1';      // sync bookkeeping (outbox, cursors, conflicts)
  var SAFETY_KEY = 'spendwise-v1-before-sync'; // copy of your data taken before the first sync
  var OVERLAP_MS = 120000;                 // re-read the last 2 minutes on each pull (harmless, avoids gaps)
  var PAGE = 1000, CHUNK = 200;
  var SITE = location.origin + location.pathname.replace(/[^\/]*$/, '');

  /* ---------------------------------------------------------------- helpers */
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = new Uint8Array(16); crypto.getRandomValues(b);
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    var h = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }
  function cyrb53(str) {
    var h1 = 0xdeadbeef, h2 = 0x41c6ce57, i, ch;
    for (i = 0; i < str.length; i++) {
      ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }
  function esc2(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function $q(id) { return document.getElementById(id); }
  function nowIso() { return new Date().toISOString(); }
  function fmtTime(iso) {
    if (!iso) return 'never';
    var d = new Date(iso), s = (Date.now() - d.getTime()) / 1000;
    if (s < 45) return 'just now';
    return d.toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  }
  function say(m, ms) { try { toast(m, ms); } catch (e) { /* app toast not ready */ } }

  /* The fields that make up a transaction (everything the app stores about it) */
  function norm(t) {
    return {
      name: String(t.name == null ? '' : t.name), amount: Number(t.amount),
      type: t.type === 'income' ? 'income' : 'expense', category: String(t.category || 'Other'),
      date: String(t.date), method: String(t.method == null ? '' : t.method),
      merchant: String(t.merchant == null ? '' : t.merchant), notes: String(t.notes == null ? '' : t.notes)
    };
  }
  function hashTx(t) { var n = norm(t); return cyrb53(JSON.stringify([n.name, n.amount, n.type, n.category, n.date, n.method, n.merchant, n.notes])); }
  // "same purchase" test used when merging two devices: same rule the app uses for duplicates
  function fpNorm(n) { return n.name.trim().toLowerCase() + '|' + n.amount.toFixed(2) + '|' + n.date + '|' + n.type; }
  function fpTx(t) { return fpNorm(norm(t)); }
  function fromRow(r) {
    return { name: r.name, amount: Number(r.amount), type: r.type, category: r.category, date: r.tx_date,
      method: r.method || '', merchant: r.merchant || '', notes: r.notes || '' };
  }
  function toRow(t, ea) {
    var n = norm(t);
    return { user_id: user.id, id: t.uid, name: n.name, amount: n.amount, type: n.type, category: n.category,
      tx_date: n.date, method: n.method, merchant: n.merchant, notes: n.notes, edited_at: ea, deleted_at: null };
  }

  /* ------------------------------------------------------------ sync memory */
  function freshMeta() {
    return { v: 1, owner: null, ownerEmail: null, account: null, cursor: { tx: null, bud: null },
      tx: {}, bud: {}, lastSync: null, lastVerify: null, conflicts: [], rej: {} };
  }
  function loadMeta() {
    try { var r = localStorage.getItem(META_KEY); if (r) { var m = JSON.parse(r); if (m && m.v === 1) return Object.assign(freshMeta(), m); } } catch (e) { /* fall through */ }
    return freshMeta();
  }
  var meta = loadMeta();
  function saveMeta() { try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch (e) { /* storage full or blocked */ } }
  function writeLocal() { try { localStorage.setItem(APP_KEY, JSON.stringify(S)); } catch (e) { /* ignore */ } saveMeta(); }

  var sb = null, user = null, chan = null, rtStatus = 'off';
  var ui = { error: null, explicitOut: false };

  /* ------------------------------------------- notice local changes (outbox) */
  // Called by the app's save() BEFORE it writes. Gives every transaction a unique id
  // and queues anything new, edited or deleted. Applying changes from the cloud
  // never goes through here.
  function reconcile() {
    if (typeof S === 'undefined' || !S || !Array.isArray(S.tx)) return;
    var now = nowIso(), seen = {}, i, t, m, h;
    for (i = 0; i < S.tx.length; i++) {
      t = S.tx[i];
      if (!t.uid || seen[t.uid]) t.uid = uuid();
      seen[t.uid] = 1; h = hashTx(t); m = meta.tx[t.uid];
      if (!m) meta.tx[t.uid] = { h: h, ea: now, dirty: true, ua: null };
      else if (m.h !== h || m.del) { m.h = h; m.ea = now; m.dirty = true; delete m.del; delete meta.rej[t.uid]; }
    }
    Object.keys(meta.tx).forEach(function (uid) {
      if (seen[uid]) return;
      var e = meta.tx[uid];
      if (e.del) return;
      if (e.ua == null) { delete meta.tx[uid]; delete meta.rej[uid]; } // never reached the cloud: nothing to delete there
      else { e.del = true; e.dirty = true; e.ea = now; }
    });
    var cur = {};
    Object.keys(S.bud || {}).forEach(function (k) { cur['c:' + k] = Number(S.bud[k]); });
    Object.keys(S.mb || {}).forEach(function (k) { cur['m:' + k] = Number(S.mb[k]); });
    Object.keys(cur).forEach(function (k) {
      var b = meta.bud[k];
      if (!b) meta.bud[k] = { a: cur[k], ea: now, dirty: true, ua: null };
      else if (b.a !== cur[k] || b.del) { b.a = cur[k]; b.ea = now; b.dirty = true; delete b.del; }
    });
    Object.keys(meta.bud).forEach(function (k) {
      if (k in cur) return;
      var b = meta.bud[k];
      if (b.del) return;
      if (b.ua == null) delete meta.bud[k]; else { b.del = true; b.dirty = true; b.ea = now; }
    });
  }
  function pendingCount() {
    var n = 0, k;
    for (k in meta.tx) if (meta.tx[k].dirty && !meta.rej[k]) n++;
    for (k in meta.bud) if (meta.bud[k].dirty) n++;
    return n;
  }
  function rejectedCount() { return Object.keys(meta.rej).length; }

  /* ------------------------------------------------------------------- UI */
  function statusInfo() {
    var n = pendingCount();
    if (!ENABLED) return { k: 'off', text: 'Sync unavailable', sub: 'Sync could not start. The app works normally on this device.' };
    if (!meta.account) return { k: 'local', text: 'Local only', sub: 'Sign in to sync your devices' };
    if (!navigator.onLine) return { k: 'offline', text: 'Offline' + (n ? ' \u00b7 ' + n + ' waiting' : ''), sub: 'Changes are saved here and will sync when you are back online.' };
    if (!user) return { k: 'pending', text: 'Signing in\u2026', sub: '' };
    if (run) return { k: 'sync', text: 'Syncing\u2026', sub: '' };
    if (ui.error) return { k: 'error', text: 'Sync problem \u00b7 retrying', sub: ui.error };
    if (n) return { k: 'pending', text: n + ' change' + (n > 1 ? 's' : '') + ' waiting', sub: '' };
    return { k: 'ok', text: 'Synced', sub: 'Last synced ' + fmtTime(meta.lastSync) };
  }
  function renderStatus() {
    var st = statusInfo(), chip = $q('sw-chip');
    if (chip) {
      chip.setAttribute('data-k', st.k);
      chip.innerHTML = '<span class="sw-dot"></span><span class="sw-t">' + esc2(st.text) + '</span>';
      chip.title = st.sub || st.text;
    }
    var v = $q('v-acc');
    if (v && v.classList.contains('on')) renderAccount();
  }
  function goAccount() {
    try { if ($q('land') && $q('land').style.display !== 'none') enter(); } catch (e) { /* ignore */ }
    var b = document.querySelector('aside button[data-v="acc"]');
    if (b) b.click();
  }

  function renderAccount() {
    var el = $q('sw-acc'); if (!el) return;
    if (!ENABLED) {
      el.innerHTML = '<div class="card"><h3>Cloud sync is not available</h3><p class="mut">The sync files did not load, so SPENDWISE is running in local-only mode. Everything still works on this device.</p></div>';
      return;
    }
    var st = statusInfo(), h = '', n = pendingCount();
    if (!meta.account) {
      h += '<div class="card"><h3>Sync across your devices</h3>' +
        '<p class="mut" style="margin:6px 0 12px">Create a free account to see the same expenses, budgets and reports on your phone and your laptop. ' +
        'SPENDWISE keeps working offline. Without an account, everything stays on this device only.</p>' +
        '<div class="row"><button class="btn" onclick="SWSync.openAuth(\'signup\')">Create account</button>' +
        '<button class="btn ghost" onclick="SWSync.openAuth(\'signin\')">Sign in</button></div>' +
        (meta.ownerEmail ? '<p class="mut" style="margin:10px 0 0">The data on this device is linked to <b>' + esc2(meta.ownerEmail) + '</b>. Sign in with that account to continue syncing.</p>' : '') +
        '</div>';
    } else {
      h += '<div class="card"><div class="top" style="margin-bottom:8px"><div><h3>' + esc2(meta.account.email || 'Your account') + '</h3>' +
        '<span class="mut">Signed in</span></div><span class="sw-badge" data-k="' + st.k + '"><span class="sw-dot"></span>' + esc2(st.text) + '</span></div>' +
        '<div class="kpis" style="margin-bottom:12px">' +
        '<div class="card kpi" style="margin:0"><small>Last synced</small><b style="font-size:16px">' + esc2(fmtTime(meta.lastSync)) + '</b></div>' +
        '<div class="card kpi" style="margin:0"><small>Waiting to sync</small><b>' + n + '</b></div>' +
        '<div class="card kpi" style="margin:0"><small>Live updates</small><b style="font-size:16px">' + (rtStatus === 'SUBSCRIBED' ? 'On' : 'Every minute') + '</b></div></div>' +
        (st.sub && st.k !== 'ok' ? '<p class="mut" style="margin:0 0 10px">' + esc2(st.sub) + '</p>' : '') +
        '<div class="row"><button class="btn" onclick="SWSync.syncNow(\'manual\')">Sync now</button>' +
        '<button class="btn ghost" onclick="SWSync.verify(true)">Check cloud copy</button>' +
        '<button class="btn ghost" onclick="SWSync.signOut()">Sign out</button></div>' +
        '<p class="mut" style="margin:6px 0 0;font-size:13px">Signing out keeps your data on this device. ' +
        '<button class="sw-link" onclick="SWSync.signOutClear()">Sign out and remove data from this device</button></p></div>';
      var v = meta.lastVerify;
      if (v) {
        h += '<div class="card"><h3>Cloud copy check</h3><p style="margin:6px 0 0">' +
          (v.ok ? '<span class="pos">\u2713 Verified.</span> Your cloud account holds ' + v.cloud.tx + ' transactions and ' + v.cloud.bud + ' budgets, matching this device.'
            : '<span style="color:var(--warn)">The cloud copy differs a little from this device</span> (' + v.missing + ' missing in the cloud, ' + v.extra + ' extra). Press "Sync now"; if this stays, tell me.') +
          ' <span class="mut">Checked ' + esc2(fmtTime(v.at)) + '.</span></p></div>';
      }
      if (rejectedCount()) {
        h += '<div class="card"><h3>' + rejectedCount() + ' record(s) could not be saved to the cloud</h3><p class="mut" style="margin:6px 0 0">They are safe on this device. Open them in Transactions, check the values and save again.</p></div>';
      }
    }
    if (meta.conflicts.length) {
      h += '<div class="card"><h3>Replaced versions</h3><p class="mut" style="margin:4px 0 8px">When the same record is changed on two devices, the newest edit wins and the other version is kept here so nothing is lost.</p><ul style="list-style:none;padding:0;margin:0">';
      meta.conflicts.slice(0, 10).forEach(function (c, i) {
        h += '<li class="row" style="justify-content:space-between;margin:6px 0"><span>' + esc2(c.t.name) + ' \u00b7 \u20b9' + esc2(c.t.amount) + ' \u00b7 ' + esc2(c.t.date) +
          ' <span class="mut">(' + esc2(c.note) + ')</span></span><span><button class="btn ghost sm" onclick="SWSync.addBack(' + i + ')">Add back</button> ' +
          '<button class="btn ghost sm" onclick="SWSync.dismiss(' + i + ')">Dismiss</button></span></li>';
      });
      h += '</ul></div>';
    }
    if (meta.account) {
      h += '<div class="card"><h3>Older versions</h3><p class="mut" style="margin:4px 0 8px">Every change or deletion keeps the previous version in your cloud account.</p>' +
        '<button class="btn ghost sm" onclick="SWSync.showHistory()">Show recent older versions</button><div id="sw-hist"></div></div>';
    }
    try { if (localStorage.getItem(SAFETY_KEY)) {
      h += '<div class="card"><h3>Safety backup</h3><p class="mut" style="margin:4px 0 8px">Before your first sync, SPENDWISE kept a copy of the data that was on this device.</p>' +
        '<button class="btn ghost sm" onclick="SWSync.downloadSafety()">Download that backup</button></div>';
    } } catch (e) { /* ignore */ }
    el.innerHTML = h;
  }

  /* ------------------------------------------------- sign in / sign up modal */
  var authMode = 'signin', authBusy = false, modal = null;
  function buildModal() {
    if (modal) return;
    modal = document.createElement('div');
    modal.id = 'sw-auth';
    modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-labelledby', 'sw-title');
    modal.addEventListener('keydown', function (e) { if (e.key === 'Escape' && authMode !== 'foreign') closeAuth(); });
    modal.addEventListener('mousedown', function (e) { if (e.target === modal && authMode !== 'foreign') closeAuth(); });
    document.body.appendChild(modal);
  }
  function openAuth(mode, note) {
    if (!ENABLED) { say('Sync is not available right now', 4000); return; }
    buildModal(); authMode = mode || 'signin'; renderAuth(note);
    modal.style.display = 'flex';
    setTimeout(function () { var f = modal.querySelector('input'); if (f && !modal.contains(document.activeElement)) f.focus(); }, 30); // only if you have not already clicked a field
  }
  function closeAuth() { if (modal) modal.style.display = 'none'; authBusy = false; }
  function setMode(m) { authMode = m; renderAuth(); var f = modal.querySelector('input'); if (f) f.focus(); }
  function pwField(id, label, auto) {
    return '<div class="sw-f"><label for="' + id + '">' + label + '</label><div class="sw-pw"><input id="' + id + '" type="password" autocomplete="' + auto + '" required>' +
      '<button type="button" class="sw-eye" aria-label="Show or hide password" onclick="SWSync.togglePw(\'' + id + '\')">Show</button></div></div>';
  }
  function renderAuth(note) {
    var m = authMode, h = '', title = '', go = '', sub = '';
    if (m === 'foreign') {
      h = '<h2 id="sw-title">Different account on this device</h2><p class="mut">This device still holds SPENDWISE data from <b>' + esc2(meta.ownerEmail || 'another account') +
        '</b>. To keep accounts private, that data will be saved as a backup file and then cleared from this device before you continue.</p>' +
        '<div class="row" style="margin-top:14px"><button class="btn" onclick="SWSync.foreignContinue()">Download backup and continue</button><button class="btn ghost" onclick="SWSync.foreignCancel()">Cancel and sign out</button></div>';
    } else if (m === 'check') {
      h = '<h2 id="sw-title">Check your email</h2><p>' + esc2(note || 'We sent you a link. Open it to continue.') + '</p>' +
        '<div class="row" style="margin-top:14px"><button class="btn" onclick="SWSync.closeAuth()">Done</button></div>';
    } else {
      if (m === 'signin') { title = 'Sign in'; sub = 'Welcome back. Sign in to sync your data.'; go = 'Sign in'; }
      if (m === 'signup') { title = 'Create your account'; sub = 'Free. Your expenses stay private to you.'; go = 'Create account'; }
      if (m === 'forgot') { title = 'Reset your password'; sub = 'Enter your email and we will send you a reset link.'; go = 'Send reset link'; }
      if (m === 'reset') { title = 'Choose a new password'; sub = 'Pick a new password for your account.'; go = 'Save new password'; }
      h = '<button class="sw-x" aria-label="Close" onclick="SWSync.closeAuth()">\u00d7</button><h2 id="sw-title">' + title + '</h2><p class="mut" style="margin:4px 0 8px">' + sub + '</p>' +
        '<form id="sw-form" novalidate onsubmit="return SWSync.submitAuth(event)">';
      if (m !== 'reset') h += '<div class="sw-f"><label for="sw-email">Email</label><input id="sw-email" type="email" autocomplete="username" inputmode="email" required></div>';
      if (m === 'signin') h += pwField('sw-pw', 'Password', 'current-password');
      if (m === 'signup') h += pwField('sw-pw', 'Password (at least 8 characters)', 'new-password') + pwField('sw-pw2', 'Confirm password', 'new-password');
      if (m === 'reset') h += pwField('sw-pw', 'New password (at least 8 characters)', 'new-password') + pwField('sw-pw2', 'Confirm new password', 'new-password');
      h += '<div class="sw-err" id="sw-err" role="alert" aria-live="polite">' + esc2(note || '') + '</div>' +
        '<button class="btn" id="sw-go" type="submit" style="width:100%">' + go + '</button></form><div class="sw-alt">';
      if (m === 'signin') h += '<button class="sw-link" onclick="SWSync.setMode(\'forgot\')">Forgot password?</button><span>New here? <button class="sw-link" onclick="SWSync.setMode(\'signup\')">Create an account</button></span>';
      if (m === 'signup') h += '<span>Already have an account? <button class="sw-link" onclick="SWSync.setMode(\'signin\')">Sign in</button></span>';
      if (m === 'forgot') h += '<button class="sw-link" onclick="SWSync.setMode(\'signin\')">Back to sign in</button>';
      h += '</div>';
    }
    modal.innerHTML = '<div class="sw-box">' + h + '</div>';
  }
  function togglePw(id) {
    var i = $q(id); if (!i) return;
    var show = i.type === 'password'; i.type = show ? 'text' : 'password';
    var b = i.parentNode.querySelector('.sw-eye'); if (b) b.textContent = show ? 'Hide' : 'Show';
  }
  function friendly(e) {
    var msg = (e && e.message) || '', code = (e && (e.code || e.error_code)) || '';
    if (!navigator.onLine || (e && e.name === 'AuthRetryableFetchError') || /Failed to fetch|NetworkError|Load failed/i.test(msg)) return 'No internet connection. Please connect and try again.';
    if (code === 'invalid_credentials' || /invalid login credentials/i.test(msg)) return 'That email and password do not match. Check them, or use "Forgot password?".';
    if (code === 'email_not_confirmed' || /not confirmed/i.test(msg)) return 'Please confirm your email first (check your inbox), then sign in.';
    if (code === 'user_already_exists' || /already registered|already exists/i.test(msg)) return 'An account with this email already exists. Sign in instead, or reset your password.';
    if (code === 'weak_password' || /password should be|weak/i.test(msg)) return 'That password is too weak. Use at least 8 characters.';
    if (code === 'same_password' || /different from the old/i.test(msg)) return 'Please choose a password different from your old one.';
    if (code === 'over_email_send_rate_limit' || code === 'over_request_rate_limit' || /rate limit|too many/i.test(msg)) return 'Too many attempts. Please wait a few minutes and try again.';
    if (code === 'email_address_invalid' || /invalid.*email|email.*invalid/i.test(msg)) return 'That email address does not look valid.';
    if (code === 'email_address_not_authorized') return 'The free email service can only send to the email you used for your Supabase account. Use that address.';
    if (code === 'signup_disabled' || /signups? (not allowed|disabled)/i.test(msg)) return 'New sign-ups are turned off for this app.';
    if (code === 'otp_expired' || code === 'session_not_found' || /expired|session.*missing|invalid.*(token|jwt)/i.test(msg)) return 'This link has expired. Please request a new password reset email.';
    return msg || 'Something went wrong. Please try again.';
  }
  function validEmail(s) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s); }
  function showErr(m) { var e = $q('sw-err'); if (e) { e.className = 'sw-err'; e.textContent = m; } }
  function setBusy(b) { authBusy = b; var g = $q('sw-go'); if (g) { g.disabled = b; g.textContent = b ? 'Please wait\u2026' : g.getAttribute('data-l') || g.textContent; } }

  async function submitAuth(ev) {
    ev.preventDefault();
    if (authBusy || !sb) return false;
    var m = authMode, email = $q('sw-email') ? $q('sw-email').value.trim() : '', pw = $q('sw-pw') ? $q('sw-pw').value : '', pw2 = $q('sw-pw2') ? $q('sw-pw2').value : '';
    var g = $q('sw-go'); if (g) g.setAttribute('data-l', g.textContent);
    if (m !== 'reset' && !validEmail(email)) { showErr('Enter a valid email address.'); return false; }
    if (m === 'signin' && !pw) { showErr('Enter your password.'); return false; }
    if ((m === 'signup' || m === 'reset') && pw.length < 8) { showErr('Use at least 8 characters for your password.'); return false; }
    if ((m === 'signup' || m === 'reset') && pw !== pw2) { showErr('The two passwords do not match.'); return false; }
    setBusy(true);
    try {
      var r;
      if (m === 'signin') {
        r = await sb.auth.signInWithPassword({ email: email, password: pw });
        if (r.error) throw r.error;
        closeAuth(); say('Signed in');
      } else if (m === 'signup') {
        r = await sb.auth.signUp({ email: email, password: pw, options: { emailRedirectTo: SITE } });
        if (r.error) throw r.error;
        if (r.data && r.data.user && r.data.user.identities && r.data.user.identities.length === 0) throw { code: 'user_already_exists' };
        if (r.data && r.data.session) { closeAuth(); say('Account created. Syncing your data\u2026', 4000); }
        else { authBusy = false; authMode = 'check'; renderAuth('We sent a confirmation link to ' + email + '. Open it, then come back and sign in.'); }
      } else if (m === 'forgot') {
        r = await sb.auth.resetPasswordForEmail(email, { redirectTo: SITE });
        if (r.error) throw r.error;
        authBusy = false; authMode = 'check';
        renderAuth('If an account exists for ' + email + ', a reset link is on its way. Check your inbox and spam folder.');
      } else if (m === 'reset') {
        r = await sb.auth.updateUser({ password: pw });
        if (r.error) throw r.error;
        closeAuth(); say('Password updated. You are signed in.', 4000);
      }
    } catch (e) {
      showErr(friendly(e));
    } finally {
      if (authMode !== 'check' && modal && modal.style.display !== 'none') setBusy(false); else authBusy = false;
    }
    return false;
  }

  /* ------------------------------------------------------------ auth events */
  function initAuth() {
    sb = window.supabase.createClient(CFG.url, CFG.key, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'implicit' }
    });
    // A reset/confirm link that failed (expired etc.) lands here with the error in the address
    try {
      var hp = new URLSearchParams((location.hash || '').replace(/^#/, ''));
      if (hp.get('error_code') || hp.get('error_description')) {
        var why = hp.get('error_code') === 'otp_expired' ? 'That link has expired. Request a new reset email below.' : (hp.get('error_description') || 'That link did not work.').replace(/\+/g, ' ');
        history.replaceState(null, '', location.pathname + location.search);
        setTimeout(function () { openAuth('forgot', why); }, 300);
      }
    } catch (e) { /* ignore */ }
    sb.auth.onAuthStateChange(function (event, sess) {
      setTimeout(function () { handleAuth(event, sess); }, 0); // never call the client inside this callback
    });
  }
  function handleAuth(event, sess) {
    if (event === 'SIGNED_OUT') { onSignedOut(); return; }
    if (sess && sess.user) {
      var isNew = !user || user.id !== sess.user.id;
      user = sess.user;
      if (isNew) onSignedIn(sess.user);
      if (event === 'PASSWORD_RECOVERY') {
        try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
        goAccount(); openAuth('reset');
      }
    } else {
      // no saved session: if we are online this device is simply signed out
      if (event === 'INITIAL_SESSION' && navigator.onLine && meta.account) { meta.account = null; saveMeta(); }
      renderStatus();
    }
  }
  function onSignedIn(u) {
    ui.explicitOut = false; ui.error = null;
    if (meta.owner && meta.owner !== u.id) { // this device's data belongs to somebody else
      authMode = 'foreign'; buildModal(); renderAuth(); modal.style.display = 'flex'; renderStatus(); return;
    }
    meta.account = { id: u.id, email: u.email };
    saveMeta(); subscribe(); renderStatus(); syncNow('signin');
  }
  function onSignedOut() {
    var wasUser = !!user; user = null; unsubscribe();
    if (meta.account) { meta.account = null; saveMeta(); }
    if (wasUser && !ui.explicitOut) say('You were signed out. Your data is safe on this device. Sign in again to keep syncing.', 6000);
    ui.explicitOut = false; renderStatus();
  }
  async function signOut() {
    ui.explicitOut = true;
    try { await sb.auth.signOut({ scope: 'local' }); } catch (e) { onSignedOut(); }
    say('Signed out. Your data stays on this device.');
  }
  async function signOutClear() {
    if (!confirm('Sign out and remove your SPENDWISE data from this device? Your data stays safe in your cloud account and comes back when you sign in again.')) return;
    try { if (user && navigator.onLine) await syncNow('signout'); } catch (e) { /* handled below */ }
    if (pendingCount() > 0) { try { await download('spendwise-backup-unsynced.json', JSON.stringify(S)); } catch (e) { /* ignore */ } }
    ui.explicitOut = true;
    try { await sb.auth.signOut({ scope: 'local' }); } catch (e) { /* ignore */ }
    clearDevice(); say('Signed out and cleared this device.');
  }
  function clearDevice() {
    S = { tx: [], bud: {}, mb: {}, seq: 1 };
    meta = freshMeta(); writeLocal(); refreshApp(); renderStatus();
  }
  async function foreignContinue() {
    try { await download('spendwise-backup-' + (meta.ownerEmail || 'other-account') + '.json', JSON.stringify(S)); } catch (e) { /* ignore */ }
    clearDevice(); closeAuth();
    if (user) onSignedIn(user);
  }
  async function foreignCancel() {
    closeAuth(); ui.explicitOut = true;
    try { await sb.auth.signOut({ scope: 'local' }); } catch (e) { onSignedOut(); }
  }

  /* --------------------------------------------------------- talking to cloud */
  function wrapErr(err, status) {
    var e = new Error((err && err.message) || 'Request failed');
    e.code = err && err.code; e.status = status || (err && err.status) || 0;
    var msg = e.message;
    if (e.status === 0 || /Failed to fetch|NetworkError|Load failed/i.test(msg)) e.kind = 'network';
    else if (e.status === 401 || e.code === 'PGRST301' || /JWT/i.test(msg)) e.kind = 'auth';
    else if (e.status === 429) e.kind = 'rate';
    else if (e.status >= 500) e.kind = 'server';
    else if (e.status >= 400) e.kind = 'data';
    else e.kind = 'unknown';
    return e;
  }
  function must(res) { if (res && res.error) throw wrapErr(res.error, res.status); return res.data || []; }

  async function fetchRows(table, since, cols) {
    var all = [], from = 0, q, data, orderKeys = table === 'transactions' ? ['id'] : ['kind', 'key'];
    for (;;) {
      q = sb.from(table).select(cols || '*').order('updated_at', { ascending: true });
      orderKeys.forEach(function (k) { q = q.order(k, { ascending: true }); });
      if (since) q = q.gt('updated_at', since);
      data = must(await q.range(from, from + PAGE - 1));
      all = all.concat(data);
      if (data.length < PAGE) break;
      from += PAGE;
    }
    return all;
  }
  function maxUpdated(rows, prev) {
    var mx = prev || null;
    rows.forEach(function (r) { if (!mx || Date.parse(r.updated_at) > Date.parse(mx)) mx = r.updated_at; });
    return mx;
  }
  function sinceOf(c) { return c ? new Date(Date.parse(c) - OVERLAP_MS).toISOString() : null; }
  function refreshApp() { try { if ($q('app') && $q('app').classList.contains('on')) render(); } catch (e) { /* ignore */ } }

  function logConflict(t, note) {
    meta.conflicts.unshift({ at: nowIso(), note: note, t: norm(t) });
    if (meta.conflicts.length > 30) meta.conflicts.length = 30;
  }

  /* ------------------------------------------------------ apply cloud -> here */
  function applyTx(rows) {
    var changed = false, byUid = {};
    S.tx.forEach(function (t) { byUid[t.uid] = t; });
    rows.forEach(function (r) {
      var uid = r.id, m = meta.tx[uid], local = byUid[uid], rEa = Date.parse(r.edited_at), c, h;
      if (r.deleted_at) {
        if (local) {
          if (m && m.dirty && !m.del && Date.parse(m.ea) > rEa) return;       // my newer edit beats that delete; it will be sent
          if (m && m.dirty && !m.del) logConflict(local, 'Deleted on another device');
          S.tx = S.tx.filter(function (t) { return t.uid !== uid; }); delete byUid[uid]; delete meta.tx[uid]; changed = true;
        } else if (m && m.del) delete meta.tx[uid];                            // my own delete is confirmed
        return;
      }
      c = fromRow(r); h = hashTx(c);
      if (!local) {
        if (m && m.del && m.dirty && Date.parse(m.ea) > rEa) return;           // I deleted it more recently
        var nt = Object.assign({ id: S.seq++, uid: uid }, c); S.tx.push(nt); byUid[uid] = nt;
        meta.tx[uid] = { h: h, ea: r.edited_at, dirty: false, ua: r.updated_at }; changed = true; return;
      }
      if (m && m.dirty) {
        if (m.h === h) { m.dirty = false; m.ea = r.edited_at; m.ua = r.updated_at; return; }
        if (Date.parse(m.ea) >= rEa) { m.ua = r.updated_at; return; }          // my edit is newer; keep it, it will be sent
        logConflict(local, 'Changed on another device later');                  // theirs is newer: keep a copy of mine
      }
      if (!m || m.h !== h) { Object.assign(local, c); changed = true; }
      meta.tx[uid] = { h: h, ea: r.edited_at, dirty: false, ua: r.updated_at };
    });
    return changed;
  }
  function applyBud(rows) {
    var changed = false;
    rows.forEach(function (r) {
      var k = (r.kind === 'month' ? 'm:' : 'c:') + r.key, m = meta.bud[k], rEa = Date.parse(r.edited_at), amt = Number(r.amount);
      var map = r.kind === 'month' ? S.mb : S.bud, has = Object.prototype.hasOwnProperty.call(map, r.key);
      if (r.deleted_at) {
        if (has) {
          if (m && m.dirty && !m.del && Date.parse(m.ea) > rEa) return;
          delete map[r.key]; changed = true;
        }
        delete meta.bud[k]; return;
      }
      if (m && m.dirty) {
        if (!m.del && m.a === amt) { m.dirty = false; m.ea = r.edited_at; m.ua = r.updated_at; return; }
        if (Date.parse(m.ea) >= rEa) { m.ua = r.updated_at; return; }
      }
      if (!has || Number(map[r.key]) !== amt) { map[r.key] = amt; changed = true; }
      meta.bud[k] = { a: amt, ea: r.edited_at, dirty: false, ua: r.updated_at };
    });
    return changed;
  }
  async function pull() {
    var t = await fetchRows('transactions', sinceOf(meta.cursor.tx));
    var b = await fetchRows('budgets', sinceOf(meta.cursor.bud));
    reconcile();                                    // pick up anything edited while we were waiting, then apply in one go
    var ch = applyTx(t); ch = applyBud(b) || ch;
    meta.cursor.tx = maxUpdated(t, meta.cursor.tx); meta.cursor.bud = maxUpdated(b, meta.cursor.bud);
    writeLocal();
    return ch;
  }

  /* ------------------------------------------------------ send here -> cloud */
  async function sendRows(entries, send, markOk) {
    if (!entries.length) return;
    try { await send(entries); markOk(entries); }
    catch (e) {
      if (e.kind === 'data' && entries.length > 1) {          // one bad record must not block the others
        var mid = Math.ceil(entries.length / 2);
        await sendRows(entries.slice(0, mid), send, markOk); await sendRows(entries.slice(mid), send, markOk);
      } else if (e.kind === 'data') {
        meta.rej[entries[0].uid || entries[0].key] = { msg: e.message, at: nowIso() };
      } else throw e;
    }
  }
  async function push() {
    reconcile();
    var byUid = {}, up = [], del = [], bu = [], k, m, t;
    S.tx.forEach(function (x) { byUid[x.uid] = x; });
    for (k in meta.tx) {
      m = meta.tx[k]; if (!m.dirty || meta.rej[k]) continue;
      if (m.del) del.push({ uid: k, ea: m.ea });
      else if ((t = byUid[k])) up.push({ uid: k, ea: m.ea, row: toRow(t, m.ea) });
    }
    for (k in meta.bud) {
      m = meta.bud[k]; if (!m.dirty) continue;
      bu.push({ key: k, ea: m.ea, del: !!m.del, row: { user_id: user.id, kind: k.charAt(0) === 'm' ? 'month' : 'category', key: k.slice(2), amount: m.a, edited_at: m.ea, deleted_at: m.del ? m.ea : null } });
    }
    if (!up.length && !del.length && !bu.length) return false;

    var i;
    for (i = 0; i < up.length; i += CHUNK) {
      await sendRows(up.slice(i, i + CHUNK), async function (es) {
        must(await sb.from('transactions').upsert(es.map(function (e) { return e.row; }), { onConflict: 'user_id,id' }));
      }, function (es) { es.forEach(function (e) { var x = meta.tx[e.uid]; if (x && x.ea === e.ea) x.dirty = false; }); });
    }
    var groups = {};
    del.forEach(function (d) { (groups[d.ea] = groups[d.ea] || []).push(d.uid); });
    for (var ea in groups) {
      for (i = 0; i < groups[ea].length; i += 100) {
        var ids = groups[ea].slice(i, i + 100);
        must(await sb.from('transactions').update({ deleted_at: ea, edited_at: ea }).eq('user_id', user.id).in('id', ids));
        ids.forEach(function (id) { var x = meta.tx[id]; if (x && x.del && x.ea === ea) delete meta.tx[id]; });
      }
    }
    for (i = 0; i < bu.length; i += CHUNK) {
      await sendRows(bu.slice(i, i + CHUNK), async function (es) {
        must(await sb.from('budgets').upsert(es.map(function (e) { return e.row; }), { onConflict: 'user_id,kind,key' }));
      }, function (es) { es.forEach(function (e) { var x = meta.bud[e.key]; if (x && x.ea === e.ea) { if (x.del) delete meta.bud[e.key]; else x.dirty = false; } }); });
    }
    writeLocal();
    return true;
  }

  /* ------------------------- first sign-in on a device: merge, never overwrite */
  async function linkAndMerge() {
    try { if (!localStorage.getItem(SAFETY_KEY)) localStorage.setItem(SAFETY_KEY, JSON.stringify({ at: nowIso(), data: S })); } catch (e) { /* ignore */ }
    reconcile();
    var rt = await fetchRows('transactions', null), rb = await fetchRows('budgets', null);
    reconcile();                                     // from here on everything is synchronous (all-or-nothing)

    var byId = {}, pool = {}, claimed = {}, stats = { fromCloud: 0, matched: 0, toCloud: 0 };
    rt.forEach(function (r) { byId[r.id] = r; });
    rt.filter(function (r) { return !r.deleted_at; }).forEach(function (r) { var k = fpNorm(norm(fromRow(r))); (pool[k] = pool[k] || []).push(r); });

    function adopt(t, r) {                           // local record t is the same record as cloud row r
      var c = fromRow(r), diff = hashTx(t) !== hashTx(c);
      if (diff) { logConflict(t, 'Differed from the cloud copy when first syncing'); Object.assign(t, c); }
      var old = t.uid; t.uid = r.id; if (old !== r.id) delete meta.tx[old];
      meta.tx[r.id] = { h: hashTx(t), ea: r.edited_at, dirty: false, ua: r.updated_at };
      claimed[r.id] = 1; stats.matched++;
      var arr = pool[fpNorm(norm(c))]; if (arr) { var ix = arr.indexOf(r); if (ix >= 0) arr.splice(ix, 1); }
    }
    S.tx.slice().forEach(function (t) {              // 1) the very same record already in the cloud
      var r = byId[t.uid]; if (r && !r.deleted_at && !claimed[r.id]) adopt(t, r);
    });
    S.tx.slice().forEach(function (t) {              // 2) the same purchase (name, amount, date, type) already in the cloud
      if (claimed[t.uid]) return;
      var arr = pool[fpTx(t)];
      while (arr && arr.length) { var r = arr.shift(); if (!claimed[r.id]) { adopt(t, r); return; } }
    });
    Object.keys(pool).forEach(function (k) {         // 3) cloud-only records come to this device
      pool[k].forEach(function (r) {
        if (claimed[r.id]) return;
        var c = fromRow(r); S.tx.push(Object.assign({ id: S.seq++, uid: r.id }, c));
        meta.tx[r.id] = { h: hashTx(c), ea: r.edited_at, dirty: false, ua: r.updated_at }; stats.fromCloud++;
      });
    });
    rb.forEach(function (r) {                        // budgets
      if (r.deleted_at) return;
      var k = (r.kind === 'month' ? 'm:' : 'c:') + r.key, map = r.kind === 'month' ? S.mb : S.bud, amt = Number(r.amount);
      if (Object.prototype.hasOwnProperty.call(map, r.key) && Number(map[r.key]) !== amt) {
        meta.conflicts.unshift({ at: nowIso(), note: 'Budget for ' + r.key + ' was \u20b9' + map[r.key] + ' on this device', t: { name: 'Budget ' + r.key, amount: Number(map[r.key]), date: '' } });
      }
      map[r.key] = amt; meta.bud[k] = { a: amt, ea: r.edited_at, dirty: false, ua: r.updated_at };
    });
    for (var k in meta.tx) if (meta.tx[k].dirty) stats.toCloud++;
    meta.cursor.tx = maxUpdated(rt, null); meta.cursor.bud = maxUpdated(rb, null);
    meta.owner = user.id; meta.ownerEmail = user.email; meta.account = { id: user.id, email: user.email };
    writeLocal(); refreshApp();
    return stats;
  }

  async function verify(show) {
    if (!user) return null;
    if (show) say('Checking your cloud copy\u2026');
    try {
      var ids = await fetchRows('transactions', null, 'id,deleted_at,updated_at');
      var bs = await fetchRows('budgets', null, 'kind,key,deleted_at,updated_at');
      var live = {}; ids.forEach(function (r) { if (!r.deleted_at) live[r.id] = 1; });
      var local = {}; S.tx.forEach(function (t) { local[t.uid] = 1; });
      var missing = 0, extra = 0, x;
      for (x in local) if (!live[x]) missing++;
      for (x in live) if (!local[x]) extra++;
      var cb = bs.filter(function (r) { return !r.deleted_at; }).length, lb = Object.keys(S.bud).length + Object.keys(S.mb).length;
      var res = { at: nowIso(), ok: missing === 0 && extra === 0 && cb === lb, missing: missing + Math.abs(cb - lb), extra: extra,
        local: { tx: S.tx.length, bud: lb }, cloud: { tx: Object.keys(live).length, bud: cb } };
      meta.lastVerify = res; saveMeta(); renderStatus();
      if (show) say(res.ok ? 'Cloud copy verified: ' + res.cloud.tx + ' transactions' : 'Cloud copy differs slightly. Try "Sync now".', 5000);
      return res;
    } catch (e) { if (show) say('Could not check right now: ' + friendly(e), 5000); return null; }
  }

  /* ------------------------------------------------------------ sync driver */
  var run = null, again = false, timer = null, backoff = 0;
  function schedule(ms) { clearTimeout(timer); timer = setTimeout(function () { syncNow('timer'); }, ms == null ? 600 : ms); }
  function syncNow(reason) {
    if (!ENABLED || !sb) return Promise.resolve();
    if (run) { again = true; return run; }
    if (!user || !navigator.onLine) { renderStatus(); return Promise.resolve(); }
    run = doSync(reason).then(function () { }, function () { }).then(function () {
      run = null; renderStatus();
      if (again) { again = false; schedule(300); }
    });
    renderStatus();
    return run;
  }
  async function doSync() {
    ui.error = null;
    try {
      var linked = null;
      if (meta.owner !== user.id) {
        linked = await linkAndMerge();
        await push(); await pull();
        var v = await verify(false);
        say('Cloud sync is on. ' + (v && v.ok ? 'Verified: ' + v.cloud.tx + ' transactions saved to your account.' : 'Your data is being saved to your account.'), 6000);
      } else {
        reconcile();
        var changed = await pull();
        var pushed = await push();
        if (pushed) changed = (await pull()) || changed;
        if (changed) refreshApp();
      }
      backoff = 0; meta.lastSync = nowIso(); saveMeta();
    } catch (e) {
      if (e.kind === 'auth') {
        ui.error = 'Your session needs refreshing. Sign in again if this continues.';
        try { await sb.auth.refreshSession(); } catch (x) { /* handled by auth events */ }
      } else if (e.kind === 'network') ui.error = 'Cannot reach the cloud. Your changes are kept on this device.';
      else ui.error = 'The cloud returned an error (' + (e.message || 'unknown') + '). Your changes are kept on this device.';
      backoff++;
      if (navigator.onLine) schedule(Math.min(60000, 2000 * Math.pow(2, backoff)));
      throw e;
    }
  }
  function subscribe() {
    unsubscribe();
    if (!sb || !user) return;
    try {
      var nudge = function () { schedule(250); };
      chan = sb.channel('sw-' + user.id)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'transactions', filter: 'user_id=eq.' + user.id }, nudge)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'budgets', filter: 'user_id=eq.' + user.id }, nudge)
        .subscribe(function (status) { rtStatus = status; var v = $q('v-acc'); if (v && v.classList.contains('on')) renderAccount(); });
    } catch (e) { rtStatus = 'off'; }
  }
  function unsubscribe() { try { if (chan && sb) sb.removeChannel(chan); } catch (e) { /* ignore */ } chan = null; rtStatus = 'off'; }

  /* -------------------------------------------- account page button handlers */
  function addBack(i) {
    var c = meta.conflicts[i]; if (!c || !c.t.date) { dismiss(i); return; }
    S.tx.push(Object.assign({ id: S.seq++ }, c.t)); meta.conflicts.splice(i, 1);
    save(); render(); renderStatus(); say('Added back as a new transaction');
  }
  function dismiss(i) { meta.conflicts.splice(i, 1); saveMeta(); renderStatus(); }
  async function showHistory() {
    var box = $q('sw-hist'); if (!box) return;
    box.innerHTML = '<p class="mut">Loading\u2026</p>';
    try {
      var rows = must(await sb.from('transaction_history').select('*').order('saved_at', { ascending: false }).limit(15));
      window.SWSync._hist = rows;
      if (!rows.length) { box.innerHTML = '<p class="mut">No older versions yet. They appear here when you edit or delete a transaction.</p>'; return; }
      box.innerHTML = '<ul style="list-style:none;padding:0;margin:8px 0 0">' + rows.map(function (r, i) {
        var v = r.version || {};
        return '<li class="row" style="justify-content:space-between;margin:6px 0"><span>' + esc2(v.name) + ' \u00b7 \u20b9' + esc2(v.amount) + ' \u00b7 ' + esc2(v.tx_date) +
          ' <span class="mut">(' + esc2(r.reason) + ', ' + esc2(fmtTime(r.saved_at)) + ')</span></span><button class="btn ghost sm" onclick="SWSync.restoreHist(' + i + ')">Add back</button></li>';
      }).join('') + '</ul>';
    } catch (e) { box.innerHTML = '<p class="mut">Could not load right now: ' + esc2(friendly(e)) + '</p>'; }
  }
  function restoreHist(i) {
    var r = (window.SWSync._hist || [])[i]; if (!r || !r.version) return;
    S.tx.push(Object.assign({ id: S.seq++ }, fromRow(r.version))); save(); render(); say('Added back as a new transaction');
  }
  function downloadSafety() {
    try { var s = JSON.parse(localStorage.getItem(SAFETY_KEY)); download('spendwise-backup-before-sync.json', JSON.stringify(s.data)); } catch (e) { say('No safety backup found'); }
  }

  /* ------------------------------------------------------------- public API */
  window.SWSync = {
    // hooks used by the app's save()
    beforeSave: function () { if (ENABLED) reconcile(); },
    afterSave: function () { if (!ENABLED) return; saveMeta(); renderStatus(); if (user) schedule(700); },
    // used by wipe() / restore() warnings
    isLinked: function () { return !!(ENABLED && meta.owner); },
    // UI
    openAuth: openAuth, closeAuth: closeAuth, setMode: setMode, togglePw: togglePw, submitAuth: submitAuth,
    signOut: signOut, signOutClear: signOutClear, foreignContinue: foreignContinue, foreignCancel: foreignCancel,
    syncNow: syncNow, verify: verify, addBack: addBack, dismiss: dismiss, showHistory: showHistory, restoreHist: restoreHist,
    downloadSafety: downloadSafety, goAccount: goAccount,
    debug: function () { return { meta: meta, user: user, pending: pendingCount(), rt: rtStatus }; }
  };

  /* ------------------------------------------------------------------ start */
  function start() {
    var chip = $q('sw-chip');
    if (chip) {
      chip.addEventListener('click', goAccount);
      chip.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goAccount(); } });
    }
    var navAcc = document.querySelector('aside button[data-v="acc"]');
    if (navAcc) navAcc.addEventListener('click', renderAccount);   // draw the Account page whenever it is opened
    if (ENABLED) {
      try { reconcile(); writeLocal(); } catch (e) { /* ignore */ }  // give existing records their ids and keep them
      initAuth();
      window.addEventListener('online', function () { renderStatus(); syncNow('online'); });
      window.addEventListener('offline', renderStatus);
      document.addEventListener('visibilitychange', function () { if (!document.hidden) syncNow('visible'); });
      setInterval(function () { if (!document.hidden && user && navigator.onLine) syncNow('poll'); }, 45000);
    }
    renderStatus(); renderAccount();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
