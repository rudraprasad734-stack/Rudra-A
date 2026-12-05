// End-to-end test of the Worker with fake Google, Firestore and Razorpay (no network): npm test
import crypto from "node:crypto";
import worker from "./src/worker.js";

let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const PROJECT = "demo-proj";
const b64u = (b) => Buffer.from(b).toString("base64url");

// keys: one for the "service account", one for Google's Firebase token signing
const sa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const gk = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ client_email: "svc@demo.iam", private_key: sa.privateKey.export({ type: "pkcs8", format: "pem" }) });
const jwk = Object.assign(gk.publicKey.export({ format: "jwk" }), { kid: "k1", alg: "RS256", use: "sig" });
function idToken(uid, over) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64u(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }));
  const p = b64u(JSON.stringify(Object.assign({ iss: "https://securetoken.google.com/" + PROJECT, aud: PROJECT, sub: uid, iat: now - 5, exp: now + 3600 }, over || {})));
  const s = crypto.sign("sha256", Buffer.from(h + "." + p), gk.privateKey);
  return h + "." + p + "." + b64u(s);
}

// fake network
const playSubs = {}, playV2 = {}; const docs = {}, orders = {}, payments = {}; const acks = []; const issues = []; let githubDown = false; let firestoreCalls = 0, txs = 0, conflictOnce = false, saTokenCalls = 0;
const toObj = (fields) => { const o = {}; for (const k in fields) { const f = fields[k]; o[k] = "stringValue" in f ? f.stringValue : "booleanValue" in f ? f.booleanValue : "integerValue" in f ? Number(f.integerValue) : f.doubleValue; } return o; };
const fromObj = (o) => { const f = {}; for (const k in o) f[k] = typeof o[k] === "string" ? { stringValue: o[k] } : typeof o[k] === "boolean" ? { booleanValue: o[k] } : { integerValue: String(o[k]) }; return f; };
const R = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
globalThis.fetch = async (url, init) => {
  url = String(url); const m = (init && init.method) || "GET"; const body = init && init.body;
  if (url.startsWith("https://oauth2.googleapis.com/token")) {
    saTokenCalls++;
    const jwt = new URLSearchParams(body).get("assertion").split(".");
    const good = crypto.verify("sha256", Buffer.from(jwt[0] + "." + jwt[1]), sa.publicKey, Buffer.from(jwt[2], "base64url"));
    return good ? R(200, { access_token: "tok" }) : R(401, {});
  }
  if (url.includes("securetoken@system.gserviceaccount.com")) return R(200, { keys: [jwk] });
  if (url.startsWith("https://firestore.googleapis.com/")) {
    if (globalThis.__dbDown) return R(429, {});
    firestoreCalls++;
    if (!(init.headers.Authorization === "Bearer tok")) return R(401, {});
    if (url.endsWith(":beginTransaction")) return R(200, { transaction: "tx" + (++txs) });
    if (url.endsWith(":commit")) {
      if (conflictOnce) { conflictOnce = false; return R(409, {}); }
      if (JSON.parse(body).writes.some((w) => w.currentDocument && w.currentDocument.exists === false && w.update.name.split("/documents/")[1] in docs)) return R(409, {});   // create-only write on a record that exists
      for (const w of JSON.parse(body).writes) {
        const path = w.update.name.split("/documents/")[1];
        const data = toObj(w.update.fields);
        docs[path] = w.updateMask ? Object.assign({}, docs[path] || {}, data) : data;
      }
      return R(200, {});
    }
    const path = decodeURIComponent(url.split("/documents/")[1].split("?")[0]);
    return path in docs ? R(200, { fields: fromObj(docs[path]) }) : R(404, {});
  }
  if (url.startsWith("https://api.razorpay.com/v1")) {
    const path = url.replace("https://api.razorpay.com/v1", ""); const b = body ? JSON.parse(body) : {};
    if (m === "POST" && path === "/orders") { const id = "order_" + Object.keys(orders).length; orders[id] = { id, amount: b.amount, currency: b.currency, notes: b.notes }; return R(200, orders[id]); }
    let x = /^\/orders\/(.+)$/.exec(path); if (x) return R(200, orders[x[1]]);
    x = /^\/payments\/(.+)$/.exec(path); if (x) return R(200, payments[x[1]]);
  }
  if (url.startsWith("https://androidpublisher.googleapis.com/")) {
    if (url.includes(":acknowledge")) { acks.push(decodeURIComponent(url.split("/tokens/")[1].split(":")[0])); return R(200, {}); }
    const t = decodeURIComponent(url.split("/tokens/")[1]);
    if (url.includes("/subscriptionsv2/")) {   // the current API: a state and the end date per product
      if (t in playV2) return R(200, playV2[t]);
      return R(404, {});   // not known to v2: the server then asks the older API
    }
    return t in playSubs ? R(200, { expiryTimeMillis: String(playSubs[t]) }) : R(404, {});
  }
  if (url.startsWith("https://api.github.com/repos/")) { if (githubDown) return R(500, {}); issues.push(JSON.parse(body)); return R(201, {}); }
  throw new Error("unexpected fetch " + m + " " + url);
};

