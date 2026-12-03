// Steady — Dropbox sync of your place in each book (chapter + position), across devices.
//
// Each person connects their OWN Dropbox, so libraries stay separate. The app only has
// "App folder" access: it can see Dropbox/Apps/Steady Audiobooks and nothing else.
// Sign-in is OAuth PKCE straight from the browser — no server, no app secret.
//
// Files written:  /progress/<bookKey>.json   one small file per book
//   bookKey = hash of the book's chapter file names, so the same book added on two devices
//   matches up automatically (even if it's been renamed on one of them).
//
// Hooks the player calls (all optional/no-ops when not connected):
//   dbxSync.bookOpened()  after a book is opened → check Dropbox for a newer place
//   dbxSync.touch()       position moved while playing → throttled upload
//   dbxSync.pushNow()     pause / app hidden → upload right away
(() => {
  const APP_KEY = '4byizjg0gjt818p';
  const REDIRECT = 'https://keslerj13.github.io/steady/';
  const LSK = 'steady-dbx';
  const PUSH_EVERY = 60000;            // while playing, at most one upload a minute
  const $ = id => document.getElementById(id);
  const St = window.steady;            // read-only bridge into the player (see index.html)
  // Inside the iPhone app, Dropbox can't send sign-in back to us (it only allows https
  // redirects), so there we use Dropbox's "copy this code" sign-in instead.
  const NATIVE = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

  let tok = load();
  function load(){ try { return JSON.parse(localStorage.getItem(LSK) || 'null'); } catch(e){ return null; } }
  function save(t){ tok = t; if (t) localStorage.setItem(LSK, JSON.stringify(t)); else localStorage.removeItem(LSK); paint(); }

  const device = (() => {
    const ua = navigator.userAgent;
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
    if (/Android/.test(ua)) return 'Android';
    if (/Windows/.test(ua)) return 'Windows';
    if (/Macintosh/.test(ua)) return 'Mac';
    return 'another device';
  })();

  // ---------- PKCE sign-in ----------
  const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  const randomStr = n => b64url(crypto.getRandomValues(new Uint8Array(n)));
  const sha256 = async s => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));

  async function connect(){
    const verifier = randomStr(48), state = randomStr(16);
    localStorage.setItem(LSK + '-pkce', JSON.stringify({ verifier, state }));
    const p = new URLSearchParams({ client_id: APP_KEY, response_type: 'code', code_challenge: b64url(await sha256(verifier)),
      code_challenge_method: 'S256', token_access_type: 'offline' });
    if (NATIVE){
      // iPhone app: open Dropbox in an in-app browser sheet; Dropbox shows a code after "Allow".
      // When the sheet is closed, ask for that code.
      const url = 'https://www.dropbox.com/oauth2/authorize?' + p;
      const B = window.Capacitor.Plugins && window.Capacitor.Plugins.Browser;
      const ask = async () => {
        const code = prompt('Paste the code Dropbox showed you after you tapped Allow:');
        if (code && code.trim()) await finish(code.trim(), null);
      };
      if (B){
        const h = await B.addListener('browserFinished', () => { h.remove(); setTimeout(ask, 300); });
        alert('Dropbox will open. Sign in, tap Allow, then copy the code it shows, tap Done, and paste it into Steady.');
        await B.open({ url, presentationStyle: 'popover' });
      } else { window.open(url, '_blank'); setTimeout(ask, 800); }
    } else {
      p.set('redirect_uri', REDIRECT); p.set('state', state);
      location.href = 'https://www.dropbox.com/oauth2/authorize?' + p;
    }
  }
  async function finish(code, redirect){
    const pk = JSON.parse(localStorage.getItem(LSK + '-pkce') || 'null');
    if (!pk) throw new Error('sign-in expired — tap Connect Dropbox again');
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: APP_KEY, code_verifier: pk.verifier });
    if (redirect) body.set('redirect_uri', redirect);
    try {
      const r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', body });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error_description || j.error || ('HTTP ' + r.status));
      save({ access: j.access_token, refresh: j.refresh_token, exp: Date.now() + (j.expires_in - 60) * 1000 });
      localStorage.removeItem(LSK + '-pkce');
      setStatus('Connected ✓');
      await bookOpened();   // check Dropbox FIRST — never let a fresh device overwrite a further-along place
    } catch(e){ setStatus(''); alert('Couldn’t connect Dropbox: ' + (e.message || e)); }
  }
  // Coming back from Dropbox's sign-in page (web): ?code=…&state=…
  async function handleRedirect(){
    const q = new URLSearchParams(location.search);
    if (!q.has('code') && !q.has('error')) return;
    history.replaceState(null, '', location.pathname);           // tidy the address bar
    if (q.has('error')){ if (q.get('error') !== 'access_denied') alert('Dropbox sign-in failed: ' + (q.get('error_description') || q.get('error'))); return; }
    const pk = JSON.parse(localStorage.getItem(LSK + '-pkce') || 'null');
    if (!pk || pk.state !== q.get('state')){ alert('That Dropbox sign-in didn’t match this app — tap Connect Dropbox again.'); return; }
    setStatus('Connecting…');
    await finish(q.get('code'), REDIRECT);
  }

  function disconnect(){
    if (!confirm('Stop syncing with Dropbox on this device? (Nothing is deleted — your saved places stay in Dropbox.)')) return;
    save(null); setStatus('');
  }

  async function token(){
    if (!tok) return null;
    if (Date.now() < tok.exp) return tok.access;
    const r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST',
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok.refresh, client_id: APP_KEY }) });
    if (r.status === 400 || r.status === 401){ save(null); setStatus('Dropbox disconnected — tap Connect to sign in again'); return null; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    save(Object.assign({}, tok, { access: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 }));
    return tok.access;
  }

  // ---------- Dropbox file calls ----------
  // Dropbox-API-Arg must be ASCII; our paths are hex, but escape anyway.
  const argHeader = o => JSON.stringify(o).replace(/[\u007f-￿]/g, c => '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4));
  async function download(path){
    const t = await token(); if (!t) return null;
    const r = await fetch('https://content.dropboxapi.com/2/files/download', { method: 'POST',
      headers: { Authorization: 'Bearer ' + t, 'Dropbox-API-Arg': argHeader({ path }) } });
    if (r.status === 409) return null;            // not found = never synced yet
    if (r.status === 401){ tok.exp = 0; return null; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }
  async function upload(path, obj, keepalive){
    const t = await token(); if (!t) return;
    const r = await fetch('https://content.dropboxapi.com/2/files/upload', { method: 'POST', keepalive: !!keepalive,
      headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/octet-stream',
                 'Dropbox-API-Arg': argHeader({ path, mode: 'overwrite', mute: true }) },
      body: JSON.stringify(obj) });
    if (r.status === 401) tok.exp = 0;
    if (!r.ok) throw new Error('HTTP ' + r.status);
  }

  // ---------- which book is this? ----------
  async function bookKey(){
    const a = St.active, t = St.tracks;
    if (!a || !t || !t.length) return null;
    if (a.syncKey) return a.syncKey;
    const names = t.map(x => (x.name || '').toLowerCase()).join('\n');
    a.syncKey = b64url(await sha256(t.length + '\n' + names)).slice(0, 22).replace(/[^A-Za-z0-9]/g, 'x');
    return a.syncKey;
  }
  const pathFor = k => '/progress/' + k + '.json';

  // ---------- push (this device → Dropbox) ----------
  let lastPushAt = 0, pushTimer = null, pushing = false;
  function snapshot(){
    const a = St.active; if (!a) return null;
    return { index: a.index || 0, time: Math.floor(a.time || 0), count: a.count, title: a.title,
             updatedAt: a.posAt || Date.now(), device };
  }
  async function pushNow(force, keepalive){
    clearTimeout(pushTimer); pushTimer = null;
    const a = St.active;
    if (!tok || !a || pushing) return;
    if (!force && (a.posAt || 0) <= lastPushAt) return;      // nothing new since the last upload
    const k = await bookKey(); if (!k) return;
    const snap = snapshot();
    pushing = true;
    try { await upload(pathFor(k), snap, keepalive); lastPushAt = snap.updatedAt; setStatus('Connected · last synced just now'); }
    catch(e){ setStatus('Sync paused (offline?) — will retry'); }
    finally { pushing = false; }
  }
  function touch(){
    if (!tok || !St.active) return;
    St.active.posAt = Date.now();
    if (!pushTimer) pushTimer = setTimeout(() => pushNow(false), Math.max(5000, PUSH_EVERY - (Date.now() - lastPushAt)));
  }

  // ---------- pull (Dropbox → this device) ----------
  let offer = null;
  const fmtT = s => { s = Math.floor(s || 0); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
  const ago = ms => { const m = Math.round((Date.now() - ms) / 60000);
    return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' hr ago' : Math.round(m / 1440) + ' days ago'; };
  async function bookOpened(){
    hideOffer();
    const a = St.active;
    if (!tok || !a) return;
    try {
      const k = await bookKey(); if (!k) return;
      const r = await download(pathFor(k));
      if (!r || St.active !== a) return;
      const localAt = a.posAt || 0;
      const samePlace = r.index === (a.index || 0) && Math.abs((r.time || 0) - (a.time || 0)) < 20;
      if (r.updatedAt > localAt + 10000 && !samePlace){
        offer = r;
        const sub = $('syncSub');
        $('syncMsg').textContent = `Continue from Chapter ${r.index + 1} · ${fmtT(r.time)}?` + (sub ? '' : ` (${r.device}, ${ago(r.updatedAt)})`);
        if (sub) sub.textContent = `Saved on ${r.device}, ${ago(r.updatedAt)}. This device is at Chapter ${(a.index || 0) + 1} · ${fmtT(a.time)}.`;
        $('syncBanner').hidden = false;
      }
      setStatus('Synced ✓');
    } catch(e){ setStatus('Sync paused (offline?)'); }
  }
  function hideOffer(){ offer = null; const b = $('syncBanner'); if (b) b.hidden = true; }
  function jump(){
    const r = offer; hideOffer();
    const a = St.active; if (!r || !a) return;
    const wasPlaying = St.isPlaying;
    St.cueTrack(Math.min(r.index, St.tracks.length - 1), r.time || 0, wasPlaying);
    a.posAt = r.updatedAt; lastPushAt = r.updatedAt;
    if (St.flushProgress) St.flushProgress();
  }

  // ---------- UI ----------
  function setStatus(m){ const el = $('dbxStatus'); if (el) el.textContent = m || ''; }
  function paint(){
    const b = $('dbxBtn'); if (!b) return;
    const t = $('dbxTitle');   // redesigned row: title + status line inside the button
    if (t){ t.textContent = tok ? 'Dropbox sync is on' : 'Connect Dropbox'; if (!tok) setStatus('Keep your place in sync between devices'); }
    else b.textContent = tok ? '☁ Dropbox sync on — turn off' : '☁ Connect Dropbox';
  }
  function init(){
    paint();
    $('dbxBtn').addEventListener('click', () => tok ? disconnect() : connect().catch(e => alert('Couldn’t start Dropbox sign-in: ' + (e.message || e))));
    $('syncJump').addEventListener('click', jump);
    $('syncDismiss').addEventListener('click', hideOffer);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') pushNow(false, true);
      else if (!St.isPlaying){ tok = load(); paint(); bookOpened(); }   // back from another device / sign-in tab
    });
    handleRedirect();
  }

  window.dbxSync = { bookOpened, touch, pushNow: () => pushNow(false), connected: () => !!tok };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
