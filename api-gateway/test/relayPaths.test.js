"use strict";

/**
 * ADRESSE RÉELLEMENT DEMANDÉE À TX-CORE (2026-12-26).
 *
 * Le relais ajoute le chemin de la route à son préfixe. Un préfixe qui le
 * répétait donnait `/limits/operator/operator` : 404, donc aucun code promo
 * accepté et aucun montant minimum annoncé. Les essais ne lisaient que le texte
 * des fichiers ; ici le VRAI routeur et le VRAI relais tournent, seul le réseau
 * est remplacé.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const express = require("express");

const ROOT = path.join(__dirname, "..");
const requested = [];

function stub(id, exports) {
  const file = require.resolve(id, { paths: [ROOT] });
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

const letIn = (req, _res, next) => {
  req.user = { _id: "u1", role: "superadmin" };
  next();
};

process.env.TRANSACTIONS_API_BASE_URL = "http://tx-core.test";
process.env.TX_CORE_INTERNAL_TOKEN = "jeton-de-test";
stub("axios", async (config) => {
  requested.push(`${config.method} ${config.url}`);
  return { status: 200, data: { success: true } };
});
// La vraie configuration exige des secrets et arrête le processus sans eux.
stub("./src/config", {});
stub("./src/middlewares/auth", { protect: letIn, authMiddleware: letIn });

/** Fait passer une requête dans un routeur, sans serveur. */
function send(routerFile, method, url) {
  const router = require(path.join(ROOT, "routes", routerFile));
  return new Promise((resolve, reject) => {
    // Prototype d'Express : le relais lit `req.path`, calculé par lui.
    const own = { method, url, originalUrl: url, headers: {}, query: {}, body: {} };
    const req = Object.create(express.request, Object.fromEntries(Object.entries(own).map(([k, value]) => [k, { value, writable: true }])));
    const res = {
      status() { return res; },
      setHeader() {},
      json() { resolve(requested.pop()); },
    };
    router.handle(req, res, (err) => reject(err || new Error(`route introuvable : ${method} ${url}`)));
  });
}

const CASES = [
  ["limitsRoutes.js", "GET", "/", "/api/v1/limits"],
  ["limitsRoutes.js", "GET", "/operator", "/api/v1/limits/operator"],
  ["promotionsRoutes.js", "POST", "/preview", "/api/v1/promotions/preview"],
  ["publicRoutes.js", "GET", "/fees/simulate", "/api/v1/fees/simulate"],
  ["publicRoutes.js", "GET", "/exchange-rates/rate", "/api/v1/exchange-rates/rate"],
];

for (const [file, method, url, expected] of CASES) {
  test(`${file} ${method} ${url} → ${expected}`, async () => {
    assert.equal(await send(file, method, url), `${method} http://tx-core.test${expected}`);
  });
}

test("aucun préfixe de relais ne répète la fin de sa route", () => {
  for (const file of fs.readdirSync(path.join(ROOT, "routes"), { recursive: true }).filter((f) => String(f).endsWith(".js"))) {
    const src = fs.readFileSync(path.join(ROOT, "routes", String(file)), "utf8");
    for (const [, route, prefix] of src.matchAll(/router\.\w+\(\s*"(\/[^"]+)"[^;]*?relayerVers\("([^"]+)"\)/g)) {
      assert.equal(prefix.endsWith(route), false, `${file} : ${prefix} + ${route}`);
    }
  }
});
