"use strict";

// L'adresse signée pour le backend est celle du visiteur, à travers le VRAI relais.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const express = require("express");
const { createProxyMiddleware } = require("http-proxy-middleware");

const { trustProxy } = require("../../src/utils/trustProxy");
const { getClientIp, pinClientIp } = require("../../src/utils/clientIp");

const listen = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler).listen(0, "127.0.0.1", () => resolve(server));
  });

const get = (port, forwardedFor) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, headers: { "x-forwarded-for": forwardedFor }, agent: false }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve(body));
      })
      .on("error", reject);
  });

test("⚠️ le relais ajoute sa connexion à l'en-tête, l'adresse du visiteur ne change pas", async (t) => {
  const backend = await listen((req, res) => res.end(req.headers["x-signed-ip"]));
  const app = express();
  app.set("trust proxy", trustProxy);
  app.use(pinClientIp);
  app.use(
    createProxyMiddleware({
      target: `http://127.0.0.1:${backend.address().port}`,
      xfwd: true,
      logLevel: "silent",
      onProxyReq: (proxyReq, req) => proxyReq.setHeader("x-signed-ip", getClientIp(req)),
    })
  );
  const gateway = await listen(app);
  t.after(() => [backend, gateway].forEach((server) => server.close()));

  const { port } = gateway.address();
  assert.equal(await get(port, "41.82.10.20"), "41.82.10.20");
  assert.equal(await get(port, "41.82.10.20, 104.22.72.4"), "41.82.10.20");
  assert.equal(await get(port, "9.9.9.9, 41.82.10.20, 104.22.72.4"), "41.82.10.20");
});

test("la passerelle fige l'adresse avant tout, et ne relit jamais `req.ip`", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "..", "src", "app.js"), "utf8");
  assert.match(source, /app\.set\("trust proxy", trustProxy\);\napp\.use\(pinClientIp\);/);
  assert.ok(source.indexOf("app.use(pinClientIp)") < source.indexOf("app.use(", source.indexOf("app.use(pinClientIp)") + 1));
  assert.equal(source.replace(/^\s*(\*|\/\/).*$/gm, "").includes("req.ip"), false);
});
