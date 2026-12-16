"use strict";

/**
 * Virement Interac à travers la passerelle (2026-12-16) — dépôt, retrait vers
 * soi, transfert à un tiers au Canada. Constaté : `interac` n'était ni un rail
 * déclaré ni un schéma d'initiation, donc toute demande Interac était refusée
 * au bord (aucun schéma) avant d'atteindre Tx-Core. Ce test échoue si le rail
 * disparaît, si le type cesse d'être exigé, ou si le bénéficiaire accepte un
 * champ hors liste.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "a".repeat(32);
process.env.GATEWAY_INTERNAL_TOKEN = process.env.GATEWAY_INTERNAL_TOKEN || "b".repeat(24);
process.env.SERVICE_PAYNOVAL_URL = process.env.SERVICE_PAYNOVAL_URL || "http://tx-core.test";

const test = require("node:test");
const assert = require("node:assert/strict");

const validateTransaction = require("../src/middlewares/validateTransaction");
const allowedFlows = require("../src/tools/allowedFlows");

function runInitiate(body) {
  return new Promise((resolve, reject) => {
    const req = { body, headers: {}, socket: {}, user: { country: "CA" } };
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

const interacTransfer = (extra = {}) => ({
  txType: "TRANSFER",
  method: "INTERAC",
  provider: "interac",
  funds: "paynoval",
  destination: "interac",
  action: "send",
  amount: 50,
  fromCurrency: "CAD",
  toCurrency: "CAD",
  country: "CA",
  quoteId: "q_interac",
  interacRecipient: { name: "Marie Tremblay", email: "marie@exemple.ca" },
  ...extra,
});

test("flux autorisés : dépôt, retrait et transfert Interac déclarés", () => {
  const has = (f) => allowedFlows.some((x) => x.funds === f.funds && x.destination === f.destination && x.action === f.action);
  assert.ok(has({ funds: "interac", destination: "paynoval", action: "deposit" }));
  assert.ok(has({ funds: "paynoval", destination: "interac", action: "withdraw" }));
  assert.ok(has({ funds: "paynoval", destination: "interac", action: "send" }));
});

test("transfert Interac à un tiers : relayé avec son bénéficiaire nommé", async () => {
  const { forwarded, refused, payload } = await runInitiate(interacTransfer());
  assert.equal(refused, undefined, `refusé ${refused} : ${JSON.stringify(payload)}`);
  assert.deepEqual(forwarded.interacRecipient, { name: "Marie Tremblay", email: "marie@exemple.ca" });
  assert.equal(forwarded.txType, "TRANSFER");

  const phone = await runInitiate(interacTransfer({ interacRecipient: { name: "Marie Tremblay", phone: "+14165551234" } }));
  assert.equal(phone.refused, undefined);
});

test("transfert Interac : type exigé, bénéficiaire borné (liste fermée, +1 seulement)", async () => {
  const noType = interacTransfer();
  delete noType.txType;
  assert.equal((await runInitiate(noType)).refused, 400, "type absent");
  for (const r of [
    { name: "Marie Tremblay" },
    { name: "M", email: "m@x.ca" },
    { name: "Marie Tremblay", phone: "+2250700495952" },
    { name: "Marie Tremblay", email: "m@x.ca", iban: "FR76…" },
  ]) {
    assert.equal((await runInitiate(interacTransfer({ interacRecipient: r }))).refused, 400, JSON.stringify(r));
  }
});

test("retrait Interac vers soi : aucune coordonnée de l'appelant nécessaire", async () => {
  const body = interacTransfer({ txType: "WITHDRAW", action: "withdraw" });
  delete body.interacRecipient;
  const { refused, payload } = await runInitiate(body);
  assert.equal(refused, undefined, JSON.stringify(payload));
});
