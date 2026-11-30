// CSE Companion start-up gate. The question bank and notes are NOT in this page: they are encrypted files in ./data/.
// This script asks the server for the decryption key (only a signed-in person with a live trial / paid year gets it),
// keeps the key on the device so the app works offline, decrypts the files and then starts the app.
(function(){
"use strict";
var CFG = __CFG__;   // {api, fb, ver, man:{id:file}, kv}
window.__cseGate = 1;
var DB = "cse.lock", SHOW = false, auth = null, fbm = null, user = null;

function $(id){ return document.getElementById(id); }
function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
function idb(mode, fn){
  return new Promise(function(res, rej){
    var r = indexedDB.open(DB, 1);
    r.onupgradeneeded = function(){ r.result.createObjectStore("k"); };
    r.onerror = function(){ rej(r.error); };
    r.onsuccess = function(){ try{ var t = r.result.transaction("k", mode), q = fn(t.objectStore("k")); t.oncomplete = function(){ res(q && q.result); }; t.onerror = function(){ rej(t.error); }; }catch(e){ rej(e); } };
  });
}
function getKey(){ return idb("readonly", function(s){ return s.get("key"); }).catch(function(){ return null; }); }
function putKey(v){ return idb("readwrite", function(s){ return v ? s.put(v, "key") : s.delete("key"); }).catch(function(){}); }

// ---- the screen shown while the person has to sign in / pay / reconnect ----
var CSS = "#cseGate{position:fixed;inset:0;z-index:2147483000;background:#04161d;color:#e6fbf8;display:flex;align-items:center;justify-content:center;padding:24px;text-align:center;font:16px/1.5 -apple-system,system-ui,Segoe UI,sans-serif}" +
  "#cseGate .g{max-width:380px;width:100%}#cseGate img{width:72px;height:72px;border-radius:18px;margin-bottom:14px}" +
  "#cseGate h1{font:600 26px/1.2 Georgia,serif;margin:0 0 8px}#cseGate p{margin:0 0 16px;opacity:.85}" +
  "#cseGate button{display:block;width:100%;min-height:50px;margin:10px 0;padding:12px 18px;border:0;border-radius:14px;font:700 16px -apple-system,system-ui,sans-serif;background:#2de6d6;color:#04262c;cursor:pointer}" +
  "#cseGate button.s{background:transparent;color:#2de6d6;border:1px solid #2de6d655}#cseGate button[disabled]{opacity:.55}" +
  "#cseGate .e{color:#ff9a9a;font-size:14px;min-height:20px}#cseGate .f{font-size:12px;opacity:.7;margin-top:18px}#cseGate a{color:#46c8b9}";
var busyT = 0, quietT = 0, retryOnline = false;
function gate(h, p, btns, err){
  clearTimeout(busyT); clearTimeout(quietT);
  var sp = $("splash"); if(sp && sp.parentNode){ sp.parentNode.removeChild(sp); document.documentElement.className = document.documentElement.className.replace(/\bsp-on\b/, ""); }
  if(!SHOW){ SHOW = true; var st = document.createElement("style"); st.textContent = CSS; document.head.appendChild(st); var d = document.createElement("div"); d.id = "cseGate"; document.body.appendChild(d); }
  var el = $("cseGate");
  el.innerHTML = '<div class="g"><img src="./icon-192.png" alt=""><h1></h1><p></p><div id="gb"></div><div class="e" id="ge" role="alert"></div><div class="f"><a href="./terms.html">Terms</a> · <a href="./refund.html">Refunds</a> · <a href="./privacy.html">Privacy</a></div></div>';
  el.querySelector("h1").textContent = h; el.querySelector("p").textContent = p; $("ge").textContent = err || "";
  btns.forEach(function(b){ var x = document.createElement("button"); x.type = "button"; x.textContent = b[0]; if(b[2]) x.className = "s"; x.addEventListener("click", function(){ x.disabled = true; Promise.resolve(b[1]()).then(function(){ x.disabled = false; }, function(e){ x.disabled = false; var g = $("ge"); if(g && e && e.message && !e.code) g.textContent = e.message; }); }); $("gb").appendChild(x); });
}
// While the app is opening, the start-up animation (splash) keeps playing: no text screen, no flicker. Only a real question (sign in, pay, a problem) replaces it.
function busy(msg){
  clearTimeout(busyT); clearTimeout(quietT);
  // no splash (the app was reopened in the same visit): show nothing at first, so a fast open never flashes a text screen; the words appear only if it is slow
  if(!($("splash") && !SHOW) && SHOW) gate("CSE Companion", msg, []);
  else if(!$("splash")) quietT = setTimeout(function(){ if(running && !window.__cseReadyAt) gate("CSE Companion", msg, []); }, 1800);
  busyT = setTimeout(function(){ if(running) gate("Still working…", "This is taking longer than usual. Your plan and progress are safe.", [["Try again", function(){ location.reload(); }]]); }, 25000);
}
function hideGate(){ autoTry = 0; clearTimeout(busyT); clearTimeout(quietT); retryOnline = false; var el = $("cseGate"); if(el && el.parentNode) el.parentNode.removeChild(el); }

// ---- Firebase sign-in (same project and same saved session as the app) ----
function loadFb(){
  if(fbm) return Promise.resolve(fbm);
  var imp = new Function("u", "return import(u)"), b = "https://www.gstatic.com/firebasejs/" + CFG.ver + "/";
  return Promise.all([imp(b + "firebase-app.js"), imp(b + "firebase-auth.js")]).then(function(x){
    fbm = {app: x[0], auth: x[1]}; auth = fbm.auth.getAuth(fbm.app.initializeApp(CFG.fb));
    try{ fbm.auth.getRedirectResult(auth).catch(function(){}); }catch(e){}   // warms up the sign-in window so iPhone Safari lets it open when the button is tapped
    return fbm;
  });
}
function whoami(){   // the signed-in person (a saved session comes back within a moment), or null
  return loadFb().then(function(m){
    return new Promise(function(res){
      var done = false, off = m.auth.onAuthStateChanged(auth, function(u){ if(done) return; done = true; try{ off(); }catch(e){} res(u || null); });
      setTimeout(function(){ if(!done){ done = true; res(null); } }, 6000);
    });
  });
}
function signIn(){
  return loadFb().then(function(m){
    var prov = new m.auth.GoogleAuthProvider();
    return m.auth.signInWithPopup(auth, prov).catch(function(e){
      var c = e && e.code;
      if(c === "auth/popup-blocked" || c === "auth/operation-not-supported-in-this-environment" || c === "auth/web-storage-unsupported"){
        // iPhone / iPad: the redirect way loses its state there ("missing initial state"), so ask for the sign-in window to be allowed instead
        if(/iPad|iPhone|iPod/.test(navigator.userAgent || "") || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)){ var er = new Error("Your browser blocked the sign-in window. Allow pop-ups for csecompanion.in (Settings, Safari), then tap again."); throw er; }
        return m.auth.signInWithRedirect(auth, prov);
      }
      if(c === "auth/popup-closed-by-user" || c === "auth/cancelled-popup-request") return null;
      throw e;
    });
  }).then(function(){ return run(); });
}

// ---- asking the server for the key ----
var playNote = "";   // what this app window saw when it asked Google Play (sent along so a failed purchase can be traced)
var payNote = "";   // what went wrong in the purchase sheet in this window (kept, so a later check does not hide it)
var otherTokens = [];   // every purchase code Play listed for this app (an old ended one can sit next to the live one)
var boughtToken = "";   // the purchase code of a purchase made in this very window
function playErr(step, e){ return "Play " + step + " " + String((e && e.name) || e).slice(0, 30) + " " + String((e && e.message) || "").slice(0, 60); }
function playToken(){   // inside the Android app: the Google Play subscription, if there is one
  if(!window.getDigitalGoodsService){ playNote = "this window has no Google Play billing"; return Promise.resolve(boughtToken); }
  var tries = 0;
  function attempt(){   // Play's billing service can need a moment to connect: ask up to three times
    return window.getDigitalGoodsService("https://play.google.com/billing").then(function(svc){
      return svc.listPurchases().then(function(l){ var ms = (l || []).filter(function(p){ return p.itemId === "cse_companion_yearly"; }), m = ms[0]; otherTokens = ms.map(function(p){ return p.purchaseToken; }); playNote = m ? "" : "Play listed " + (l || []).length + " purchases, none for this app"; return boughtToken || (m ? m.purchaseToken : ""); }, function(e){ throw {step: "list", e: e}; });
    }, function(e){ throw {step: "start", e: e}; }).catch(function(x){
      if(++tries < 3) return sleep(1500).then(attempt);
      playNote = playErr(x && x.step || "billing", x && x.e || x); return boughtToken;
    });
  }
  return attempt();
}
function trialHint(){ try{ var s = JSON.parse(localStorage.getItem("dossier.sub.v1") || "null"); return s && +s.t0 > 0 ? +s.t0 : 0; }catch(e){ return 0; } }
function post(path, body, tok){
  return fetch(CFG.api + path, {method: "POST", headers: {"Content-Type": "application/json", Authorization: "Bearer " + tok}, body: JSON.stringify(body || {})}).then(function(r){
    return r.json().catch(function(){ return {}; }).then(function(j){ if(!r.ok){ var e = new Error(j.error || ("Error " + r.status)); e.status = r.status; e.locked = !!j.locked; e.why = j.why || ""; throw e; } return j; });
  });
}
function fetchKey(){
  return user.getIdToken().then(function(tok){
    return playToken().then(function(pt){ return post("/contentKey", {playToken: pt, playTokens: otherTokens.filter(function(t){ return t && t !== pt; }).slice(0, 5), playNote: (payNote ? payNote + " | " : "") + playNote, trialStart: trialHint()}, tok); });
  }).then(function(j){ var rec = {key: j.key, until: j.until, v: j.v, uid: user.uid, via: j.via || "", mark: j.mark || ""}; return putKey(rec).then(function(){ noteEnt(rec); return rec; }); });
}

// ---- paying when the trial is over (the same two ways the app offers) ----
function loadRzp(){ if(window.Razorpay) return Promise.resolve(); return new Promise(function(res, rej){ var s = document.createElement("script"); s.src = "https://checkout.razorpay.com/v1/checkout.js"; s.onload = res; s.onerror = function(){ rej(new Error("load")); }; document.head.appendChild(s); }); }
function payWeb(){
  return user.getIdToken().then(function(tok){
    return post("/order", {}, tok).then(function(o){
      return loadRzp().then(function(){ return new Promise(function(res, rej){
        var rz = new window.Razorpay({key: o.keyId, order_id: o.orderId, amount: o.amount, currency: o.currency, name: "CSE Companion", description: "One year of CSE Companion", prefill: {email: user.email || "", name: user.displayName || ""}, theme: {color: "#46C8B9"}, handler: function(r){ res(r); }, modal: {ondismiss: function(){ rej({dismissed: true}); }}});
        if(rz.on) rz.on("payment.failed", function(){ rej({failed: true}); });
        rz.open();
      }); });
    }).then(function(r){ return post("/verify", {orderId: r.razorpay_order_id, paymentId: r.razorpay_payment_id, signature: r.razorpay_signature}, tok); });
  }).then(function(){ return run(); }, function(e){
    if(e && e.dismissed) return;
    return lockedScreen(e && e.failed ? "The payment did not go through. You have not been charged." : (e && e.status === 409 && e.message) ? e.message : "We could not confirm the payment. If money was taken it is added within a few minutes; reopen the app to check.");
  });
}
function payPlay(){
  // ask the server first: if this account has meanwhile got a paid year (website or Play), open the app instead of selling a second one
  return Promise.race([fetchKey().then(function(){ return 1; }, function(){ return 0; }), sleep(2500).then(function(){ return 0; })]).then(function(paid){ return paid ? run() : payPlayNow(); });   // short wait, so the Play sheet still opens from the tap
}
function payPlayNow(){
  var step = "start";
  return window.getDigitalGoodsService("https://play.google.com/billing").then(function(svc){
    step = "sheet";
    var req = new PaymentRequest([{supportedMethods: "https://play.google.com/billing", data: {sku: "cse_companion_yearly"}}], {total: {label: "Total", amount: {currency: "INR", value: "0"}}});
    return req.show().then(function(res){
      step = "after";
      var t = res.details && res.details.purchaseToken; if(t) boughtToken = t;   // used right away: Play may not list a purchase that was made a second ago
      var done = Promise.race([Promise.resolve(res.complete("success")).catch(function(){}), new Promise(function(r){ setTimeout(r, 4000); })]);   // close the Play sheet first: it must never wait on us
      var ack = t ? Promise.race([svc.acknowledge(t, "onetime").catch(function(){}), new Promise(function(r){ setTimeout(r, 4000); })]).then(function(){ return user.getIdToken().then(function(tok){ return post("/playAck", {token: t}, tok); }).catch(function(){}); }) : 0;   // the server confirms it too: Play cancels an unconfirmed purchase
      return Promise.all([done, ack]);
    });
  }).then(function(){ return run(); }, function(e){
    if(e && e.name === "AbortError"){ payNote = "the Play sheet was closed at step " + step; return; }
    payNote = playErr(step, e);   // then ask the server anyway: the purchase may have gone through
    return run();
  });
}
function hush(){   // the app may still be running behind the paywall (opened from the background): stop its sound
  try{ if(typeof window.ambStop === "function") window.ambStop(); }catch(e){}
  try{ Array.prototype.forEach.call(document.querySelectorAll("audio,video"), function(m){ try{ m.pause(); }catch(e){} }); }catch(e){}
}
function lockedScreen(err){
  hush();
  var inApp = !!window.getDigitalGoodsService && (function(){ try{ return !window.matchMedia("(display-mode: browser)").matches; }catch(e){ return false; } })();
  var b = [[inApp ? "Subscribe on Google Play" : "Pay for one year", inApp ? payPlay : payWeb], ["Check again", function(){ return run(); }, 1]];
  gate("Your trial is complete", "Your plan, progress and streak are saved. Pick up exactly where you left off.", b, err);
}

// ---- downloading and decrypting the data files ----
function importKey(b64){ return crypto.subtle.importKey("raw", Uint8Array.from(atob(b64), function(c){ return c.charCodeAt(0); }), "AES-GCM", false, ["decrypt"]); }
function decrypt(key, buf){
  var u = new Uint8Array(buf);
  return crypto.subtle.decrypt({name: "AES-GCM", iv: u.slice(0, 12)}, key, u.slice(12)).then(function(plain){
    return new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  });
}
function decryptRaw(key, buf){ var u = new Uint8Array(buf); return crypto.subtle.decrypt({name: "AES-GCM", iv: u.slice(0, 12)}, key, u.slice(12)); }   // media files: encrypted, not compressed
// Figures: <img data-lsrc="./img/..."> are fetched as encrypted files, opened with the key and shown from memory.
function startImages(){
  var seen = new WeakSet(), cache = null;
  function open(){ return cache || (cache = (window.caches ? caches.open("cse-media") : Promise.resolve(null)).catch(function(){ return null; })); }
  function load(img){
    if(seen.has(img)) return; seen.add(img);
    var u = (img.getAttribute("data-lsrc") || "").replace(/\.[a-z0-9]+$/i, ".bin");
    open().then(function(c){
      return (c ? c.match(u) : Promise.resolve(null)).then(function(hit){ return hit || fetch(u).then(function(r){ if(!r.ok) throw new Error("img"); if(c) c.put(u, r.clone()).catch(function(){}); return r; }); });
    }).then(function(r){ return r.arrayBuffer(); }).then(window.__cseDecRaw).then(function(plain){
      var url = URL.createObjectURL(new Blob([plain], {type: "image/webp"}));
      img.src = url; var a = img.parentNode; if(a && a.tagName === "A") a.href = url;
    }).catch(function(){ seen.delete(img); });
  }
  function scan(root){ if(root.querySelectorAll) Array.prototype.forEach.call(root.querySelectorAll("img[data-lsrc]"), load); if(root.getAttribute && root.getAttribute("data-lsrc")) load(root); }
  new MutationObserver(function(ms){ ms.forEach(function(m){ Array.prototype.forEach.call(m.addedNodes, function(n){ if(n.nodeType === 1) scan(n); }); }); }).observe(document.documentElement, {childList: true, subtree: true});
  scan(document);
}
function fetchRetry(url){ return fetch(url).catch(function(){ return sleep(1200).then(function(){ return fetch(url); }); }).catch(function(e){ e.net = true; throw e; }); }   // one quiet second try on a network hiccup
var preFiles = null;   // the data files start downloading while the saved key is still being read
function files(){
  var ids = Object.keys(CFG.man);
  return (window.caches ? caches.open("cse-data") : Promise.resolve(null)).catch(function(){ return null; }).then(function(c){
    var out = {};
    return Promise.all(ids.map(function(id){
      var url = "./data/" + CFG.man[id];
      return (c ? c.match(url) : Promise.resolve(null)).then(function(hit){ return hit || fetchRetry(url).then(function(r){ if(!r.ok){ var er = new Error("download"); er.http = r.status; throw er; } if(c) c.put(url, r.clone()).catch(function(){}); return r; }); })
        .then(function(r){ return r.arrayBuffer(); }).then(function(b){ out[id] = b; });
    })).then(function(){
      if(c) c.keys().then(function(ks){ ks.forEach(function(k){ var f = k.url.split("/data/")[1]; if(f && Object.keys(CFG.man).every(function(i){ return CFG.man[i] !== f; })) c.delete(k); }); }).catch(function(){});
      return out;
    });
  });
}
// An invisible tag that belongs to this account is hidden in the long explanatory text of the daily, quiz and Crux files, so text copied out of the app and shared can be traced back to the account.
// Only long plain-text fields get it (never question stems or anything that is matched or compared), and it does not change how anything looks.
// Everything the app opens with window.__cseDec comes out tagged.
var WM_KEYS = {news:1, ul:1, rows:1, p:1, d:1, why:1, insight:1};
function wmEncode(hex){ var z = "\u2060"; for(var i=0;i<hex.length;i++){ var n = parseInt(hex.charAt(i), 16); for(var b=3;b>=0;b--) z += (n>>b & 1) ? "\u200c" : "\u200b"; } return z + "\u2060"; }
function wmStr(s, tag){
  if(typeof s!=="string" || s.length<120 || s.indexOf("<")>=0) return s;
  var a = s.indexOf(". ", 20); if(a<0 || a>s.length-40) a = s.indexOf(" ", 20); if(a<0) return s;
  var e = s.lastIndexOf(" ", s.length-12); if(e<=a) return s.slice(0, a+1)+tag+s.slice(a+1);
  return s.slice(0, a+1)+tag+s.slice(a+1, e+1)+tag+s.slice(e+1);
}
function wmTree(o, key, tag){
  if(typeof o==="string") return WM_KEYS[key] ? wmStr(o, tag) : o;
  if(Array.isArray(o)){ for(var i=0;i<o.length;i++) o[i] = wmTree(o[i], key, tag); return o; }
  if(o && typeof o==="object"){ for(var k in o) if(Object.prototype.hasOwnProperty.call(o, k)) o[k] = wmTree(o[k], k, tag); }
  return o;
}
function wmApply(o){ var m = window.__cseMark; return /^[0-9a-f]{6}$/.test(m || "") ? wmTree(o, "", wmEncode(m)) : o; }
function wmText(t){ var m = window.__cseMark; if(!/^[0-9a-f]{6}$/.test(m || "")) return t; try{ return JSON.stringify(wmTree(JSON.parse(t), "", wmEncode(m))); }catch(e){ return t; } }
function noteEnt(rec){
  window.__cseUntil = rec ? rec.until : 0;
  window.__cseMark = (rec && /^[0-9a-f]{6}$/.test(rec.mark || "")) ? rec.mark : "";   // the hidden tag of this account (the app hides it in the long text it shows)   // tell the app when the server has verified a payment (Google Play can fail to list a purchase the server can see)
  window.__cseServerPaid = (rec && (rec.via === "play" || rec.via === "web") && rec.until > Date.now()) ? rec.until : 0;
  try{ window.dispatchEvent(new Event("cse-paid")); }catch(e){}   // the app listens and re-checks its own subscription screen
}
function recheck(){ return (user && navigator.onLine !== false) ? fetchKey().then(function(){}, function(e){ if(e && e.status === 402){ noteEnt(null); return putKey(null); } if(e && e.status === 401) return putKey(null); }) : Promise.resolve(); }
window.__cseRecheck = recheck;   // the app calls this from its Restore button
function launch(rec, who){
  noteEnt(rec);
  busy("Opening your study space…");
  return importKey(rec.key).then(function(key){
    window.__cseDec = function(buf){ return decrypt(key, buf).then(wmText); };   // the app opens the daily / quiz / Crux files with this
    window.__cseDecRaw = function(buf){ return decryptRaw(key, buf); };   // and the sounds and figures with this
    var pf = preFiles; preFiles = null;
    return (pf || files()).catch(function(){ return files(); }).then(function(bufs){
      return Promise.all(Object.keys(bufs).map(function(id){ return decrypt(key, bufs[id]).then(function(t){ return [id, t]; }); }));
    });
  }).then(function(list){
    var code = {};
    list.forEach(function(x){ if(/^c-\d+$/.test(x[0])){ code[x[0].slice(2)] = x[1]; return; } var s = document.createElement("script"); s.type = "application/json"; s.id = x[0]; s.textContent = x[1]; document.body.appendChild(s); });
    list = null; hideGate(); window.__cseGate = 0; startImages();
    var codes = Array.prototype.slice.call(document.querySelectorAll('script[type="text/x-cse"]'));
    var late = [], ael = window.addEventListener;   // the page has already loaded: run "load" listeners right away
    if(document.readyState === "complete") window.addEventListener = function(t, f, o){ if(t === "load"){ late.push(f); return; } return ael.call(this, t, f, o); };
    codes.forEach(function(c){ var s = document.createElement("script"); s.text = c.hasAttribute("data-c") ? code[c.getAttribute("data-c")] : c.textContent; c.parentNode.replaceChild(s, c); });
    window.addEventListener = ael; late.forEach(function(f){ try{ f.call(window, new Event("load")); }catch(e){} });
    var ticks = 0;   // once a minute while the app is open: tell the app to re-judge the paywall; ask the server when the paid time is up (to renew or lock) and every 10 minutes (a refund)
    function tick(){
      ticks++;
      var due = window.__cseUntil && Date.now() >= window.__cseUntil - 20000;
      if(due || ticks % 10 === 0) recheck();
      try{ window.dispatchEvent(new Event("cse-paid")); }catch(e){}
    }
    setInterval(tick, 60000);
    document.addEventListener("visibilitychange", function(){ if(document.visibilityState === "visible") tick(); });
    // renew the key quietly (or take it away if the trial ended or the year was refunded)
    setTimeout(function(){ Promise.resolve(who).then(function(){ if(user && navigator.onLine !== false) return fetchKey().catch(function(e){ if(e && (e.status === 402 || e.status === 401)){ putKey(null); } }); }); }, (rec.via === undefined || !rec.mark) ? 1500 : 15000);   // the subscription is checked quietly in the background
  });
}

// A short hiccup (the phone briefly says "offline" right as the app starts, one slow reply) must never show a problem screen:
// wait / retry quietly first, and only say something if it lasts.
var autoTry = 0;
function waitOnline(ms){
  return new Promise(function(res){
    if(navigator.onLine !== false){ res(true); return; }
    var t0 = Date.now(), iv = setInterval(function(){ if(navigator.onLine !== false){ clearInterval(iv); res(true); } else if(Date.now() - t0 >= ms){ clearInterval(iv); res(false); } }, 250);
  });
}
function tryAgain(){ autoTry = 2; return run(); }
function trouble(e){
  if(autoTry < 2){ autoTry++; setTimeout(run, 1500 * autoTry); return; }
  retryOnline = true; gate("Could not open the app", "Check your internet connection and try again.", [["Try again", tryAgain]], (e && e.message) || "");
}
function heal(){
  try{ if(sessionStorage.getItem("cse.heal")) return false; sessionStorage.setItem("cse.heal", "1"); }catch(e){ return false; }
  var jobs = [];
  try{ if(window.caches) jobs.push(caches.keys().then(function(ks){ return Promise.all(ks.filter(function(k){ return k.indexOf("cse-data") === 0 || k.indexOf("cse-companion") === 0; }).map(function(k){ return caches.delete(k); })); })); }catch(e){}
  try{ if(navigator.serviceWorker) jobs.push(navigator.serviceWorker.getRegistrations().then(function(rs){ return Promise.all(rs.map(function(r){ return r.unregister(); })); })); }catch(e){}
  Promise.all(jobs.map(function(j){ return j.catch(function(){}); })).then(function(){ location.reload(); });
  return true;
}
window.addEventListener("online", function(){ if(retryOnline && !running) run(); });
var running = false;
function run(){
  if(running) return Promise.resolve(); running = true;
  var fin = function(){ running = false; };
  return getKey().then(function(rec){
    if(rec && rec.until > Date.now() && rec.v === CFG.kv){
      var who = whoami().catch(function(){ return null; }).then(function(u){ user = u; return u; });   // saved key: the app opens at once, the person is looked up in the background
      return launch(rec, who);
    }
    busy("Checking your account…");
    return waitOnline(4000).then(function(on){
      if(!on){ retryOnline = true; gate("Connect to the internet", "Open the app once while online to unlock your study space. After that it works offline.", [["Try again", tryAgain]]); return; }
      return whoami().then(function(u){
      user = u;
      if(!u){ gate("Welcome to CSE Companion", "Sign in with Google to start your 14-day free trial. Your plan and progress are saved to your account.", [["Continue with Google", signIn]]); return; }
      return fetchKey().then(launch, function(e){
        if(e && e.locked) return lockedScreen(e.why ? "Details: " + e.why : "");
        if(e && e.status === 401){ gate("Please sign in again", "Your sign-in has expired.", [["Continue with Google", signIn]]); return; }
        trouble(e);
      });
      });
    });
  }).catch(function(e){
    // a key that no longer opens the files (changed on the server): forget it and ask again once
    // the page the phone saved is older than the files on the server (an update was just published): drop the saved copies and load the new page, once
    if(e && e.http && heal()) return;
    // a download problem never throws the saved key away; only a key that cannot open the files does
    return ((e && (e.http || e.net)) ? Promise.resolve() : putKey(null)).then(function(){ trouble(e); });
  }).then(fin, fin);
}
function startGate(){ if(window.crypto && crypto.subtle && window.DecompressionStream && window.indexedDB){ try{ preFiles = files(); preFiles.catch(function(){ preFiles = null; }); }catch(e){ preFiles = null; } run(); } else { gate("Please update your browser", "This app needs a newer version of your browser (Chrome 80+ or Safari 16.4+).", []); } }
if(document.readyState === "loading") document.addEventListener("DOMContentLoaded", startGate); else startGate();
})();
