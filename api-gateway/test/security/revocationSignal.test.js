"use strict";

/**
 * Le signal de déconnexion, du backend à la passerelle (2026-12-24).
 *
 * La passerelle lisait une marque que personne n'écrivait : un jeton déconnecté
 * la traversait toujours. Le backend l'écrit maintenant
 * (`paynoval-backend/services/auth/tokenRevocation.js`) ; ce test tient la
 * moitié « lecture » du contrat, `paynoval-backend/tests/tokenRevocation.test.js`
 * l'autre moitié. Modifier les DEUX ensemble.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");

const store = require("../../src/services/rateLimitStore");
const { estRevoque, PREFIXE } = require("../../src/services/tokenRevocation");
const { issueClaims } = require("../../src/utils/tokenIssue");

const USER = "64ab64ab64ab64ab64ab64ab";
const DEVICE = "64ab64ab64ab64ab64ab64ac";
const CUT = Date.parse("2026-12-24T10:00:10.700Z");

const original = store.getClient;
test.afterEach(() => { store.getClient = original; });

const withMarks = (marks) => {
  store.getClient = () => ({ mget: async (keys) => keys.map((key) => marks[key] ?? null) });
};
const check = (payload, role = "user") => estRevoque({ userId: USER, payload, role });

test("⚠️ compte déconnecté : même seconde, l'ancien jeton tombe et le nouveau passe", async () => {
  withMarks({ [`authrev:v2:${USER}`]: String(CUT) });
  assert.equal((await check(issueClaims(CUT - 200))).reason, "TOKEN_REVOKED");
  assert.equal((await check(issueClaims(CUT + 100))).revoked, false);
});

test("⚠️ appareil déconnecté : lui seul ; l'autre téléphone du compte reste ouvert", async () => {
  withMarks({ [`authrev:v2:${USER}:${DEVICE}`]: String(CUT) });
  const before = issueClaims(CUT - 200);
  assert.equal((await check({ ...before, did: DEVICE })).revoked, true);
  assert.equal((await check({ ...before, did: "autre" })).revoked, false);
  assert.equal((await check(before)).revoked, false);
});

test("⚠️ console verrouillée ou session fermée : ses jetons tombent, celui de la reprise passe", async () => {
  const SESSION = "64ab64ab64ab64ab64ab64ad";
  withMarks({ [`authrev:v2:${USER}:${SESSION}`]: String(CUT) });
  const before = issueClaims(CUT - 200);
  assert.equal((await check({ ...before, sid: SESSION }, "admin")).reason, "TOKEN_REVOKED");
  assert.equal((await check({ ...issueClaims(CUT + 100), sid: SESSION }, "admin")).revoked, false);
  assert.equal((await check({ ...before, sid: "autre" }, "admin")).revoked, false);
});

test("sans marque, rien n'est refusé, personnel compris", async () => {
  withMarks({});
  assert.equal((await check({ ...issueClaims(CUT), did: DEVICE })).revoked, false);
  assert.equal((await check(issueClaims(CUT), "admin")).revoked, false);
});

test("⚠️ marque illisible ou jeton non daté : refusé", async () => {
  for (const mark of ["abc", "", "0"]) {
    withMarks({ [`authrev:v2:${USER}`]: mark });
    assert.equal((await check(issueClaims(CUT))).reason, "REVOCATION_MARK_UNREADABLE", JSON.stringify(mark));
  }
  withMarks({ [`authrev:v2:${USER}`]: String(CUT) });
  assert.equal((await check({})).reason, "TOKEN_WITHOUT_IAT");
});

test("Redis en panne : le personnel est refusé, un client passe (le backend et Tx-Core tranchent)", async () => {
  store.getClient = () => ({ mget: async () => { throw new Error("redis"); } });
  assert.equal((await check(issueClaims(CUT), "admin")).revoked, true);
  assert.equal((await check(issueClaims(CUT))).revoked, false);
});

test("contrat avec le backend : préfixe et règle des dates à l'octet près", () => {
  assert.equal(PREFIXE, "authrev:v2:");
  const source = fs.readFileSync(require.resolve("../../src/utils/tokenIssue"));
  assert.equal(crypto.createHash("sha256").update(source).digest("hex"), "1ebfe0a6ac8b46c8538d728514d3071963520fdf5da2b1a75f052183314d5db0");
});
