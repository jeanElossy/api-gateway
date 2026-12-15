"use strict";

/**
 * Relais du KYC Sumsub par la passerelle (2026-12-15).
 *
 * Le rappel Sumsub est signé sur ses octets EXACTS (`X-Payload-Digest`) : la
 * passerelle doit le relayer au backend sans jamais le réécrire, comme les
 * rappels de paiement (`webhookRawBodyForwarded.test.js`).
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { writeProxyBody } = require("../../src/utils/proxyBody");

const APP = fs.readFileSync(path.join(__dirname, "../../src/app.js"), "utf8");

function liste(nom) {
  const debut = APP.indexOf(`const ${nom} = [`);
  return APP.slice(debut, APP.indexOf("];", debut));
}

test("parseur BRUT sur le seul chemin du rappel, monté AVANT express.json", () => {
  const raw = APP.indexOf('app.use(\n  "/api/v1/sumsub/webhook",\n  express.raw(');
  const json = APP.indexOf("app.use(express.json(");
  assert.ok(raw > 0, "parseur brut absent");
  assert.ok(json > raw, "le parseur brut doit précéder express.json (le premier parseur gagne)");
});

test("/api/v1/sumsub relayé au backend ; seul le rappel est ouvert, en EXACT", () => {
  assert.ok(liste("PRINCIPAL_PREFIXES").includes('"/api/v1/sumsub",'));
  assert.ok(liste("OPEN_EXACT").includes('"/api/v1/sumsub/webhook",'));
  assert.equal(liste("OPEN_PREFIX").includes('"/api/v1/sumsub'), false, "le jeton du SDK reste derrière la barrière");
});

test("corps BRUT : retransmis octet pour octet, avec sa longueur exacte", () => {
  const octets = Buffer.from('{"type":"applicantReviewed",  "applicantId":"a1","x":1.0}', "utf8");
  const headers = {};
  const writes = [];
  const proxyReq = {
    setHeader: (k, v) => (headers[k] = v),
    write: (b) => writes.push(b),
  };
  let fixCalled = false;

  writeProxyBody(proxyReq, { body: octets }, { fixRequestBody: () => (fixCalled = true) });

  assert.equal(fixCalled, false, "un corps brut ne doit jamais être re-sérialisé");
  assert.equal(headers["Content-Length"], octets.length);
  assert.equal(Buffer.compare(writes[0], octets), 0, "les octets signés arrivent intacts");
});

test("corps JSON ordinaire : chemin habituel inchangé", () => {
  let fixCalled = false;
  writeProxyBody({ setHeader() {}, write() {} }, { body: { a: 1 } }, { fixRequestBody: () => (fixCalled = true) });
  assert.equal(fixCalled, true);
});

test("le relais principal écrit le corps par writeProxyBody, en dernier", () => {
  assert.match(APP, /writeProxyBody\(proxyReq, req, \{ fixRequestBody \}\);/);
  assert.doesNotMatch(APP, /^\s*fixRequestBody\(proxyReq, req\);/m, "plus aucun appel direct qui sérialiserait un Buffer");
});
