"use strict";

/** Les pages de conformité rendaient l'adresse et le téléphone des clients en clair (2026-12-25). */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const maskPiiResponse = require("../../src/middlewares/maskPiiResponse");
const { maskDeep } = require("../../src/utils/piiMasking");

test("adresse et téléphone sont cachés dans le corps rendu", () => {
  let sent;
  const res = { set() {}, json: (body) => (sent = body) };
  maskPiiResponse({}, res, () => res.json({ data: [{ toEmail: "ama@mail.ci", amount: 50, details: { recipientPhone: "+2250700000001" } }] }));
  assert.doesNotMatch(JSON.stringify(sent), /ama@mail|0700000001/);
  assert.equal(sent.data[0].amount, 50);
});

test("les deux routes de la console passent par ce masque, avant le relais", () => {
  for (const file of ["adminComplianceRoutes.js", "aml.js"]) {
    const src = fs.readFileSync(path.join(__dirname, "../../routes", file), "utf8");
    assert.match(src, /maskPiiResponse,\s*relayerVers\(/);
  }
});

test("un objet présent deux fois est masqué les deux fois", () => {
  const client = { email: "ama@mail.ci" };
  assert.deepEqual(maskDeep([client, client]).map((c) => c.email), [maskDeep(client).email, maskDeep(client).email]);
});
