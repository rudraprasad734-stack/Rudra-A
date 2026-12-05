// Load test of the Worker's /contentKey path with a fake Google, Firestore and clock (no network, nothing real is touched).
//   node loadtest.mjs            100,000 new people open the app at the same moment
//   N=20000 node loadtest.mjs    a smaller run
// Reports CPU per request, calls to Firestore per request, memory, correctness, and what happens under the free-plan daily limits.
import crypto from "node:crypto";
import worker from "./src/worker.js";
import { _clearMemo } from "./src/content.js";

const N = +process.env.N || 100000, CHUNK = +process.env.CHUNK || 2000, PROJECT = "demo-proj";
const b64u = (b) => Buffer.from(b).toString("base64url");
const sa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }), gk = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ client_email: "svc@demo.iam", private_key: sa.privateKey.export({ type: "pkcs8", format: "pem" }) });
const jwk = Object.assign(gk.publicKey.export({ format: "jwk" }), { kid: "k1", alg: "RS256", use: "sig" });
const H = b64u(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }));
function idToken(uid) {
  const now = Math.floor(Date.now() / 1000);
  const p = b64u(JSON.stringify({ iss: "https://securetoken.google.com/" + PROJECT, aud: PROJECT, sub: uid, iat: now - 5, exp: now + 3600 }));
  return H + "." + p + "." + b64u(crypto.sign("sha256", Buffer.from(H + "." + p), gk.privateKey));
}

// ---- fake network with counters and the free-plan limits ----
let docs = new Map(), c = null, limits = null;
const fresh = () => ({ begin: 0, get: 0, commit: 0, writes: 0, jwks: 0, saToken: 0, quota429: 0 });
const toObj = (f) => { const o = {}; for (const k in f) { const x = f[k]; o[k] = "stringValue" in x ? x.stringValue : "booleanValue" in x ? x.booleanValue : Number(x.integerValue); } return o; };
const fromObj = (o) => { const f = {}; for (const k in o) f[k] = typeof o[k] === "string" ? { stringValue: o[k] } : typeof o[k] === "boolean" ? { booleanValue: o[k] } : { integerValue: String(o[k]) }; return f; };
const R = (s, b) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
let txn = 0;
globalThis.fetch = async (url, init) => {
  url = String(url);
  if (url.startsWith("https://oauth2.googleapis.com/token")) { c.saToken++; return R(200, { access_token: "tok" }); }
  if (url.includes("securetoken@system.gserviceaccount.com")) { c.jwks++; return R(200, { keys: [jwk] }); }
  if (url.startsWith("https://firestore.googleapis.com/")) {
    if (url.endsWith(":beginTransaction")) { c.begin++; return R(200, { transaction: "t" + (++txn) }); }
    if (url.endsWith(":commit")) {
      c.commit++; const w = JSON.parse(init.body).writes;
      if (w.some((x) => x.currentDocument && x.currentDocument.exists === false && docs.has(x.update.name.split("/documents/")[1]))) return R(409, {});
      if (limits && c.writes + w.length > limits.writes) { c.quota429++; return R(429, { error: { status: "RESOURCE_EXHAUSTED" } }); }
      for (const x of w) { c.writes++; docs.set(x.update.name.split("/documents/")[1], toObj(x.update.fields)); }
      return R(200, {});
    }
    c.get++;
    if (limits && c.get > limits.reads) { c.quota429++; return R(429, { error: { status: "RESOURCE_EXHAUSTED" } }); }
    const path = decodeURIComponent(url.split("/documents/")[1].split("?")[0]);
    return docs.has(path) ? R(200, { fields: fromObj(docs.get(path)) }) : R(404, {});
  }
  throw new Error("unexpected fetch " + url);
};
const env = { FIREBASE_PROJECT: PROJECT, FIREBASE_SERVICE_ACCOUNT: SA, RAZORPAY_KEY_ID: "x", RAZORPAY_KEY_SECRET: "y", RAZORPAY_WEBHOOK_SECRET: "z", CONTENT_MASTER: "ab".repeat(32) };
const ck = (tok) => worker.fetch(new Request("https://pay.example/contentKey", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok, "CF-Connecting-IP": "1.2.3.4" }, body: JSON.stringify({}) }), env);
const mb = () => (process.memoryUsage().rss / 1e6).toFixed(0) + " MB";

console.log("Signing " + N + " sign-in tokens…"); let t0 = Date.now();
const toks = new Array(N); for (let i = 0; i < N; i++) toks[i] = idToken("user" + i);
console.log("  done in " + ((Date.now() - t0) / 1000).toFixed(0) + " s");