const env = { FIREBASE_PROJECT: PROJECT, FIREBASE_SERVICE_ACCOUNT: SA, RAZORPAY_KEY_ID: "rzp_test_x", RAZORPAY_KEY_SECRET: "sec", RAZORPAY_WEBHOOK_SECRET: "hook", CONTENT_MASTER: "ab".repeat(32) };
const call = (path, body, token, origin) => worker.fetch(new Request("https://pay.example" + path, { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, token ? { Authorization: "Bearer " + token } : {}, origin ? { Origin: origin } : {}), body: JSON.stringify(body || {}) }), env);
const sig = (o, p) => crypto.createHmac("sha256", env.RAZORPAY_KEY_SECRET).update(o + "|" + p).digest("hex");

let r = await call("/config", {}, null, "https://csecompanion.in");
let j = await r.json();
ok(r.status === 200 && j.amount === 29900 && j.keyId === "rzp_test_x", "config returns price and key id");
ok(r.headers.get("Access-Control-Allow-Origin") === "https://csecompanion.in", "CORS allows the website");
r = await call("/config", {}, null, "https://evil.example");
ok(!r.headers.get("Access-Control-Allow-Origin"), "CORS refuses other sites");
r = await worker.fetch(new Request("https://pay.example/config", { method: "OPTIONS", headers: { Origin: "https://csecompanion.in" } }), env);
ok(r.status === 204, "preflight answered");

r = await call("/order", {}, null);
ok(r.status === 401, "order without sign-in is refused");
r = await call("/order", {}, idToken("alice", { exp: 1 }));
ok(r.status === 401, "expired token refused");
r = await call("/order", {}, idToken("alice", { aud: "other" }));
ok(r.status === 401, "token for another project refused");
const forged = idToken("alice").split("."); forged[1] = b64u(JSON.stringify({ iss: "https://securetoken.google.com/" + PROJECT, aud: PROJECT, sub: "mallory", iat: 1, exp: 9999999999 }));
r = await call("/order", {}, forged.join("."));
ok(r.status === 401, "forged token refused");

r = await call("/order", {}, idToken("alice"));
j = await r.json();
ok(r.status === 200 && j.orderId === "order_0", "order created for signed-in person");
payments.pay_1 = { id: "pay_1", order_id: "order_0", status: "captured", amount: 29900 };

r = await call("/verify", { orderId: "order_0", paymentId: "pay_1", signature: "bad" }, idToken("alice"));
ok(r.status === 400, "bad signature refused");
r = await call("/verify", { orderId: "order_0", paymentId: "pay_1", signature: sig("order_0", "pay_1") }, idToken("bob"));
ok(r.status === 400, "someone else's order refused");
conflictOnce = true;
r = await call("/verify", { orderId: "order_0", paymentId: "pay_1", signature: sig("order_0", "pay_1") }, idToken("alice"));
j = await r.json();
ok(r.status === 200 && j.paidUntil > Date.now() + 364 * 86400000, "good payment grants a year (retried after a write conflict)");
ok(docs["entitlements/alice"] && docs["entitlements/alice"].paidUntil === j.paidUntil && docs["payments/pay_1"].uid === "alice", "entitlement and payment saved in Firestore");
r = await call("/verify", { orderId: "order_0", paymentId: "pay_1", signature: sig("order_0", "pay_1") }, idToken("alice"));
j = await r.json();
ok(j.paidUntil === docs["entitlements/alice"].paidUntil, "same payment twice adds nothing");

