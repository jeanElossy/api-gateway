"use strict";

/** Même règle que Tx-Core (`test/kycStatusDecides.test.js`) : le statut décide, pas l'ancien niveau. */
const test = require("node:test");
const assert = require("node:assert/strict");

// Posées avant le `require` : la configuration est validée au chargement.
process.env.JWT_SECRET ||= "a".repeat(32);
process.env.GATEWAY_INTERNAL_TOKEN ||= "b".repeat(24);
process.env.SERVICE_PAYNOVAL_URL ||= "http://localhost:1";

const { buildEligibilityFailure, normalizeUserForTransactions } = require("../../src/middlewares/requireTransactionEligibility");

const codes = (extra) =>
  buildEligibilityFailure(
    normalizeUserForTransactions({ emailVerified: true, phoneVerified: true, accountStatus: "active", kycLevel: 2, ...extra })
  )
    .map((failure) => failure.code)
    .join(" ");

test("un client rejeté ou gelé est refusé malgré son ancien niveau 2", () => {
  for (const kycStatus of ["rejected", "pending"]) assert.match(codes({ kycStatus }), /KYC/);
});

test("un client vérifié passe", () => {
  assert.doesNotMatch(codes({ kycStatus: "verified" }), /KYC/);
});
