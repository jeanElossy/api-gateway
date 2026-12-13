"use strict";

/**
 * ============================================================================
 * `/api/v1/payout-recipients/verify` — CE QUE LE BORD DOIT TENIR (2026-12-12)
 * ============================================================================
 *
 * Nom du titulaire d'un numéro, vérifié chez l'opérateur par Tx-Core et montré
 * masqué à l'expéditeur avant l'envoi. Le bord : JWT obligatoire, plafond par
 * compte nommé, listes FERMÉES en entrée et en sortie, codes relayés, rien de
 * journalisé.
 *
 * Chaque test échoue si l'on réintroduit la faute qu'il garde (règle B.5).
 * Logique pure et lecture de sources : ni serveur, ni configuration, ni réseau.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const relay = require("../src/services/payoutRecipientRelay");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

function arrayBlock(src, name) {
  const start = src.indexOf(`const ${name} = [`);
  assert.ok(start >= 0, `${name} introuvable`);
  return src.slice(start, src.indexOf("];", start));
}

/* ========================================================================== */
/* 1. Montage : JWT obligatoire, rien d'ouvert                                */
/* ========================================================================== */

test("route montée, et absente d'OPEN_PREFIX comme d'OPEN_EXACT (JWT obligatoire)", () => {
  const app = stripComments(read("src/app.js"));
  assert.match(app, /app\.use\("\/api\/v1\/payout-recipients", require\("\.\.\/routes\/payoutRecipients"\)\)/);
  for (const list of ["OPEN_PREFIX", "OPEN_EXACT"]) {
    assert.doesNotMatch(arrayBlock(app, list), /payout-recipients/, list);
  }
});

test("montée AVANT le proxy final vers le backend principal", () => {
  const app = stripComments(read("src/app.js"));
  const mount = app.indexOf('app.use("/api/v1/payout-recipients"');
  const proxy = app.indexOf("Array.from(new Set(PRINCIPAL_PREFIXES))");
  assert.ok(mount >= 0);
  assert.ok(proxy >= 0, "boucle du proxy final introuvable");
  assert.ok(mount < proxy, "le proxy absorberait la route");
  assert.doesNotMatch(arrayBlock(app, "PRINCIPAL_PREFIXES"), /payout-recipients/);
});

test("chaîne : protect, PUIS plafond nommé par compte, PUIS relais vers Tx-Core", () => {
  const r = stripComments(read("routes/payoutRecipients.js"));
  assert.match(r, /router\.post\("\/verify", protect, verifyLimiter, verify\)/);
  assert.match(r, /name: "gw-payout-recipient-verify"/);
  assert.match(r, /keyGenerator: relay\.verifyLimiterKey/);
  assert.match(r, /require\("\.\.\/src\/middlewares\/rateLimiter"\)/);
  assert.match(r, /chemin: "\/payout-recipients\/verify"/);
  assert.match(r, /relay\.pickVerifyBody\(req\.body\)/);
  assert.match(r, /relay\.pickVerifyResponse\(out\)/);
  assert.match(r, /"Cache-Control", "no-store"/);
});

