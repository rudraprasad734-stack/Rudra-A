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

async function sha(text) { return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex"); }

// db: {doc, runTransaction}; playExpiry(token) -> expiry in ms (0 when not a live subscription)
export async function contentKey({ env, uid, email, db, body, now, playExpiry }) {
  const why = [];   // short, harmless reasons shown when the answer is "locked", so a failed Play purchase can be traced
  const version = Math.max(1, parseInt(env.CONTENT_KEY_VERSION, 10) || 1);
  let until = 0, via = "";
  const ent = await db.runTransaction((tx) => tx.get(db.doc("entitlements/" + uid)));
  const paid = ent.exists ? +ent.data().paidUntil || 0 : 0;
  if (paid > now) { until = paid; via = "web"; }
  const okTok = (t) => typeof t === "string" && /^[\w.\-]{20,2000}$/.test(t);
  const cands = [];   // every Play purchase code this account might hold (the app can list an old, ended one next to the live one)
  const addTok = (t) => { t = String(t || ""); if (t && cands.indexOf(t) < 0 && cands.length < 6) cands.push(t); };
  addTok(body && body.playToken);
  if (body && Array.isArray(body.playTokens)) body.playTokens.slice(0, 5).forEach(addTok);
  if (!until) {   // the one this account bought earlier is tried last (it is checked with Google again below)
    const saved = await db.runTransaction((tx) => tx.get(db.doc("playsubs/" + uid)));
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
  if (!until && !noTrial) {
    const ref = db.doc("trials/" + uid);
    const hint = +(body && body.trialStart) || 0;   // an existing trial keeps its real start; a claimed start can only shorten a trial, never extend it
    const start = await db.runTransaction(async (tx) => {
      const d = await tx.get(ref);
      if (d.exists) return +d.data().start || now;
      const s = hint > 0 && hint < now ? hint : now;
      tx.set(ref, { start: s });
      return s;
    });
    const end = start + TRIAL_DAYS * DAY;
    if (end > now) { until = end; via = "trial"; }
  }
  if (!until) throw fail(402, "Your trial has ended. Subscribe to continue.", { locked: true, why: why.join("; ").slice(0, 300) });
  return { key: await deriveKey(env.CONTENT_MASTER, version), until, via, v: version, mark: await accountMark(env.CONTENT_MASTER, uid).catch(() => "") };   // the tag is only an extra: if it ever fails, the person still gets the key
}
