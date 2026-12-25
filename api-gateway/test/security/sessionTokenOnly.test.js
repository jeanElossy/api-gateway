"use strict";

/**
 * Le jeton provisoire remis entre le mot de passe et le code 2FA n'est pas une
 * session (test d'intrusion, 2026-12-24). La passerelle l'acceptait : le mot de
 * passe seul suffisait. Pendant : `paynoval-backend/tests/sessionTokenOnly.test.js`.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

const SECRET = "secret-de-test-assez-long-pour-hs256-0123456789";
process.env.JWT_SECRET = SECRET;
delete process.env.JWT_KEYS;
process.env.SERVICE_PAYNOVAL_URL = process.env.SERVICE_PAYNOVAL_URL || "http://localhost:5001";

const { verifyAccessTokenOrThrow, verifiedUserId } = require("../../src/utils/accessToken");

const USER = "64ab64ab64ab64ab64ab64ab";
const sign = (claims) => jwt.sign(claims, SECRET, { algorithm: "HS256", expiresIn: "5m" });
const requestWith = (token) => ({ headers: { authorization: `Bearer ${token}` } });

test("⚠️ défi 2FA, ré-authentification, autre usage : refusés, et comptés anonymes", () => {
  for (const claims of [
    { sub: USER, typ: "2fa_challenge" },
    { sub: USER, purpose: "service-control-step-up" },
    { id: USER, typ: "refresh" },
  ]) {
    const token = sign(claims);
    // `JsonWebTokenError` : c'est le nom que `middlewares/auth.js` traduit en 401.
    assert.throws(() => verifyAccessTokenOrThrow(token), { name: "JsonWebTokenError" }, JSON.stringify(claims));
    assert.equal(verifiedUserId(requestWith(token)), null);
  }
});

test("témoin : une vraie session passe", () => {
  const token = sign({ id: USER, role: "user" });
  assert.equal(verifyAccessTokenOrThrow(token).id, USER);
  assert.equal(verifiedUserId(requestWith(token)), USER);
});