test("le relais passe par appelerTxCore : le JWT de l'utilisateur est retransmis à Tx-Core", () => {
  const r = stripComments(read("routes/payoutRecipients.js"));
  assert.match(r, /appelerTxCore\(\{/);
  // `relayerVers` retire `Authorization` : Tx-Core ne verrait qu'une identité
  // ASSERTÉE, qu'il refuse sur cette route (USER_TOKEN_REQUIRED).
  assert.doesNotMatch(r, /relayerVers/);
  assert.match(read("src/services/transactions/phoneSecurity.js"), /if \(hasAuth\) headers\.Authorization = incomingAuth;/);
});

/* ========================================================================== */
/* 2. Listes fermées                                                          */
/* ========================================================================== */

test("entrée : seuls rail, provider et phone partent, textes bornés", () => {
  assert.deepEqual(
    relay.pickVerifyBody({ rail: " mobilemoney ", provider: "orange", phone: "+225 07 00 49 59 52", userId: "x", $where: "1" }),
    { rail: "mobilemoney", provider: "orange", phone: "+225 07 00 49 59 52" }
  );
  for (const body of [
    null,
    [],
    "x",
    {},
    { rail: "mobilemoney", provider: "orange" },
    { rail: "mobilemoney", provider: "orange", phone: 2250700495952 },
    { rail: "mobilemoney", provider: { $ne: null }, phone: "+2250700495952" },
    { rail: "mobilemoney", provider: "orange", phone: "+" + "2".repeat(64) },
    { rail: " ", provider: "orange", phone: "+2250700495952" },
  ]) {
    assert.equal(relay.pickVerifyBody(body), null, JSON.stringify(body));
  }
});

test("sortie : vérifié AVEC nom masqué, ou non vérifié avec une raison connue — rien d'autre ne passe", () => {
  assert.deepEqual(
    relay.pickVerifyResponse({ success: true, verified: true, holderNameMasked: "AWA K.", holderName: "Awa Koné", phone: "+2250700495952" }),
    { success: true, verified: true, holderNameMasked: "AWA K." }
  );
  for (const reason of ["UNSUPPORTED", "NOT_FOUND", "UNAVAILABLE"]) {
    assert.deepEqual(relay.pickVerifyResponse({ success: true, verified: false, reason }), { success: true, verified: false, reason });
  }
  for (const body of [
    null,
    {},
    { success: false, verified: true, holderNameMasked: "AWA K." },
    { success: true, verified: true },
    { success: true, verified: true, holderNameMasked: "" },
    { success: true, verified: true, holderNameMasked: "A".repeat(65) },
    { success: true, verified: "true", holderNameMasked: "AWA K." },
    { success: true, verified: false, reason: "MAYBE" },
    { success: true, verified: false },
  ]) {
    assert.equal(relay.pickVerifyResponse(body), null, JSON.stringify(body));
  }
});

/* ========================================================================== */
/* 3. Erreurs relayées avec leur code                                         */
/* ========================================================================== */

const txErr = (status, data, headers = {}) => Object.assign(new Error("refus"), { status, response: { status, data, headers } });

test("refus métier de Tx-Core relayé AVEC son code et son statut", () => {
  for (const [status, code] of [
    [400, "RECIPIENT_PHONE_INVALID"],
    [400, "INVALID_REQUEST"],
    [422, "PAYOUT_RAIL_NOT_SUPPORTED"],
    [422, "PAYOUT_PROVIDER_NOT_SUPPORTED"],
    [422, "DESTINATION_COUNTRY_NOT_SUPPORTED"],
    [422, "OPERATOR_NOT_ALLOWED_FOR_COUNTRY"],
    [401, "USER_TOKEN_REQUIRED"],
  ]) {
    const out = relay.buildRelayError(txErr(status, { success: false, status, code, message: "Message de Tx-Core." }));
    assert.equal(out.status, status);
    assert.deepEqual(out.body, { success: false, code, message: "Message de Tx-Core." });
  }
});

test("plafond de Tx-Core : 429 relayé avec code, retryAfterSec et Retry-After", () => {
  const out = relay.buildRelayError(
    txErr(429, { success: false, status: 429, code: "RECIPIENT_VERIFY_RATE_LIMITED", message: "Trop.", retryAfterSec: 1200 }, { "retry-after": "1200" })
  );
  assert.equal(out.status, 429);
  assert.equal(out.retryAfter, "1200");
  assert.deepEqual(out.body, { success: false, code: "RECIPIENT_VERIFY_RATE_LIMITED", message: "Trop.", retryAfterSec: 1200 });
});

test("panne : dite comme telle (5xx), jamais transformée en « non vérifié » ; le code de Tx-Core est gardé s'il existe", () => {
  const down = relay.buildRelayError(Object.assign(new Error("ECONNREFUSED"), { status: 502 }));
  assert.equal(down.status, 502);
  assert.equal(down.body.code, "TX_CORE_UNAVAILABLE");
  assert.equal(down.body.verified, undefined);

  const cooldown = relay.buildRelayError(txErr(503, { error: "provider_cooldown", cooldown: { retryAfterSec: 30 } }));
  assert.equal(cooldown.status, 503);
  assert.equal(cooldown.body.code, "TX_CORE_UNAVAILABLE");

  const coded = relay.buildRelayError(txErr(503, { success: false, code: "SERVICE_PAUSED", message: "Maintenance." }));
  assert.deepEqual(coded.body, { success: false, code: "SERVICE_PAUSED", message: "Maintenance." });
});

test("une erreur relayée ne transporte aucun champ hors liste (pile, détails, numéro)", () => {
  const out = relay.buildRelayError(
    txErr(400, { success: false, code: "RECIPIENT_PHONE_INVALID", message: "Numéro invalide.", stack: "Error at …", errors: { phone: "+2250700495952" } })
  );
  assert.deepEqual(Object.keys(out.body).sort(), ["code", "message", "success"]);
});

/* ========================================================================== */
/* 4. Plafond de bord par compte                                              */
/* ========================================================================== */

test("plafond de bord : clé = compte vérifié, même code que Tx-Core, Retry-After posé", () => {
  assert.equal(relay.verifyLimiterKey({ user: { _id: "u1" }, ip: "1.2.3.4" }), "rcpt-verify:u1");
  assert.equal(relay.verifyLimiterKey({ user: { _id: "u2" }, ip: "1.2.3.4" }), "rcpt-verify:u2");
  assert.equal(relay.EDGE_VERIFY_LIMIT.windowMs, 60 * 60 * 1000);
  assert.ok(relay.EDGE_VERIFY_LIMIT.defaultMax >= 20, "le bord ne doit pas couper avant la règle de Tx-Core");

  const headers = {};
  const res = {
    setHeader: (k, v) => (headers[k.toLowerCase()] = v),
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
  relay.verifyLimitHandler({ rateLimit: { resetTime: new Date(Date.now() + 90_000) } }, res, () => {}, { windowMs: 3_600_000 });
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, "RECIPIENT_VERIFY_RATE_LIMITED");
  assert.ok(res.body.retryAfterSec >= 89 && res.body.retryAfterSec <= 90);
  assert.equal(headers["retry-after"], String(res.body.retryAfterSec));
});

/* ========================================================================== */
/* 5. Rien de journalisé : ni numéro, ni nom                                  */
/* ========================================================================== */

test("journal verbeux : le champ `phone` d'un corps est masqué", () => {
  assert.match(read("src/middlewares/logger.js"), /'answer', 'securityAnswer', 'phone',/);
});

test("la route ne journalise ni le corps reçu, ni la réponse de Tx-Core", () => {
  const r = stripComments(read("routes/payoutRecipients.js"));
  const logs = r.match(/logger\.\w+\([^;]*\);/g) || [];
  assert.equal(logs.length, 1);
  // Les métadonnées journalisées : le statut HTTP, rien d'autre.
  const meta = logs[0].replace(/^logger\.\w+\(\s*"[^"]*"\s*,?/, "");
  assert.equal(meta.replace(/\s+/g, ""), "{status});");
  assert.doesNotMatch(stripComments(read("src/services/payoutRecipientRelay.js")), /logger|console\./);
});
