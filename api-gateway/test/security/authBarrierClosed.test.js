"use strict";

/**
 * Barrière d'authentification fermée par défaut (2026-12-30). VRAIE application, faux backend :
 * une requête sans jeton n'atteint le backend que si sa route est déclarée publique.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const ID = "64ab64ab64ab64ab64ab64ab";
const SECRET = "s".repeat(48);

/** L'application vit dans un processus à part : ses minuteries ne survivent pas au test. */
const CHILD = `
  const app = require(${JSON.stringify(path.join(ROOT, "src/app.js"))});
  const server = (app.app || app).listen(0, "127.0.0.1", () => process.send(server.address().port));
`;

async function gateway(t, env = {}) {
  const seen = [];
  const backend = http.createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.setHeader("content-type", "application/json"); res.end("{}"); });
  await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${backend.address().port}`;
  const { AUTH_BARRIER_STRICT, REDIS_URL, ...clean } = process.env;
  const child = spawn(process.execPath, ["-e", CHILD], {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: { ...clean, NODE_ENV: "test", JWT_SECRET: SECRET, PRINCIPAL_URL: url, SERVICE_PAYNOVAL_URL: url, ...env },
  });
  t.after(() => { child.kill(); backend.close(); backend.closeAllConnections(); });
  const port = await new Promise((resolve, reject) => { child.once("message", resolve); child.once("exit", (code) => reject(new Error(`arrêt ${code}`))); });

  /** Chemin envoyé tel quel (\`fetch\` résoudrait les « .. »). */
  const call = (method, target, headers = {}) =>
    new Promise((resolve, reject) => {
      const before = seen.length;
      const req = http.request({ host: "127.0.0.1", port, method, path: target, headers, agent: false }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode, reached: seen.length > before }));
      });
      req.on("error", reject);
      req.end();
    });
  return call;
}

const token = (expiresIn = "5m") => require("jsonwebtoken").sign({ id: ID, role: "user", mode: "live" }, SECRET, { algorithm: "HS256", expiresIn });

test("⚠️ sans jeton, seules les routes déclarées publiques atteignent le backend", async (t) => {
  const call = await gateway(t);

  for (const [method, target] of [
    ["GET", "/api/v1/users/me"], ["GET", `/api/v1/users/${ID}`], ["GET", "/api/v1/balance"], ["GET", "/api/v1/rates"],
    ["GET", `/api/v1/cagnottes/${ID}/comments`], ["GET", "/api/v1/chat/admin/status"], ["GET", "/api/v1/admin/users"],
    ["GET", "/api/v1/announcements/admin"], ["POST", `/api/v1/announcements/${ID}/seen`], ["DELETE", `/api/v1/users/${ID}/avatar`],
    ["GET", "/api/v1/auth/../users/me"], ["GET", "/api/v1/auth/%2e%2e/users/me"], ["GET", "/API/V1/users/me"],
  ]) {
    assert.deepEqual(await call(method, target), { status: 401, reached: false }, `${method} ${target}`);
  }

  for (const [method, target] of [
    ["GET", `/api/v1/users/${ID}/avatar`], ["GET", `/api/v1/announcements/${ID}`], ["POST", `/api/v1/announcements/${ID}/track`],
    ["GET", "/api/v1/announcements"], ["POST", "/api/v1/auth/login"], ["POST", "/api/v1/auth/refresh"], ["GET", "/api/v1/legal/terms/current"],
    ["GET", "/api/v1/app-version/check"], ["GET", "/api/v1/status/public"], ["GET", "/api/v1/jobs"], ["POST", "/api/v1/contact"], ["GET", `/api/v1/demo-invitations/signup/abc`],
  ]) {
    assert.equal((await call(method, target)).reached, true, `${method} ${target}`);
  }
});

test("un jeton valable passe ; un jeton faux ou expiré ne passe plus", async (t) => {
  const call = await gateway(t);
  const auth = (value) => ({ authorization: `Bearer ${value}` });
  assert.equal((await call("GET", "/api/v1/balance", auth(token()))).reached, true);
  assert.deepEqual(await call("GET", "/api/v1/balance", auth("n.importe.quoi")), { status: 401, reached: false });
  assert.deepEqual(await call("GET", "/api/v1/balance", auth(token("-1m"))), { status: 401, reached: false });
  assert.deepEqual(await call("GET", "/api/v1/balance", { "x-internal-token": "x", "x-signature": "x", "x-ts": "1" }), { status: 401, reached: false });
});

test("secours : `AUTH_BARRIER_STRICT=false` rouvre l'observation", async (t) => {
  const call = await gateway(t, { AUTH_BARRIER_STRICT: "false" });
  assert.equal((await call("GET", "/api/v1/balance")).reached, true);
});
