"use strict";

// Tests de contrôle : exposition de la documentation d'API du gateway.
// Garde l'invariant posé par l'audit du 2026-12-23 — la doc Swagger
// (`/docs`, `/openapi.json`) ne doit PAS être servie en production sans
// opt-in explicite. Un test ici échoue si on réintroduit l'exposition.

const test = require("node:test");
const assert = require("node:assert/strict");

const { shouldExposeDocs } = require("../../src/utils/docsExposure");

test("hors production : la doc est toujours servie", () => {
  assert.equal(shouldExposeDocs("development", undefined), true);
  assert.equal(shouldExposeDocs("test", undefined), true);
  assert.equal(shouldExposeDocs("staging", undefined), true);
  assert.equal(shouldExposeDocs("", undefined), true);
  // Même avec DOCS_PUBLIC absent ou faux, le hors-prod reste ouvert.
  assert.equal(shouldExposeDocs("development", "false"), true);
});

test("production sans DOCS_PUBLIC : la doc est FERMÉE (défaut sûr)", () => {
  assert.equal(shouldExposeDocs("production", undefined), false);
  assert.equal(shouldExposeDocs("production", ""), false);
  assert.equal(shouldExposeDocs("production", "false"), false);
  assert.equal(shouldExposeDocs("production", "0"), false);
  assert.equal(shouldExposeDocs("production", "yes"), false);
  assert.equal(shouldExposeDocs("production", "1"), false);
});

test("production avec DOCS_PUBLIC=true : opt-in explicite accepté", () => {
  assert.equal(shouldExposeDocs("production", "true"), true);
  assert.equal(shouldExposeDocs("production", "TRUE"), true);
  assert.equal(shouldExposeDocs("production", "  true  "), true);
  assert.equal(shouldExposeDocs("production", "True"), true);
});

test("l'opt-in n'est accepté QUE sur la valeur exacte « true »", () => {
  // Une valeur approximante ne doit jamais ouvrir la doc en production.
  for (const v of ["truthy", "true ou false", "enable", "on", "oui"]) {
    assert.equal(shouldExposeDocs("production", v), false, `valeur refusée: ${v}`);
  }
});