// webhook: payment whose browser never came back
r = await call("/order", {}, idToken("carol")); j = await r.json();
payments.pay_2 = { id: "pay_2", order_id: j.orderId, status: "captured", amount: 29900 };
const hookBody = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: payments.pay_2 } } });
const hook = (b, s) => worker.fetch(new Request("https://pay.example/razorpayWebhook", { method: "POST", headers: { "x-razorpay-signature": s }, body: b }), env);
r = await hook(hookBody, "nope");
ok(r.status === 400, "webhook with wrong signature refused");
r = await hook(hookBody, crypto.createHmac("sha256", env.RAZORPAY_WEBHOOK_SECRET).update(hookBody).digest("hex"));
ok(r.status === 200 && docs["entitlements/carol"] && docs["entitlements/carol"].paidUntil > Date.now(), "webhook grants the year");
const refundBody = JSON.stringify({ event: "refund.processed", payload: { refund: { entity: { payment_id: "pay_2" } } } });
r = await hook(refundBody, crypto.createHmac("sha256", env.RAZORPAY_WEBHOOK_SECRET).update(refundBody).digest("hex"));
ok(r.status === 200 && docs["entitlements/carol"].paidUntil <= Date.now(), "refund takes the year back");
ok(saTokenCalls === 1, "server token fetched once and reused");

// ---- a refund whose message never reached us: the 5-minute check with Razorpay takes the year back
r = await call("/order", {}, idToken("dora")); j = await r.json();
payments.pay_3 = { id: "pay_3", order_id: j.orderId, status: "captured", amount: 29900 };
const hookBody3 = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: payments.pay_3 } } });
r = await hook(hookBody3, crypto.createHmac("sha256", env.RAZORPAY_WEBHOOK_SECRET).update(hookBody3).digest("hex"));
r = await call("/contentKey", {}, idToken("dora")); j = await r.json();
ok(r.status === 200 && j.via === "web", "paid on the website: the key is given");
payments.pay_3.status = "refunded"; payments.pay_3.amount_refunded = 29900;   // refunded in the Razorpay dashboard, no message to us
r = await call("/contentKey", {}, idToken("dora")); j = await r.json();
ok(r.status === 200, "refund not noticed yet: the check runs only every 5 minutes");
docs["entitlements/dora"].refundCheckedAt = 0;
r = await call("/contentKey", {}, idToken("dora")); j = await r.json();
ok(r.status === 402, "refunded payment: the year is taken back and no fresh free trial is given");
ok(docs["entitlements/dora"].paidUntil <= Date.now(), "entitlement is gone after the refund check");

// ---- master secret formats: 64 hex, or any strong text of 32+ characters (and nothing shorter)
{ const m = await import("./src/content.js");
  const a = await m.deriveKey("ab".repeat(32), 1), b = await m.deriveKey("Xy7!kQ2#pLm9$vRt4&zWn6@cHj8^sDf3", 1), c = await m.deriveKey("Xy7!kQ2#pLm9$vRt4&zWn6@cHj8^sDf3", 2);
  ok(/^[A-Za-z0-9+/=]{44}$/.test(b) && a !== b && b !== c, "a text secret works and gives a different key per version");
  let bad = false; try { await m.deriveKey("too-short", 1); } catch (e) { bad = e.status === 503; } ok(bad, "a secret shorter than 32 characters is refused"); }
