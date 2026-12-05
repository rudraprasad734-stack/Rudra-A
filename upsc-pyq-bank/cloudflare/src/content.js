// Content key: hands out the key that unlocks the encrypted question bank, only to a signed-in person whose
// trial or paid year is still running. The trial clock lives here (trials/<uid>), so clearing the browser does not restart it.
const DAY = 86400000, TRIAL_DAYS = 14;
const fail = (status, message, extra) => { const e = new Error(message); e.status = status; e.extra = extra; return e; };
const hex = (s) => Uint8Array.from(s.match(/../g).map((h) => parseInt(h, 16)));
const b64 = (buf) => Buffer.from(buf).toString("base64");

// the master secret is either 64 hex characters (raw bytes) or any strong text of at least 32 characters (used as it is)
export function masterBytes(master) {
  master = String(master || "");
  if (/^[0-9a-f]{64}$/i.test(master)) return hex(master);
  if (master.length >= 32 && master.length <= 512) return new TextEncoder().encode(master);
  return null;
}
export async function deriveKey(master, version) {
  const ikm = masterBytes(master);
  if (!ikm) throw fail(503, "The content lock is not set up yet.");
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode("cse-content-v" + version) }, k, 256);
  return b64(bits);
}

// A short tag that belongs to one account (6 hex characters). The app hides it, invisibly, in the long text it shows, so text copied out of the app can be traced to the account.
// Only someone who holds CONTENT_MASTER can turn a tag back into an account (see tools/trace-mark.mjs).
export async function accountMark(master, uid) {
  const ikm = masterBytes(master); if (!ikm) return "";
  const k = await crypto.subtle.importKey("raw", ikm, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode("mark:" + String(uid))));
  return Array.from(sig.slice(0, 3)).map((x) => x.toString(16).padStart(2, "0")).join("");
}

// ---- Sharing alert: an email (through a GitHub issue) when one account looks shared.
// It cannot see a leak itself (that happens outside the app). It sees one account asking for its key from many different networks or countries in a day.
// It stays off until ALERT_GITHUB_TOKEN and ALERT_REPO are set. No IP address is stored: a network is kept only as a short code that cannot be turned back into an address.
const SHARE_NETS = 10, SHARE_COUNTRIES = 3, ALERTS_PER_DAY = 20;
async function netCode(master, ip) {
  const ikm = masterBytes(master); if (!ikm) return "";
  const k = await crypto.subtle.importKey("raw", ikm, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode("net:" + String(ip))));
  return Array.from(sig.slice(0, 4)).map((x) => x.toString(16).padStart(2, "0")).join("");
}
export async function shareWatch({ env, uid, net, db, now }) {
  const repo = String(env.ALERT_REPO || ""), token = String(env.ALERT_GITHUB_TOKEN || "");
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !net || !net.ip) return;   // switched off
  const day = new Date(now + 330 * 60000).toISOString().slice(0, 10);   // the day in India
  const code = await netCode(env.CONTENT_MASTER, net.ip); if (!code) return;
  const country = /^[A-Z]{2}$/.test(net.country || "") ? net.country : "??";
  const found = await db.runTransaction(async (tx) => {
    const ref = db.doc("access/" + uid), d = await tx.get(ref);
    let v = d.exists ? d.data() : {};
    let nets = v.day === day && v.nets ? String(v.nets).split(",") : [], cs = v.day === day && v.countries ? String(v.countries).split(",") : [], alerted = v.day === day && v.alerted === true;
    const newNet = nets.indexOf(code) < 0, newCountry = cs.indexOf(country) < 0;
    if (!newNet && !newCountry) return null;   // nothing new today: no write at all
    if (newNet && nets.length < 40) nets.push(code); if (newCountry && cs.length < 12) cs.push(country);
    const hit = !alerted && (nets.length >= SHARE_NETS || cs.length >= SHARE_COUNTRIES);
    tx.set(ref, { day, nets: nets.join(","), countries: cs.join(","), alerted: alerted || hit });
    return hit ? { nets: nets.length, countries: cs.slice() } : null;
  });
  if (!found) return;
  // a daily cap, so nothing can flood your inbox
  const room = await db.runTransaction(async (tx) => { const ref = db.doc("access/_alerts"), d = await tx.get(ref); const n = d.exists && d.data().day === day ? +d.data().n || 0 : 0; if (n >= ALERTS_PER_DAY) return false; tx.set(ref, { day, n: n + 1 }); return true; });
  if (!room) return;
  const tag = await accountMark(env.CONTENT_MASTER, uid).catch(() => "");
  const body = "One account asked for its content key from **" + found.nets + " different networks** and **" + found.countries.length + " country(ies)** (" + found.countries.join(", ") + ") today (India time, " + day + ").\n\n" +
    "That can mean the account, or the key, is being shared. It can also be a student who travels or switches between Wi-Fi and mobile data, so look before you act.\n\n" +
    "- Account id: `" + uid + "`" + (tag ? "\n- Hidden text tag of this account: `" + tag + "`" : "") + "\n" +
    "- To see who it is: Firebase console > Authentication > Users > search the account id.\n\n" +
    "Nothing was blocked. No IP addresses are stored; networks are kept only as short codes.";
  const r = await fetch("https://api.github.com/repos/" + repo + "/issues", { method: "POST", headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "User-Agent": "cse-companion-alerts", "Content-Type": "application/json" }, body: JSON.stringify({ title: "Possible account or key sharing: " + uid.slice(0, 12), body }) });
  if (!r.ok) console.error("sharing alert: GitHub answered", r.status);
}

