// CSE Companion web payments (Razorpay) on Cloudflare Workers.
// POST /config /order /verify /playAck  (the website calls these)   POST /razorpayWebhook  (Razorpay calls this)
import { makeApi } from "../../firebase/functions/lib.js";
import { makeDb } from "./firestore.js";
import { serviceTokenGetter, verifyFirebaseToken } from "./google.js";
import { contentKey } from "./content.js";

const ORIGINS = ["https://csecompanion.in", "https://www.csecompanion.in"];

async function rzp(env, method, path, body) {
  const r = await fetch("https://api.razorpay.com/v1" + path, {
    method,
    headers: { Authorization: "Basic " + btoa(env.RAZORPAY_KEY_ID + ":" + env.RAZORPAY_KEY_SECRET), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error("Razorpay refused", r.status, (j.error && j.error.description) || ""); const e = new Error("The payment service could not be reached. Please try again in a moment."); e.status = 502; throw e; }
  return j;
}

let getToken = null, tokenFor = null;
function build(env) {
  if (!getToken || tokenFor !== env.FIREBASE_SERVICE_ACCOUNT) { getToken = serviceTokenGetter(env.FIREBASE_SERVICE_ACCOUNT); tokenFor = env.FIREBASE_SERVICE_ACCOUNT; }
  const db = makeDb({ project: env.FIREBASE_PROJECT, getToken });
  const api = makeApi({
    db,
    verifyIdToken: (t) => verifyFirebaseToken(t, env.FIREBASE_PROJECT),
    rzp: (m, p, b) => rzp(env, m, p, b),
    env
  });
  api.db = db;
  return api;
}

// Confirms (acknowledges) a Google Play subscription purchase from the server, so Google never cancels it for being unconfirmed.
const PLAY_PACKAGE = "in.csecompanion.app", PLAY_SKU = "cse_companion_yearly";
let getPlayToken = null, playTokenFor = null;
async function playAck(env, token) {
  token = String(token || "");
  if (token.length < 20 || token.length > 2000 || !/^[\w.\-]+$/.test(token)) { const e = new Error("Bad purchase token."); e.status = 400; throw e; }
  if (!getPlayToken || playTokenFor !== env.FIREBASE_SERVICE_ACCOUNT) { getPlayToken = serviceTokenGetter(env.FIREBASE_SERVICE_ACCOUNT, undefined, "https://www.googleapis.com/auth/androidpublisher"); playTokenFor = env.FIREBASE_SERVICE_ACCOUNT; }
  const base = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/" + PLAY_PACKAGE + "/purchases/subscriptions/" + PLAY_SKU + "/tokens/" + encodeURIComponent(token);
  const r = await fetch(base + ":acknowledge", { method: "POST", headers: { Authorization: "Bearer " + await getPlayToken(), "Content-Type": "application/json" }, body: "{}" });
  if (r.ok) return { ok: true };
  const j = await r.json().catch(() => ({}));
  const msg = JSON.stringify(j.error || {}).slice(0, 300);
  if (r.status === 400 && /already.*acknowledg/i.test(msg)) return { ok: true, already: true };
  console.error("Play acknowledge refused", r.status, msg);
  const e = new Error("Google Play did not accept the confirmation (" + r.status + ")."); e.status = 502; throw e;
}

// When a Google Play subscription token is live, its end time in ms (0 when it is not).
// Google's current API (subscriptionsv2) is asked first because it answers for every kind of subscription (several plans and offers); the older one is the fallback.
const PLAY_LIVE = ["SUBSCRIPTION_STATE_ACTIVE", "SUBSCRIPTION_STATE_IN_GRACE_PERIOD", "SUBSCRIPTION_STATE_CANCELED"];   // cancelled still means paid until the end date
async function playExpiry(env, token, note) {
  note = note || (() => {});
  if (!getPlayToken || playTokenFor !== env.FIREBASE_SERVICE_ACCOUNT) { getPlayToken = serviceTokenGetter(env.FIREBASE_SERVICE_ACCOUNT, undefined, "https://www.googleapis.com/auth/androidpublisher"); playTokenFor = env.FIREBASE_SERVICE_ACCOUNT; }
  const root = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/" + PLAY_PACKAGE + "/purchases/", auth = { headers: { Authorization: "Bearer " + await getPlayToken() } };
  const v2 = await fetch(root + "subscriptionsv2/tokens/" + encodeURIComponent(token), auth);
  if (v2.ok) {
    const j = await v2.json().catch(() => ({}));
    if (PLAY_LIVE.indexOf(j.subscriptionState) < 0) { note("Google says the subscription state is " + String(j.subscriptionState || "unknown").replace("SUBSCRIPTION_STATE_", "")); return 0; }
    const li = (j.lineItems || []).filter((x) => x && x.productId === PLAY_SKU)[0];   // only our own product counts
    if (li && j.acknowledgementState === "ACKNOWLEDGEMENT_STATE_PENDING") await playAck(env, token).catch(() => note("Google would not take the confirmation"));   // Play cancels unconfirmed purchases
    if (!li) note("the purchase is for another product: " + (j.lineItems || []).map((x) => x && x.productId).join(",").slice(0, 80));
    return li ? Date.parse(li.expiryTime) || 0 : 0;
  }
  note("Google subscriptionsv2 answered " + v2.status);
  const r = await fetch(root + "subscriptions/" + PLAY_SKU + "/tokens/" + encodeURIComponent(token), auth);
  if (!r.ok) { note("Google subscriptions answered " + r.status); return 0; }
  const j = await r.json().catch(() => ({}));
  return +j.expiryTimeMillis || 0;
}

function json(obj, status, extra) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: Object.assign({ "Content-Type": "application/json" }, extra || {}) });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");
    const origin = request.headers.get("Origin");
    const cors = ORIGINS.includes(origin)
      ? { "Access-Control-Allow-Origin": origin, "Vary": "Origin", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "POST, OPTIONS" }
      : {};
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return json({ error: "POST only" }, 405, cors);
    try {
      if (+request.headers.get("Content-Length") > 200000) return json({ error: "Too large" }, 413, cors);
      const a = build(env);
      if (path === "/razorpayWebhook") {
        const raw = await request.text(), sigHead = request.headers.get("x-razorpay-signature");
        let evType = "?"; try { evType = String((JSON.parse(raw) || {}).event || "?").slice(0, 40); } catch (e) {}
        try {
          const out = await a.webhook(raw, sigHead);
          console.log("webhook ok", evType, JSON.stringify(out).slice(0, 120));   // what happened to this event (granted, revoked, ignored)
          return json(out, 200);
        } catch (e) {
          // never log the secret, the signature or the body: only what is needed to see why a delivery failed
          console.error("webhook failed", evType, "status", e.status || 500, "|", String(e.message).slice(0, 120), "| signature header", sigHead ? sigHead.length + " chars" : "missing", "| body", raw.length + " bytes", "| secret set", !!env.RAZORPAY_WEBHOOK_SECRET);
          throw e;
        }
      }
      const req = { headers: { authorization: request.headers.get("Authorization") || "" }, body: await request.json().catch(() => ({})) };
      if (path === "/playAck") return json(await playAck(env, req.body && req.body.token), 200, cors);
      if (path === "/contentKey") {
        const who = await a.authUser(req), uid = who.uid;
        return json(await contentKey({ env, uid, email: who.email, db: a.db, body: req.body || {}, now: Date.now(), playExpiry: (t, note) => playExpiry(env, t, note), refundCheck: async (pid) => { const p = await rzp(env, "GET", "/payments/" + encodeURIComponent(pid)); if (p && (p.status === "refunded" || (+p.amount_refunded > 0 && +p.amount_refunded >= +p.amount))) { await a.revoke(pid); return true; } return false; }, net: { ip: request.headers.get("CF-Connecting-IP") || "", country: request.headers.get("CF-IPCountry") || "" } }), 200, Object.assign({ "Cache-Control": "no-store" }, cors));
      }
      if (path === "/config") return json(await a.config(), 200, cors);
      if (path === "/order") {
        // an account that already has a live Google Play subscription (it renews itself) must not pay a second time on the website
        const uid = await a.authUid(req);
        const saved = await a.db.runTransaction((tx) => tx.get(a.db.doc("playsubs/" + uid)));
        const ptok = saved.exists ? String(saved.data().token || "") : "";
        const pexp = /^[\w.\-]{20,2000}$/.test(ptok) ? await playExpiry(env, ptok).catch(() => 0) : 0;
        if (pexp > Date.now()) {
          const when = new Date(pexp).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });
          const er = new Error("You already have an active Google Play subscription until " + when + ". You do not need to pay again; it renews on Google Play. If you cancel it, you can pay here after it ends.");
          er.status = 409; er.extra = { playUntil: pexp }; throw er;
        }
        return json(await a.order(req), 200, cors);
      }
      if (path === "/verify") return json(await a.verify(req), 200, cors);
      return json({ error: "Not found" }, 404, cors);
    } catch (e) {
      return json(Object.assign({ error: e.status ? e.message : "Something went wrong." }, e.extra || {}), e.status || 500, e.status === 503 ? Object.assign({ "Retry-After": "120" }, cors) : cors);
    }
  }
};
