"use strict";

/**
 * Toute route de configuration vérifie la session elle-même (2026-12-25).
 *
 * « Frais », « règles de change », « taux » et le journal AML ne lisaient que `req.user`, posé
 * par une barrière désactivée par défaut (`AUTH_BARRIER_STRICT`) : même un
 * administrateur était refusé. Vrais routeurs et vraie garde ; seul le dernier
 * gestionnaire, qui appelle Tx-Core, est remplacé.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const jwt = require("jsonwebtoken");

const SECRET = "secret-de-test-assez-long-pour-hs256-0123456789";
process.env.JWT_SECRET = SECRET;
delete process.env.JWT_KEYS;
delete process.env.AUTH_BARRIER_STRICT;
process.env.SERVICE_PAYNOVAL_URL = process.env.SERVICE_PAYNOVAL_URL || "http://localhost:5001";
process.env.GATEWAY_INTERNAL_TOKEN = "GW_token_de_test_suffisamment_long_0123456789";

// Redis simulé, vide : le personnel est refusé sans lui.
require("../../src/services/rateLimitStore").getClient = () => ({ mget: async (keys) => keys.map(() => null) });

const ROUTERS = {
  "/fees": "../../routes/fees",
  "/fx-rules": "../../routes/fxRules",
  "/exchange-rates": "../../routes/admin/exchangeRates.routes",
  "/pricing-rules": "../../routes/pricingRulesRoutes",
  "/aml/logs": "../../routes/aml",
};

const app = express();
for (const [prefix, file] of Object.entries(ROUTERS)) {
  const router = require(file);
  for (const { route } of router.stack.filter((layer) => layer.route)) {
    route.stack.at(-1).handle = (_req, res) => res.status(299).end();
  }
  app.use(prefix.replace(/\/logs$/, ""), router);
}

const token = (role) => jwt.sign({ id: "64ab64ab64ab64ab64ab64ab", role, mode: "live" }, SECRET, { algorithm: "HS256", expiresIn: "5m" });

async function read(path, headers = {}) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { status } = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers });
  server.close();
  return status;
}

for (const path of Object.keys(ROUTERS)) {
  test(`⚠️ ${path} : administrateur accepté, client et anonyme refusés`, async () => {
    assert.equal(await read(path, { authorization: `Bearer ${token("admin")}` }), 299);
    assert.equal(await read(path, { authorization: `Bearer ${token("user")}` }), 403);
    assert.equal(await read(path), 401);
  });
}

test("un jeton interne sans personne n'ouvre pas les frais ni les règles de change", async () => {
  const headers = { "x-internal-token": process.env.GATEWAY_INTERNAL_TOKEN };
  for (const path of ["/fees", "/fx-rules"]) assert.ok([401, 403].includes(await read(path, headers)), path);
});

test("la simulation de frais et le taux restent publics", async () => {
  assert.equal(await read("/fees/simulate"), 299);
  assert.equal(await read("/exchange-rates/rate"), 299);
});
