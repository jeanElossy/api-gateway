"use strict";

/**
 * Zone XOF (2026-12-15) : la passerelle accepte, à l'initiation, EXACTEMENT les
 * opérateurs du catalogue de Tx-Core. Une liste plus courte refuserait un
 * transfert légitime avant Tx-Core ; plus longue, elle laisserait passer un
 * opérateur que Tx-Core refuserait de toute façon.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { MOBILEMONEY_OPERATORS } = require("../src/middlewares/validateTransaction");

test("liste de la passerelle = catalogue de Tx-Core", (t) => {
  const txCore = path.join(__dirname, "../../../api-paynoval/src/providers/monerails/monerailsRules.js");
  if (!fs.existsSync(txCore)) {
    t.skip("dépôt Tx-Core absent (copie isolée) : épinglage inter-dépôts ignoré");
    return;
  }
  const { MOBILE_MONEY_OPERATOR_CATALOG } = require(txCore);
  assert.deepEqual([...MOBILEMONEY_OPERATORS].sort(), Object.keys(MOBILE_MONEY_OPERATOR_CATALOG).sort());
});

test("les opérateurs de la zone XOF passent la validation d'initiation", () => {
  for (const op of ["free", "tmoney", "celtiis", "airtel", "djamo"]) {
    assert.ok(MOBILEMONEY_OPERATORS.includes(op), op);
  }
});
