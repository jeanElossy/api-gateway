"use strict";

/**
 * Transfert PayNoval sans l'e-mail du destinataire (2026-12-29) : l'identifiant de
 * son compte suffit et arrive intact à Tx-Core ; sans lui, l'e-mail reste exigé.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || "a".repeat(32);
process.env.GATEWAY_INTERNAL_TOKEN = process.env.GATEWAY_INTERNAL_TOKEN || "b".repeat(24);
process.env.SERVICE_PAYNOVAL_URL = process.env.SERVICE_PAYNOVAL_URL || "http://tx-core.test";

const test = require("node:test");
const assert = require("node:assert/strict");

const validateTransaction = require("../../src/middlewares/validateTransaction");

const ID = "64b7f0c2a1b2c3d4e5f60718";
const transfer = (over) => ({
  funds: "paynoval", destination: "paynoval", amount: 1500, quoteId: "q_1", toCountry: "CI", country: "CI",
  question: "Couleur ?", securityCode: "bleu", ...over,
});

const run = (body) =>
  new Promise((resolve, reject) => {
    const res = { status(code) { this.code = code; return this; }, json(payload) { resolve({ status: this.code, payload }); } };
    const req = { body, headers: {}, socket: {}, user: { country: "CI" } };
    Promise.resolve(validateTransaction("initiate")(req, res, () => resolve({ status: 200, body: req.body }))).catch(reject);
  });

test("identifiant du compte seul : accepté, transmis intact, aucun e-mail inventé", async () => {
  const recipientInfo = { receiverId: ID, name: "Awa", emailMasked: "aw****@example.com" };
  const { status, body } = await run(transfer({ recipientInfo }));
  assert.equal(status, 200);
  assert.deepEqual(body.recipientInfo, recipientInfo);
  assert.equal(body.toEmail, undefined);
});

test("e-mail seul (app plus ancienne) : toujours accepté", async () => {
  const { status, body } = await run(transfer({ toEmail: "awa@example.com" }));
  assert.equal(status, 200);
  assert.equal(body.toEmail, "awa@example.com");
});

for (const [name, recipientInfo] of [
  ["aucun destinataire", undefined],
  ["identifiant vide", { receiverId: "" }],
  ["identifiant mal formé", { receiverId: "awa" }],
  ["identifiant en objet", { receiverId: { $ne: null } }],
]) {
  test(`refusé sans e-mail : ${name}`, async () => {
    const { status } = await run(transfer(recipientInfo ? { recipientInfo } : {}));
    assert.equal(status, 400);
  });
}

test("e-mail invalide : refusé même avec un identifiant", async () => {
  const { status } = await run(transfer({ toEmail: "awa", recipientInfo: { receiverId: ID } }));
  assert.equal(status, 400);
});
