"use strict";

/**
 * Code du payeur (2026-12-14) : relais client (`/transactions/payer-code`) et
 * invité (`/pay/collections/:reference/payer-code`). Listes fermées en entrée
 * et en sortie, code jamais cité dans une erreur ni un journal, route invité
 * ouverte même en barrière stricte.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { validatePayerCode, validateGuestPayerCode } = require("../src/middlewares/validatePayerCode");
const { handleGuestPayerCode, reponseCodePayeur } = require("../controllers/paymentController");

const ROOT = path.join(__dirname, "..");
const lire = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");

function run(mw, req) {
  let statusCode = null;
  let body = null;
  let passed = false;
  const res = {
    status(c) {
      statusCode = c;
      return this;
    },
    json(b) {
      body = b;
      return this;
    },
    setHeader() {},
  };
  mw(req, res, () => {
    passed = true;
  });
  return { statusCode, body, passed, req };
}

test("client : liste fermée — seuls transactionId et otp traversent", () => {
  const out = run(validatePayerCode({ withOtp: true }), {
    body: { transactionId: "a".repeat(24), otp: " 123456 ", userId: "autre", amount: 1e9 },
  });
  assert.equal(out.passed, true);
  assert.deepEqual(out.req.body, { transactionId: "a".repeat(24), otp: "123456" });
});

test("client : format invalide refusé SANS citer la valeur", () => {
  for (const otp of ["12", "abcdef", "123456789"]) {
    const out = run(validatePayerCode({ withOtp: true }), { body: { transactionId: "a".repeat(24), otp } });
    assert.equal(out.statusCode, 400);
    assert.equal(JSON.stringify(out.body).includes(otp), false);
  }
  assert.equal(run(validatePayerCode({ withOtp: false }), { body: { transactionId: "x" } }).statusCode, 400);
});

test("invité : référence contrôlée, corps réduit au code", () => {
  const ok = run(validateGuestPayerCode({ withOtp: true }), {
    params: { reference: "COL-abc_1" },
    body: { otp: "4321", cagnotteId: "x" },
  });
  assert.equal(ok.passed, true);
  assert.deepEqual(ok.req.body, { otp: "4321" });

  const bad = run(validateGuestPayerCode({ withOtp: false }), { params: { reference: "../x" }, body: {} });
  assert.equal(bad.statusCode, 400);
});

test("invité : relais vers Tx-Core avec le jeton interne, réponse en liste fermée", async () => {
  const saved = { ...process.env };
  process.env.TX_CORE_URL = "https://txcore.invalid";
  process.env.TX_CORE_INTERNAL_TOKEN = "jeton-interne";
  try {
    const calls = [];
    const http = {
      post: async (url, body, opts) => {
        calls.push({ url, body, opts });
        return {
          status: 200,
          headers: {},
          data: { success: true, status: "processing", collection: "COL-1", secretInterne: "x", nextAction: null },
        };
      },
    };
    const handler = handleGuestPayerCode("payer-code", { http });
    let sent = null;
    const res = {
      status(c) {
        sent = { status: c };
        return this;
      },
      json(b) {
        sent.body = b;
        return this;
      },
      setHeader() {},
    };
    await handler({ params: { reference: "COL-1" }, body: { otp: "4321" }, headers: {} }, res);

    assert.equal(calls[0].url, "https://txcore.invalid/api/v1/collections/COL-1/payer-code");
    assert.equal(calls[0].opts.headers["x-internal-token"], "jeton-interne");
    assert.equal(sent.status, 200);
    assert.equal(sent.body.secretInterne, undefined, "liste fermée en sortie");
    assert.equal(sent.body.status, "processing");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test("invité : Tx-Core injoignable ⇒ 502 neutre, jamais 200", async () => {
  const saved = { ...process.env };
  process.env.TX_CORE_URL = "https://txcore.invalid";
  process.env.TX_CORE_INTERNAL_TOKEN = "jeton-interne";
  try {
    const handler = handleGuestPayerCode("payer-code", {
      http: { post: async () => Promise.reject(Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" })) },
    });
    let status = null;
    const res = { status(c) { status = c; return this; }, json() { return this; }, setHeader() {} };
    await handler({ params: { reference: "COL-1" }, body: { otp: "4321" }, headers: {} }, res);
    assert.equal(status, 502);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
  assert.deepEqual(reponseCodePayeur({ code: "PAYER_CODE_INVALID", message: "m", extra: 1 }), {
    code: "PAYER_CODE_INVALID",
    message: "m",
  });
});

test("câblage : routes montées avec leurs gardes ; paiement invité ouvert en barrière stricte", () => {
  const tx = lire("routes", "transactions.js");
  assert.match(tx, /router\.post\("\/payer-code", validatePayerCode\(\{ withOtp: true \}\), controller\.submitPayerCode\);/);
  assert.match(tx, /router\.post\("\/payer-code-resend", validatePayerCode\(\{ withOtp: false \}\), controller\.resendPayerCode\);/);

  const pay = lire("routes", "payment.js");
  assert.match(pay, /"\/collections\/:reference\/payer-code",\s*publicCollectionLimiter,\s*validateGuestPayerCode\(\{ withOtp: true \}\)/);
  assert.match(pay, /"\/collections\/:reference\/payer-code-resend",\s*publicCollectionLimiter,/);

  const app = lire("src", "app.js");
  const debut = app.indexOf("const OPEN_PREFIX = [");
  const liste = app.slice(debut, app.indexOf("];", debut));
  assert.ok(liste.includes('"/api/v1/pay",'), "le paiement invité doit franchir la barrière stricte");

  // Le contrôleur client ne journalise que le statut et le code de refus.
  const ctrl = lire("controllers", "transactionsController.js");
  const bloc = ctrl.slice(ctrl.indexOf("function payerCodeHandler"), ctrl.indexOf("exports.submitPayerCode"));
  assert.doesNotMatch(bloc, /req\.body|\botp\b/);
});

test("renvoi du lien de réclamation (2026-12-16) : route montée, transactionId seul, réponse fermée", () => {
  const tx = lire("routes", "transactions.js");
  assert.match(tx, /router\.post\("\/claim-link-resend", validatePayerCode\(\{ withOtp: false \}\), controller\.resendClaimLink\);/);
  const orch = lire("src", "services", "transactions", "orchestrator.js");
  const fn = orch.slice(orch.indexOf("async function forwardClaimLinkResendOrThrow("), orch.indexOf("module.exports"));
  assert.match(fn, /body: \{ transactionId: req\.body\.transactionId \}/);
  assert.match(fn, /phoneLast4: typeof data\.phoneLast4 === "string" \? data\.phoneLast4\.slice\(-4\) : null/);
});
