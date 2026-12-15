"use strict";

/**
 * Ticket de vérification du titulaire à travers la passerelle (2026-12-13).
 *
 * Constaté en le construisant : la réponse de `/verify` est relayée par une
 * liste FERMÉE (le ticket aurait été perdu), et `stripUnknown` retire de
 * l'initiation tout champ non déclaré (le ticket n'aurait jamais atteint
 * Tx-Core, qui aurait revérifié à chaque envoi). Ce test échoue si l'un des
 * deux revient — ou si la passerelle relaie autre chose qu'un ticket bien formé.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "a".repeat(32);
process.env.GATEWAY_INTERNAL_TOKEN = process.env.GATEWAY_INTERNAL_TOKEN || "b".repeat(24);
process.env.SERVICE_PAYNOVAL_URL = process.env.SERVICE_PAYNOVAL_URL || "http://tx-core.test";

const test = require("node:test");
const assert = require("node:assert/strict");

const relay = require("../src/services/payoutRecipientRelay");
const validateTransaction = require("../src/middlewares/validateTransaction");

const TICKET = `v1.FOUND.1765620900000.${"A".repeat(40)}b_-`;

test("réponse de /verify : ticket bien formé relayé, avec le nom ou la raison", () => {
  assert.deepEqual(
    relay.pickVerifyResponse({ success: true, verified: true, holderNameMasked: "AWA K.", verificationTicket: TICKET }),
    { success: true, verified: true, holderNameMasked: "AWA K.", verificationTicket: TICKET }
  );
  const nf = TICKET.replace("v1.FOUND.", "v1.NOT_FOUND.");
  assert.deepEqual(
    relay.pickVerifyResponse({ success: true, verified: false, reason: "NOT_FOUND", verificationTicket: nf }),
    { success: true, verified: false, reason: "NOT_FOUND", verificationTicket: nf }
  );
});

test("réponse de /verify : ticket mal formé ou porteur d'autre chose ⇒ non relayé, réponse intacte", () => {
  for (const bad of ["x", `${TICKET} `, "v1.FOUND.1765620900000.+2250700495952", `v2.FOUND.1765620900000.${"A".repeat(43)}`, 42, { a: 1 }]) {
    assert.deepEqual(
      relay.pickVerifyResponse({ success: true, verified: true, holderNameMasked: "AWA K.", verificationTicket: bad }),
      { success: true, verified: true, holderNameMasked: "AWA K." },
      String(bad)
    );
  }
});

function runInitiate(body) {
  return new Promise((resolve, reject) => {
    const req = { body, headers: {}, socket: {}, user: { country: "CI" } };
    const res = {
      status(code) {
        this.code = code;
        return this;
      },
      json(payload) {
        resolve({ refused: this.code, payload });
      },
    };
    Promise.resolve(validateTransaction("initiate")(req, res, () => resolve({ forwarded: req.body }))).catch(reject);
  });
}

const transferToMobileMoney = (extra = {}) => ({
  txType: "TRANSFER",
  method: "MOBILE_MONEY",
  provider: "orange",
  funds: "paynoval",
  destination: "mobilemoney",
  operator: "orange",
  phoneNumber: "+2250700495952",
  amount: 5000,
  fromCurrency: "XOF",
  toCurrency: "XOF",
  country: "CI",
  fromCountry: "CI",
  toCountry: "CI",
  quoteId: "q_mm",
  securityQuestion: "Ville de naissance ?",
  securityAnswer: "Abidjan",
  ...extra,
});

test("initiation : le ticket survit à la validation et part vers Tx-Core tel qu'envoyé", async () => {
  const { forwarded, refused, payload } = await runInitiate(transferToMobileMoney({ recipientVerificationTicket: TICKET }));
  assert.equal(refused, undefined, `refusé ${refused} : ${JSON.stringify(payload)}`);
  assert.equal(forwarded.recipientVerificationTicket, TICKET);
});

test("initiation : ticket hors forme (caractères ouverts, trop long) ⇒ refusé au bord, jamais relayé", async () => {
  for (const bad of ["v1.FOUND.<script>", "a".repeat(129), "v1 FOUND"]) {
    const { refused } = await runInitiate(transferToMobileMoney({ recipientVerificationTicket: bad }));
    assert.equal(refused, 400, bad.slice(0, 20));
  }
});

test("initiation sans ticket : inchangée", async () => {
  const { forwarded, refused } = await runInitiate(transferToMobileMoney());
  assert.equal(refused, undefined);
  assert.equal(forwarded.recipientVerificationTicket, undefined);
});

/* Garde-fou « nouveau numéro » de Tx-Core (2026-12-15) */

test("initiation : la confirmation du premier envoi survit à la validation (booléen strict)", async () => {
  const ok = await runInitiate(transferToMobileMoney({ newRecipientAcknowledged: true, recipientName: "Awa Koné" }));
  assert.equal(ok.forwarded.newRecipientAcknowledged, true);
  assert.equal(ok.forwarded.recipientName, "Awa Koné");

  const asString = await runInitiate(transferToMobileMoney({ newRecipientAcknowledged: "true" }));
  assert.equal(asString.refused, 400, "« true » en texte n'est pas une confirmation");

  const absent = await runInitiate(transferToMobileMoney());
  assert.equal(absent.forwarded.newRecipientAcknowledged, undefined);
});
