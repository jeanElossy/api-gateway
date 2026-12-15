"use strict";

/**
 * Validation du CODE DU PAYEUR (2026-12-14) — dépôt mobile money dont
 * l'opérateur exige un code. Listes FERMÉES : seuls les champs attendus
 * traversent vers Tx-Core, qui décide de tout (propriétaire, état, opérateur).
 *
 * Le code s'appelle `otp` (masqué des journaux par `redactSensitive`) et n'est
 * JAMAIS cité dans une réponse d'erreur : un refus dit « format invalide », pas
 * la valeur reçue.
 */

const OTP = /^\d{4,8}$/;
const MONGO_ID = /^[a-f0-9]{24}$/i;
const REFERENCE = /^[A-Za-z0-9_-]{1,64}$/;

function refuse(res, message) {
  return res.status(400).json({ success: false, status: 400, code: "VALIDATION_ERROR", message, error: message });
}

function readOtp(body) {
  const otp = String(body?.otp ?? "").trim();
  return OTP.test(otp) ? otp : null;
}

/** Client PayNoval : `{ transactionId, otp? }`, rien d'autre. */
function validatePayerCode({ withOtp }) {
  return (req, res, next) => {
    const transactionId = String(req.body?.transactionId ?? "").trim();
    if (!MONGO_ID.test(transactionId)) return refuse(res, "Identifiant d'opération invalide.");

    if (!withOtp) {
      req.body = { transactionId };
      return next();
    }

    const otp = readOtp(req.body);
    if (!otp) return refuse(res, "Code invalide : 4 à 8 chiffres.");

    req.body = { transactionId, otp };
    return next();
  };
}

/** Payeur invité : référence d'encaissement dans l'adresse, `{ otp? }` dans le corps. */
function validateGuestPayerCode({ withOtp }) {
  return (req, res, next) => {
    const reference = String(req.params?.reference ?? "").trim();
    if (!REFERENCE.test(reference)) return refuse(res, "Référence d'encaissement invalide.");

    if (!withOtp) {
      req.body = {};
      return next();
    }

    const otp = readOtp(req.body);
    if (!otp) return refuse(res, "Code invalide : 4 à 8 chiffres.");

    req.body = { otp };
    return next();
  };
}

module.exports = { validatePayerCode, validateGuestPayerCode, OTP, REFERENCE };