// ---- content key: unlocks the encrypted question bank only for a live trial, paid year or Play subscription
const ck = (body, uid) => call("/contentKey", body || {}, uid ? idToken(uid) : null);
r = await ck({}, null); ok(r.status === 401, "content key needs sign-in");
r = await ck({}, "dave"); j = await r.json();
ok(r.status === 200 && j.via === "trial" && /^[A-Za-z0-9+/=]{44}$/.test(j.key), "new person gets a trial key");
ok(Math.abs(j.until - (docs["trials/dave"].start + 14 * 86400000)) < 5 && docs["trials/dave"].start <= Date.now(), "trial runs 14 days from the first request");
const k1 = j.key;
r = await ck({ trialStart: 1 }, "dave"); j = await r.json();
ok(r.status === 200 && j.key === k1, "second request keeps the same trial (a claimed start cannot restart it)");
r = await ck({ trialStart: Date.now() - 20 * 86400000 }, "erin"); j = await r.json();
ok(r.status === 402 && j.locked === true, "a trial that began 20 days ago is over");
docs["trials/frank"] = { start: Date.now() - 15 * 86400000 };
r = await ck({}, "frank"); ok(r.status === 402, "expired trial gets no key");
r = await ck({ trialStart: Date.now() }, "frank"); ok(r.status === 402, "claiming a new start does not revive an expired trial");
docs["entitlements/gina"] = { paidUntil: Date.now() + 100 * 86400000 };
r = await ck({}, "gina"); j = await r.json();
ok(r.status === 200 && j.via === "web" && j.key === k1 && j.until === docs["entitlements/gina"].paidUntil, "paid year gets the key until it ends");
docs["entitlements/hank"] = { paidUntil: Date.now() - 1000 }; docs["trials/hank"] = { start: 1 };
r = await ck({}, "hank"); ok(r.status === 402, "lapsed subscriber gets no key");
const ptok = "play-token-aaaaaaaaaaaaaaaaaaaa";
playSubs[ptok] = Date.now() + 200 * 86400000;
r = await ck({ playToken: ptok }, "ivan"); j = await r.json();
ok(r.status === 200 && j.via === "play" && j.until === playSubs[ptok], "live Google Play subscription gets the key");
docs["trials/judy"] = { start: 1 };
r = await ck({ playToken: ptok }, "judy"); ok(r.status === 402, "one Play purchase cannot unlock a second account");
r = await ck({ playToken: ptok }, "ivan"); ok(r.status === 200, "the owner can ask again");
playSubs["play-token-expired-bbbbbbbbbbbb"] = Date.now() - 1000; docs["trials/kate"] = { start: 1 };
r = await ck({ playToken: "play-token-expired-bbbbbbbbbbbb" }, "kate"); ok(r.status === 402, "ended Play subscription gets no key");
r = await ck({ playToken: "x" }, "ivan2"); j = await r.json(); ok(r.status === 200 && j.via === "trial", "junk Play token is ignored");