// One plain read where nothing is written (one call to Firestore instead of three for a transaction).
const readDoc = (db, path) => (db.get ? db.get(path) : db.runTransaction((tx) => tx.get(db.doc(path))));

// Short memory inside one running copy of the Worker: someone who just got a key for a paid year or a running trial is answered
// without asking the database again (an app that loops, or a person who reopens the app, costs nothing). It never keeps a refusal,
// never covers a Play purchase, and a refund or the end of a trial is seen within MEMO_MS (the same 5 minutes as the refund check).
const MEMO_MS = 5 * 60 * 1000, memo = new Map(); let keyMemo = null;
async function keyFor(master, version) {
  if (keyMemo && keyMemo.master === master && keyMemo.version === version) return keyMemo.p;
  const p = deriveKey(master, version); keyMemo = { master, version, p }; p.catch(() => { if (keyMemo && keyMemo.p === p) keyMemo = null; }); return p;
}
export function _clearMemo() { memo.clear(); keyMemo = null; }   // for the tests

async function sha(text) { return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex"); }

// db: {doc, runTransaction}; playExpiry(token) -> expiry in ms (0 when not a live subscription)
export async function contentKey({ env, uid, email, db, body, now, playExpiry, net, refundCheck }) {
  const why = [];   // short, harmless reasons shown when the answer is "locked", so a failed Play purchase can be traced
  const version = Math.max(1, parseInt(env.CONTENT_KEY_VERSION, 10) || 1);
  let until = 0, via = "";
  const noToken = !(body && (body.playToken || (Array.isArray(body.playTokens) && body.playTokens.length)));
  const memoKey = uid + "|" + version, seen = memo.get(memoKey);
  if (noToken && seen && seen.until > now && seen.at + MEMO_MS > now) { try { await shareWatch({ env, uid, net, db, now }); } catch (e) { console.error("sharing watch failed", String(e && e.message).slice(0, 80)); } return { key: await keyFor(env.CONTENT_MASTER, version), until: seen.until, via: seen.via, v: version, mark: await accountMark(env.CONTENT_MASTER, uid).catch(() => "") }; }
  let ent = await readDoc(db, "entitlements/" + uid);
  // A website payment is checked against Razorpay every 5 minutes: if it was refunded (and the refund message never reached us), the year is taken back here.
  if (refundCheck && ent.exists && +ent.data().paidUntil > now && ent.data().lastPaymentId && !(+ent.data().refundCheckedAt > now - 300000)) {
    const pid = String(ent.data().lastPaymentId);
    await db.runTransaction(async (tx) => { tx.set(db.doc("entitlements/" + uid), { refundCheckedAt: now }, { merge: true }); });
    let refunded = false; try { refunded = await refundCheck(pid); } catch (e) { console.error("refund check failed", String(e.message).slice(0, 80)); }
    if (refunded) ent = await db.runTransaction((tx) => tx.get(db.doc("entitlements/" + uid)));
  }
  const paid = ent.exists ? +ent.data().paidUntil || 0 : 0;
  if (paid > now) { until = paid; via = "web"; }
  const okTok = (t) => typeof t === "string" && /^[\w.\-]{20,2000}$/.test(t);
  const cands = [];   // every Play purchase code this account might hold (the app can list an old, ended one next to the live one)
  const addTok = (t) => { t = String(t || ""); if (t && cands.indexOf(t) < 0 && cands.length < 6) cands.push(t); };
  addTok(body && body.playToken);
  if (body && Array.isArray(body.playTokens)) body.playTokens.slice(0, 5).forEach(addTok);
  let trialSeen = null;   // the trial record, when it was already read (a running trial answers without reading the saved Play purchase)
  if (!until && !cands.length) {
    const t = await readDoc(db, "trials/" + uid);
    if (t.exists) { trialSeen = +t.data().start || now; if (trialSeen + TRIAL_DAYS * DAY > now) { until = trialSeen + TRIAL_DAYS * DAY; via = "trial"; } }
    else trialSeen = 0;   // read, and there is none yet
  }
  if (!until) {   // the one this account bought earlier is tried last (it is checked with Google again below)
    const saved = await readDoc(db, "playsubs/" + uid);
    if (saved.exists && saved.data().token) addTok(saved.data().token);
  }
  const pnote = String((body && body.playNote) || "").replace(/[^\w .,:()\/-]/g, "").slice(0, 120);   // what the app itself saw when it asked Google Play
  if (!until && !cands.length) why.push("no Google Play purchase was sent by the app" + (pnote ? " (" + pnote + ")" : ""));
  if (!until && cands.length && !cands.some(okTok)) why.push("the Play purchase code looked wrong");
  if (!until) {
    let ptoken = "", best = 0, ended = false;
    for (const t of cands.filter(okTok)) {
      const exp = await playExpiry(t, (m) => why.push(m));
      if (exp > 0 && exp <= now) ended = true;
      if (exp > now && exp > best) { best = exp; ptoken = t; }
    }
    if (!best && ended) why.push("the Play subscription has already ended");
    if (best > now) {
      const ref = db.doc("playtokens/" + await sha(ptoken));
      const owner = await db.runTransaction(async (tx) => { const d = await tx.get(ref); if (d.exists) return d.data().uid; tx.set(ref, { uid, at: now }); return uid; });
      if (owner === uid) {
        until = best; via = "play";
        await db.runTransaction(async (tx) => { tx.set(db.doc("playsubs/" + uid), { token: ptoken, at: now }); });   // remembered, so a new phone or a reinstall works even if Play cannot list purchases
      } else why.push("this Play purchase already unlocked a different account");   // one Google Play purchase unlocks one account
    }
  }
  // Testing aid: accounts listed in TEST_NO_TRIAL_EMAILS (a deploy secret, comma separated) skip the free trial, so the paywall and the payment can be tried.
  const noTrial = !!email && String(env.TEST_NO_TRIAL_EMAILS || "").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean).indexOf(email) >= 0;
  const hadPaid = !!(ent && ent.exists && ent.data().lastPaymentId);
  if (!until && !noTrial) {
    const ref = db.doc("trials/" + uid);
    const hint = +(body && body.trialStart) || 0;   // an existing trial keeps its real start; a claimed start can only shorten a trial, never extend it
    let start = trialSeen > 0 ? trialSeen : 0;
    if (!start && trialSeen === 0 && !hadPaid && db.create) {   // no trial yet: start it with one write that fails if another call started it at the same moment
      const s0 = hint > 0 && hint < now ? hint : now;
      if (await db.create("trials/" + uid, { start: s0 })) start = s0;
      else { const d = await readDoc(db, "trials/" + uid); start = d.exists ? +d.data().start || now : s0; }
    }
    if (!start && !(trialSeen === 0 && hadPaid)) start = await db.runTransaction(async (tx) => {
      const d = await tx.get(ref);
      if (d.exists) return +d.data().start || now;
      if (hadPaid) return 0;   // an account that has paid (even if it was refunded) does not get a fresh free trial
      const s = hint > 0 && hint < now ? hint : now;
      tx.set(ref, { start: s });
      return s;
    });
    const end = start + TRIAL_DAYS * DAY;
    if (end > now) { until = end; via = "trial"; }
  }
  if (!until) throw fail(402, "Your trial has ended. Subscribe to continue.", { locked: true, why: why.join("; ").slice(0, 300) });
  try { await shareWatch({ env, uid, net, db, now }); } catch (e) { console.error("sharing watch failed", String(e && e.message).slice(0, 80)); }   // an extra: it never blocks the key
  if (via === "trial") { if (memo.size > 20000) memo.clear(); memo.set(memoKey, { until, via, at: now }); }   // only a running trial is remembered: a paid year is re-read each time so a refund is seen at once
  return { key: await keyFor(env.CONTENT_MASTER, version), until, via, v: version, mark: await accountMark(env.CONTENT_MASTER, uid).catch(() => "") };   // the tag is only an extra: if it ever fails, the person still gets the key
}
