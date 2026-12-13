"use strict";

/**
 * ============================================================================
 * `/api/v1/payout-recipients` — NOM DU TITULAIRE AVANT L'ENVOI (2026-12-12)
 * ============================================================================
 *
 * Relais vers Tx-Core, qui décide de tout. Le bord authentifie (JWT), borne le
 * volume par compte, filtre l'entrée et la sortie par liste fermée et relaie
 * les codes d'erreur. Voir `src/services/payoutRecipientRelay.js`.
 *
 * Route PROTÉGÉE : elle ne figure ni dans `OPEN_PREFIX` ni dans `OPEN_EXACT`.
 */

const express = require("express");

const rateLimit = require("../src/middlewares/rateLimiter");
const { protect } = require("../src/middlewares/auth");
const { appelerTxCore } = require("../src/services/transactions/txCore");
const logger = require("../src/logger");
const relay = require("../src/services/payoutRecipientRelay");

const router = express.Router();

const verifyLimiter = rateLimit({
  name: "gw-payout-recipient-verify",
  windowMs: relay.EDGE_VERIFY_LIMIT.windowMs,
  max: Number(process.env.PAYOUT_RECIPIENT_VERIFY_RATE_LIMIT) || relay.EDGE_VERIFY_LIMIT.defaultMax,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === "OPTIONS",
  keyGenerator: relay.verifyLimiterKey,
  handler: relay.verifyLimitHandler,
});

async function verify(req, res) {
  res.set("Cache-Control", "no-store");

  const body = relay.pickVerifyBody(req.body);
  if (!body) {
    return res.status(400).json({
      success: false,
      code: "INVALID_REQUEST",
      message: "Rail, opérateur et numéro du destinataire requis.",
    });
  }

  try {
    const { status, body: out } = await appelerTxCore({
      req,
      method: "post",
      chemin: "/payout-recipients/verify",
      body,
    });

    const picked = status === 200 ? relay.pickVerifyResponse(out) : null;
    if (!picked) {
      // Le statut seul : ni le corps (il porterait un nom), ni le numéro.
      logger.error("[payout-recipients] réponse Tx-Core inattendue", { status });
      return res.status(502).json({
        success: false,
        code: "TX_CORE_BAD_RESPONSE",
        message: relay.UNAVAILABLE_MESSAGE,
      });
    }

    return res.status(200).json(picked);
  } catch (err) {
    const { status, body: errBody, retryAfter } = relay.buildRelayError(err);
    if (retryAfter) res.set("Retry-After", retryAfter);
    return res.status(status).json(errBody);
  }
}

router.post("/verify", protect, verifyLimiter, verify);

module.exports = router;