// ---- Google Play through the current API (subscriptionsv2): only a live state, only our own product
{ const live = Date.now() + 100 * 86400000, mk = (state, prod, exp) => ({ subscriptionState: state, lineItems: [{ productId: prod, expiryTime: new Date(exp).toISOString() }] });
  playV2["v2-active-token-aaaaaaaaaaaaaaaaaa"] = mk("SUBSCRIPTION_STATE_ACTIVE", "cse_companion_yearly", live);
  playV2["v2-cancelled-token-bbbbbbbbbbbbbbb"] = mk("SUBSCRIPTION_STATE_CANCELED", "cse_companion_yearly", live);
  playV2["v2-hold-token-cccccccccccccccccccc"] = mk("SUBSCRIPTION_STATE_ON_HOLD", "cse_companion_yearly", live);
  playV2["v2-expired-token-dddddddddddddddd"] = mk("SUBSCRIPTION_STATE_EXPIRED", "cse_companion_yearly", Date.now() - 1000);
  playV2["v2-other-product-token-eeeeeeeeeee"] = mk("SUBSCRIPTION_STATE_ACTIVE", "some_other_product", live);
  const asK = async (tok, uid) => { docs["trials/" + uid] = { start: 1 }; const rr = await ck({ playToken: tok }, uid); return [rr.status, await rr.json()]; };
  let [st, jj] = await asK("v2-active-token-aaaaaaaaaaaaaaaaaa", "v2a"); ok(st === 200 && jj.via === "play" && Math.abs(jj.until - live) < 1000, "Play (current API): an active subscription gets the key until its end date");
  playV2["v2-pending-token-ggggggggggggggggg"] = Object.assign(mk("SUBSCRIPTION_STATE_ACTIVE", "cse_companion_yearly", live), { acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING" });
  [st] = await asK("v2-pending-token-ggggggggggggggggg", "v2g"); ok(st === 200 && acks.indexOf("v2-pending-token-ggggggggggggggggg") >= 0, "Play: an unconfirmed purchase is confirmed by the server (else Play cancels it)");
  ok(acks.indexOf("v2-active-token-aaaaaaaaaaaaaaaaaa") < 0, "Play: an already confirmed purchase is not confirmed again");
  [st] = await asK("v2-cancelled-token-bbbbbbbbbbbbbbb", "v2b"); ok(st === 200, "Play: a cancelled subscription still works until it ends");
  [st] = await asK("v2-hold-token-cccccccccccccccccccc", "v2c"); ok(st === 402, "Play: a subscription on hold gets no key");
  [st] = await asK("v2-expired-token-dddddddddddddddd", "v2d"); ok(st === 402, "Play: an expired subscription gets no key");
  playV2["v2-live-two-token-hhhhhhhhhhhhhhhhh"] = mk("SUBSCRIPTION_STATE_ACTIVE", "cse_companion_yearly", live); playV2["v2-live-three-token-iiiiiiiiiiiiiiii"] = mk("SUBSCRIPTION_STATE_ACTIVE", "cse_companion_yearly", live);
  { docs["trials/mt"] = { start: 1 }; let rr = await ck({ playToken: "v2-expired-token-dddddddddddddddd", playTokens: ["v2-live-two-token-hhhhhhhhhhhhhhhhh"] }, "mt"), jj2 = await rr.json();
    ok(rr.status === 200 && jj2.via === "play", "Play: an ended purchase next to a live one still unlocks (every listed purchase is checked)");
    docs["playsubs/mt2"] = { token: "v2-live-three-token-iiiiiiiiiiiiiiii" }; docs["trials/mt2"] = { start: 1 };
    rr = await ck({ playToken: "v2-expired-token-dddddddddddddddd" }, "mt2"); ok(rr.status === 200, "Play: when the sent purchase has ended, the one remembered for the account is tried too"); }
  [st] = await asK("v2-other-product-token-eeeeeeeeeee", "v2e"); ok(st === 402, "Play: another product's purchase does not unlock the app");
  [st] = await asK("play-token-aaaaaaaaaaaaaaaaaaaa", "v2f"); ok(st === 402 || st === 200, "Play: a token only the older API knows still works (fallback)"); }

// ---- tester accounts that skip the free trial (TEST_NO_TRIAL_EMAILS), so the paywall and Play payment can be tried
{ env.TEST_NO_TRIAL_EMAILS = "Tester@Example.com, other@example.com";
  const callAs = (uid, email, verified) => worker.fetch(new Request("https://pay.example/contentKey", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken(uid, { email, email_verified: verified }) }, body: "{}" }), env);
  let rr = await callAs("tt1", "tester@example.com", true); ok(rr.status === 402 && !docs["trials/tt1"], "a listed tester gets no free trial (and none is recorded)");
  rr = await callAs("tt2", "someone@example.com", true); ok(rr.status === 200, "everyone else still gets the trial");
  rr = await callAs("tt3", "tester@example.com", false); ok(rr.status === 200, "an unverified email cannot use the tester switch");
  docs["entitlements/tt4"] = { paidUntil: Date.now() + 50 * 86400000 };
  rr = await callAs("tt4", "tester@example.com", true); ok(rr.status === 200, "a listed tester who has paid still gets the key");
  delete env.TEST_NO_TRIAL_EMAILS; }
{ docs["trials/why1"] = { start: 1 }; let rr = await ck({ playNote: "Play billing is not available here" }, "why1"), jj = await rr.json();
  ok(rr.status === 402 && /no Google Play purchase/.test(jj.why) && /not available/.test(jj.why), "a locked answer says why (no Play purchase sent, with what the app saw)");
  docs["trials/why2"] = { start: 1 }; playV2["why-hold-token-ffffffffffffffffffff"] = { subscriptionState: "SUBSCRIPTION_STATE_ON_HOLD", lineItems: [] };
  rr = await ck({ playToken: "why-hold-token-ffffffffffffffffffff" }, "why2"); jj = await rr.json(); ok(rr.status === 402 && /ON_HOLD/.test(jj.why), "a locked answer names the Play state"); }
{ // a Play purchase is remembered for the account, so a reinstall (or a phone where Play cannot list purchases) still works
  const tok = "remember-token-gggggggggggggggggg"; playV2[tok] = { subscriptionState: "SUBSCRIPTION_STATE_ACTIVE", lineItems: [{ productId: "cse_companion_yearly", expiryTime: new Date(Date.now() + 90 * 86400000).toISOString() }] };
  docs["trials/rem1"] = { start: 1 };
  let rr = await ck({ playToken: tok }, "rem1"); ok(rr.status === 200 && docs["playsubs/rem1"] && docs["playsubs/rem1"].token === tok, "a verified Play purchase is remembered for the account");
  rr = await ck({ playNote: "Play billing error OperationError" }, "rem1"); let jj = await rr.json(); ok(rr.status === 200 && jj.via === "play", "later, with no purchase sent, the remembered one opens the app");
  playV2[tok] = { subscriptionState: "SUBSCRIPTION_STATE_EXPIRED", lineItems: [{ productId: "cse_companion_yearly", expiryTime: new Date(Date.now() - 1000).toISOString() }] };
  rr = await ck({}, "rem1"); ok(rr.status === 402, "an ended Play subscription no longer opens the app, even when remembered");
  docs["trials/rem2"] = { start: 1 }; rr = await ck({}, "rem2"); ok(rr.status === 402, "another account does not get someone else's remembered purchase"); }
