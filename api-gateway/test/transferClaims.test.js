"use strict";

/**
 * `/api/v1/transfer-claims` (2026-11-04) — la passerelle ne relaie qu'une liste
 * fermée de champs bornés, n'en journalise aucun, et n'exige pas de JWT (le
 * destinataire n'a pas de compte : Tx-Core vérifie jeton, code et réponse).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

test("route publique, montée et ouverte sans JWT", () => {
  const app = read("src/app.js");
  assert.match(app, /app\.use\("\/api\/v1\/transfer-claims", require\("\.\.\/routes\/transferClaims"\)\)/);
  const open = app.slice(app.indexOf("const OPEN_PREFIX = ["), app.indexOf("];", app.indexOf("const OPEN_PREFIX = [")));
  assert.match(open, /"\/api\/v1\/transfer-claims"/);
});

test("liste fermée de champs, bornés ; limite par adresse IP sur chaque route", () => {
  const r = read("routes/transferClaims.js");
  assert.match(r, /const CODE = \/\^\\d\{6\}\$\//);
  assert.match(r, /answer\.length > 200/);
  for (const action of ["inspect", "code", "claim", "refuse"]) {
    assert.match(r, new RegExp(`router\\.post\\("/${action}", perIp\\(`), action);
  }
  assert.match(r, /Cache-Control", "no-store"/);
});

test("le vrai routeur relaie un jeton de 16 lettres et chiffres, et rien d'autre", async (t) => {
  // Module factice posé AVANT le routeur : le vrai charge la configuration et le réseau.
  const txCorePath = require.resolve("../src/services/transactions/txCore");
  const relayed = [];
  const appelerTxCore = async ({ chemin, body }) => {
    relayed.push({ chemin, body });
    return { status: 200, body: { success: true } };
  };
  require.cache[txCorePath] = { id: txCorePath, filename: txCorePath, loaded: true, exports: { appelerTxCore } };
  const app = require("express")();
  app.use("/claims", require("../routes/transferClaims"));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => {
    server.close();
    delete require.cache[txCorePath];
  });

  const inspect = async (token) =>
    (
      await fetch(`http://127.0.0.1:${server.address().port}/claims/inspect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      })
    ).status;

  const token = "K7mQx9TbWc4RvN2h";
  assert.equal(await inspect(token), 200);
  for (const bad of ["", token + "x", token.slice(1), token.slice(1) + "-", "x".repeat(43)]) {
    assert.equal(await inspect(bad), 400, bad);
  }
  assert.deepEqual(relayed, [{ chemin: "/transfer-claims/inspect", body: { token } }]);
});

test("jamais journalisé : jeton, code, réponse", () => {
  const { redactSensitive } = require("../src/utils/redactSensitive");
  const out = redactSensitive({ token: "x".repeat(43), code: "123456", answer: "bleu" });
  assert.deepEqual(Object.values(out).every((v) => v === "[REDACTED]"), true);
  assert.match(read("src/middlewares/logger.js"), /'answer', 'securityAnswer'/);
  assert.doesNotMatch(read("src/app.js"), /\{ body: req\.body \}/);
});

test("identité du destinataire (2026-12-15) : deux routes relayées, jeton du lien SEUL, plafond par adresse", () => {
  const routes = fs.readFileSync(path.join(__dirname, "..", "routes", "transferClaims.js"), "utf8");
  assert.match(routes, /router\.post\("\/identity\/start", perIp\("claim-identity-start-ip", 20\), relay\("identity\/start", \[\]\)\);/);
  assert.match(routes, /router\.post\("\/identity\/complete", perIp\("claim-identity-complete-ip", 120\), relay\("identity\/complete", \[\]\)\);/);
});
