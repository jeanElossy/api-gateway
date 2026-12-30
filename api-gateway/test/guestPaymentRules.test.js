"use strict";

/**
 * PAIEMENT D'UN INVITÉ, CÔTÉ PASSERELLE (2026-12-30) : l'opérateur part avec la
 * vérification, le refus du backend garde son motif, un nom ne porte pas de lien.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET ||= "secret-de-test-secret-de-test";
process.env.SERVICE_PAYNOVAL_URL ||= "http://127.0.0.1:1";
process.env.PRINCIPAL_URL = "http://127.0.0.1:1";
process.env.PRINCIPAL_INTERNAL_TOKEN = "jeton-interne-de-test";

const { interpreterEligibilite, verifierEligibiliteInvite } = require("../controllers/paymentController");
const validatePayment = require("../src/middlewares/validatePayment");

test("minimum, maximum et montant trop faible gardent leur code et leur borne", () => {
  const refusal = (data) => interpreterEligibilite({ status: 200, data: { success: true, data: { eligible: false, ...data } } });
  const min = refusal({ code: "AMOUNT_BELOW_MINIMUM", minAmount: 1000, currency: "XOF" });
  assert.deepEqual([min.ok, min.code, min.details.minAmount], [false, "AMOUNT_BELOW_MINIMUM", 1000]);
  const max = refusal({ code: "AMOUNT_ABOVE_MAXIMUM", maxAmount: 5000, currency: "XOF" });
  assert.deepEqual([max.code, max.details.maxAmount], ["AMOUNT_ABOVE_MAXIMUM", 5000]);
  assert.equal(refusal({ code: "AMOUNT_TOO_LOW_AFTER_FEES" }).code, "AMOUNT_TOO_LOW_AFTER_FEES");
});

test("la vérification porte le rail et l'opérateur : sans eux, aucun prix n'est calculé", async () => {
  let sent;
  const http = { get: async (_url, options) => ((sent = options.params), { status: 200, data: { success: true, data: { eligible: true, cagnotteId: "c1" } } }) };
  await verifierEligibiliteInvite({ corps: { cagnotteCode: "PN-ABC", amount: 2000, currency: "XOF" }, reqId: "r", rail: "mobilemoney", provider: "wave", http });
  assert.deepEqual([sent.rail, sent.provider, sent.amount], ["mobilemoney", "wave", 2000]);
});

test("un nom d'invité ne porte ni lien ni HTML", () => {
  const run = (donorName) => {
    const body = { provider: "mobilemoney", amount: 1000, currency: "XOF", phoneNumber: "+2250701020304", operator: "wave", country: "CI", donorName };
    let passed = false;
    const res = { status: () => res, json: () => res };
    validatePayment({ body, headers: {}, ip: "127.0.0.1" }, res, () => (passed = true));
    return passed;
  };
  for (const bad of ["<b>PayNoval</b>", "Gagnez http://vol.test", "Cadeau WWW.vol.test"]) assert.equal(run(bad), false, bad);
  for (const good of ["N'Guessan Aïcha-Marie", "Ets. Koné & Fils (Abidjan)"]) assert.equal(run(good), true, good);
});