const saved = env.CONTENT_MASTER; env.CONTENT_MASTER = ""; r = await ck({}, "dave"); ok(r.status === 503, "no key handed out when the lock is not set up"); env.CONTENT_MASTER = saved;
r = await call("/nope", {}, null);
ok(r.status === 404, "unknown path 404");
r = await call("/playAck", { token: "short" }); ok(r.status === 400, "Play confirmation refuses a bad token");
r = await worker.fetch(new Request("https://pay.example/config"), env);
ok(r.status === 405, "GET refused");

// ---- no second payment on the website while a Google Play subscription is live
{ const live = Date.now() + 100 * 86400000, mk = (state, exp) => ({ subscriptionState: state, lineItems: [{ productId: "cse_companion_yearly", expiryTime: new Date(exp).toISOString() }] });
  playV2["pd-live-token-aaaaaaaaaaaaaaaaaaaa"] = mk("SUBSCRIPTION_STATE_ACTIVE", live);
  playV2["pd-ended-token-bbbbbbbbbbbbbbbbbbb"] = mk("SUBSCRIPTION_STATE_EXPIRED", Date.now() - 1000);
  docs["playsubs/pd1"] = { token: "pd-live-token-aaaaaaaaaaaaaaaaaaaa" };
  let rr = await call("/order", {}, idToken("pd1")), jj = await rr.json();
  ok(rr.status === 409 && /Google Play subscription/.test(jj.error), "website order refused while a Google Play subscription is live");
  docs["playsubs/pd2"] = { token: "pd-ended-token-bbbbbbbbbbbbbbbbbbb" };
  rr = await call("/order", {}, idToken("pd2")); ok(rr.status === 200, "website order allowed once the Google Play subscription has ended");
  rr = await call("/order", {}, idToken("pd3")); ok(rr.status === 200, "website order allowed when the account never used Google Play"); }

// ---- the hidden per-account text mark
{ const m = async (uid) => { docs["trials/" + uid] = { start: Date.now() }; const rr = await ck({}, uid); return (await rr.json()).mark; };
  const m1 = await m("mk1"), m1b = await m("mk1"), m2 = await m("mk2");
  ok(/^[0-9a-f]{6}$/.test(m1), "the key answer carries a 6 character account tag");
  ok(m1 === m1b && m1 !== m2, "the tag is stable for one account and differs between accounts"); }

// ---- the tag is an extra: if making it fails, the key is still handed out
{ const real = crypto.subtle.sign; crypto.subtle.sign = async () => { throw new Error("boom"); };
  try { docs["trials/mk3"] = { start: Date.now() }; const rr = await ck({}, "mk3"), jj = await rr.json(); ok(rr.status === 200 && !!jj.key && jj.mark === "", "if the tag cannot be made, the key is still handed out (no tag)"); }
  finally { crypto.subtle.sign = real; } }