// ===== A: everyone opens the app in the same moment (no limits) =====
c = fresh(); docs = new Map(); _clearMemo();
console.log("\nA. " + N + " new people ask for their key at the same time (in waves of " + CHUNK + " in flight)");
const cpu0 = process.cpuUsage(), w0 = Date.now(); let ok = 0, bad = 0, keys = new Set(), peak = 0; const codes = {};
for (let i = 0; i < N; i += CHUNK) {
  const res = await Promise.all(toks.slice(i, i + CHUNK).map((t) => ck(t).then(async (r) => { const j = await r.json(); codes[r.status] = (codes[r.status] || 0) + 1; if (r.status === 200) { ok++; keys.add(j.key); } else bad++; })));
  peak = Math.max(peak, process.memoryUsage().rss);
}
const cpu = process.cpuUsage(cpu0), wall = (Date.now() - w0) / 1000;
const trials = [...docs.keys()].filter((k) => k.startsWith("trials/")).length;
console.log("  answered: " + JSON.stringify(codes) + " | one shared key: " + (keys.size === 1) + " | trial records written: " + trials + " (expect " + N + ")");
console.log("  CPU per request: " + ((cpu.user + cpu.system) / 1000 / N).toFixed(2) + " ms (the free plan allows 10 ms) | wall " + wall.toFixed(0) + " s | peak memory " + (peak / 1e6).toFixed(0) + " MB");
console.log("  Firestore calls per request: begin " + (c.begin / N).toFixed(1) + ", read " + (c.get / N).toFixed(1) + ", commit " + (c.commit / N).toFixed(1) + ", writes " + (c.writes / N).toFixed(1) + " | Google key fetches " + c.jwks + ", server tokens " + c.saToken);
const A = { reads: c.get, writes: c.writes, subreq: c.begin + c.get + c.commit };

// ===== B: the same people come back (renewals), no limits =====
c = fresh(); const w1 = Date.now(); const cpu1 = process.cpuUsage(); const M = Math.min(N, 20000); let ok2 = 0;
for (let i = 0; i < M; i += CHUNK) await Promise.all(toks.slice(i, i + CHUNK).map((t) => ck(t).then((r) => { if (r.status === 200) ok2++; })));
const cpuB = process.cpuUsage(cpu1);
console.log("\nB. " + M + " returning people renew their key: " + ok2 + " answered | CPU per request " + ((cpuB.user + cpuB.system) / 1000 / M).toFixed(2) + " ms | Firestore reads per request " + (c.get / M).toFixed(1) + ", writes " + (c.writes / M).toFixed(2) + " | calls to Firestore per request " + ((c.begin + c.get + c.commit) / M).toFixed(1));

// ===== C: the same burst under the free-plan daily limits (Worker 100,000 requests, Firestore 50,000 reads and 20,000 writes) =====
function clientAttempts(model) { return model === "old" ? 4 : 3; }
async function burstWithLimits(model) {
  c = fresh(); docs = new Map(); _clearMemo(); limits = { reads: 50000, writes: 20000 }; let workerReq = 0, got = 0, gaveUp = 0;
  const one = async (t) => {
    for (let a = 0; a < clientAttempts(model); a++) {
      workerReq++;
      if (workerReq > 100000) { if (model === "old") return "blocked"; return "blocked"; }   // the Worker's daily request limit: the platform refuses the call
      const r = await ck(t); if (r.status === 200) return "ok";
      if (r.status < 500) return "refused";
      // a 5xx: the old app retries at once after a short pause, the new one waits a random few minutes (not counted within this burst)
      if (model === "new") return "backoff";
    }
    return "gaveup";
  };
  const out = {};
  for (let i = 0; i < N; i += CHUNK) await Promise.all(toks.slice(i, i + CHUNK).map((t) => one(t).then((x) => { out[x] = (out[x] || 0) + 1; })));
  limits = null; return { out, workerReq, firestoreReads: c.get, firestoreWrites: c.writes, throttled: c.quota429 };
}
console.log("\nC. The same " + N + " people on the free plans (Worker 100,000 requests a day, Firestore 50,000 reads and 20,000 writes a day)");
const C = await burstWithLimits(process.env.MODEL || "old");
console.log("  " + JSON.stringify(C));
console.log("  people who got a key: " + (C.out.ok || 0) + " of " + N + " (" + (((C.out.ok || 0) / N) * 100).toFixed(1) + "%)");
console.log("\nSubrequests per /contentKey call: " + (A.subreq / N).toFixed(1) + " (the free plan allows 50)");
