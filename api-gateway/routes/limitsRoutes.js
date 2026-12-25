"use strict";

/**
 * Plafonds du client — relais pur vers Tx-Core (2026-10-17).
 *
 * `GET /api/v1/limits?currency=XOF` : plafonds par opération, ce qui a été
 * utilisé sur 24 h et 30 jours, ce qui reste et quand ça se libère. Tx-Core
 * calcule (`services/limits/`) ; la passerelle authentifie et relaie, elle ne
 * détient aucun chiffre.
 */

const express = require("express");
const router = express.Router();

const authMod = require("../src/middlewares/auth");
const protect = authMod.protect || authMod.authMiddleware || authMod;

const { relayerVers } = require("../src/services/txCoreRelay");

router.get("/", protect, relayerVers("/api/v1/limits"));

// Montant minimum et maximum de l'opérateur mobile money choisi (2026-12-25).
router.get("/operator", protect, relayerVers("/api/v1/limits/operator"));

module.exports = router;