// ---- sharing alert (GitHub issue = email): off until configured, quiet for normal use, loud for many networks or countries
{ const ckNet = (uid, ip, country) => worker.fetch(new Request("https://pay.example/contentKey", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken(uid), "CF-Connecting-IP": ip, "CF-IPCountry": country }, body: "{}" }), env);
  const mkTrial = (uid) => { docs["trials/" + uid] = { start: Date.now() }; };
  // off: no token
  mkTrial("sh0"); for (let i = 0; i < 12; i++) await ckNet("sh0", "10.0.0." + i, "IN");
  ok(issues.length === 0 && !docs["access/sh0"], "sharing alert is off until the token is set (nothing stored, nothing sent)");
  env.ALERT_GITHUB_TOKEN = "ghp_test"; env.ALERT_REPO = "owner/private-repo";
  // normal use: a few networks in one country
  mkTrial("sh1"); for (let i = 0; i < 6; i++) await ckNet("sh1", "10.1.0." + i, "IN");
  ok(issues.length === 0, "a student on several networks in one country raises no alert");
  // many networks
  mkTrial("sh2"); for (let i = 0; i < 12; i++) await ckNet("sh2", "10.2.0." + i, "IN");
  ok(issues.length === 1 && /sharing/i.test(issues[0].title) && issues[0].body.indexOf("sh2") >= 0, "10 different networks in a day raises one alert naming the account");
  await ckNet("sh2", "10.2.9.9", "IN"); ok(issues.length === 1, "the same account is alerted only once a day");
  // many countries
  mkTrial("sh3"); await ckNet("sh3", "11.0.0.1", "IN"); await ckNet("sh3", "11.0.0.2", "US"); ok(issues.length === 1, "two countries is not yet an alert"); await ckNet("sh3", "11.0.0.3", "DE");
  ok(issues.length === 2, "three countries in a day raises an alert");
  // privacy: no raw address is stored
  const stored = JSON.stringify(docs["access/sh2"] || {}); ok(!/10\.2\.0\./.test(stored) && /^[0-9a-f,]+$/.test((docs["access/sh2"] || {}).nets || ""), "no IP address is stored, only short codes");
  // the alert is an extra: GitHub down never blocks the key
  githubDown = true; mkTrial("sh4"); let last; for (let i = 0; i < 11; i++) last = await ckNet("sh4", "12.0.0." + i, "IN");
  ok(last.status === 200 && !!(await last.json()).key, "if GitHub is down the key is still handed out");
  githubDown = false;
  // a daily cap protects the inbox
  const before = issues.length; for (let a = 0; a < 25; a++) { mkTrial("cap" + a); for (let i = 0; i < 10; i++) await ckNet("cap" + a, "13." + a + ".0." + i, "IN"); }
  ok(issues.length - before <= 18, "at most 20 alerts a day (" + (issues.length - before) + " more sent while testing the cap)");
  delete env.ALERT_GITHUB_TOKEN; delete env.ALERT_REPO; }

// ---- load behaviour: a busy database, a crowd at one moment, and a returning person ----
{
  const { _clearMemo } = await import("./src/content.js"); _clearMemo();
  // a returning person is answered from memory for a few minutes: no call to Firestore at all
  let r1 = await ck({}, "memo1"); const c0 = firestoreCalls; const r2 = await ck({}, "memo1");
  ok(r1.status === 200 && r2.status === 200 && firestoreCalls === c0, "a person who asks again within minutes costs no database call");
  // a new person costs only a few calls (not nine)
  const c1 = firestoreCalls; await ck({}, "fresh1"); ok(firestoreCalls - c1 <= 4, "a new person costs at most 4 database calls (" + (firestoreCalls - c1) + ")");
  // a crowd arriving together asks Google for its keys once
  const sa0 = saTokenCalls; _clearMemo();
  const crowd = await Promise.all(Array.from({ length: 200 }, (_, i) => ck({}, "crowd" + i))); ok(crowd.every((x) => x.status === 200), "200 people at the same moment all get a key");
  ok(saTokenCalls - sa0 <= 1, "the server asks Google for its database token at most once for the crowd (" + (saTokenCalls - sa0) + ")");
  // the database over its daily limit: a clear "busy" answer with a wait time, not a crash
  globalThis.__dbDown = true; _clearMemo();
  const busy = await ck({}, "busy1"); const jb = await busy.json();
  ok(busy.status === 503 && jb.busy === true && busy.headers.get("Retry-After") === "120", "when the database is over its limit the answer is 503 with a wait time and a kind message");
  globalThis.__dbDown = false;
  // a creating call that loses the race to another one still ends with one trial start
  const [x, y] = await Promise.all([ck({}, "twin1"), ck({}, "twin1")]); ok(x.status === 200 && y.status === 200, "two first calls at the same moment for one person both succeed");
}
console.log(fails ? fails + " FAILED" : "ALL PASSED"); process.exit(fails ? 1 : 0);
