"use strict";

/**
 * ============================================================================
 * NOM DU TITULAIRE AVANT L'ENVOI — CE QUE LE BORD RELAIE (2026-12-12)
 * ============================================================================
 *
 * `POST /api/v1/payout-recipients/verify` : Tx-Core DÉCIDE de tout (périmètre,
 * opérateur, mode du compte, masquage, plafond par compte). Le bord, lui :
 *
 *   - authentifie (JWT, `protect`) et relaie ce JWT à Tx-Core, qui le
 *     revérifie (identité PROUVÉE exigée de son côté) ;
 *   - borne le volume par compte (plafond de bord, au-dessus de la règle
 *     de Tx-Core : 20 / heure) ;
 *   - ne relaie qu'une liste FERMÉE de champs, en entrée comme en sortie :
 *     un nom complet que Tx-Core rendrait par erreur ne passerait pas ;
 *   - relaie les refus de Tx-Core AVEC leur `code` ;
 *   - ne journalise ni le numéro ni le nom (règle B.4).
 *
 * Module PUR (aucune configuration, aucun réseau) : testé par
 * `test/payoutRecipients.test.js`.
 */

const { rateLimitIpKey } = require("../utils/clientIp");

/** Champs relayés vers Tx-Core, et eux seuls. */
const VERIFY_FIELDS = Object.freeze(["rail", "provider", "phone"]);

/** Même borne que Tx-Core : au-delà, ce n'est ni un numéro ni un opérateur. */
const MAX_FIELD_LENGTH = 64;

/** Un nom masqué tient en quelques dizaines de caractères (prénom ≤ 40). */
const MAX_MASKED_NAME_LENGTH = 64;

const VERIFY_REASONS = Object.freeze(["UNSUPPORTED", "NOT_FOUND", "UNAVAILABLE"]);

/**
 * Ticket de vérification signé par Tx-Core (2026-12-13) : relayé tel quel,
 * mais seulement s'il a EXACTEMENT la forme émise (aucune donnée personnelle,
 * `v1.<ISSUE>.<expiration ms>.<signature>`). La passerelle ne sait pas le
 * vérifier et n'en a pas besoin : Tx-Core le relit à l'initiation.
 */
const VERIFICATION_TICKET_PATTERN = /^v1\.(FOUND|NOT_FOUND|UNSUPPORTED|UNAVAILABLE)\.\d{13}\.[A-Za-z0-9_-]{43}$/;

function withTicket(out, body) {
  const ticket = body.verificationTicket;
  return typeof ticket === "string" && VERIFICATION_TICKET_PATTERN.test(ticket)
    ? { ...out, verificationTicket: ticket }
    : out;
}

/**
 * Plafond de BORD : un garde-fou de volume, au-dessus de la règle de Tx-Core
 * (20 / heure / compte), qui reste l'autorité — c'est d'elle que vient, en
 * temps normal, le refus `RECIPIENT_VERIFY_RATE_LIMITED`.
 */
const EDGE_VERIFY_LIMIT = Object.freeze({
  windowMs: 60 * 60 * 1000,
  defaultMax: 30,
});

const RATE_LIMITED_CODE = "RECIPIENT_VERIFY_RATE_LIMITED";
const UNAVAILABLE_MESSAGE = "Vérification du nom momentanément indisponible.";

/** Le corps relayé : `{ rail, provider, phone }`, textes bornés — sinon `null`. */
function pickVerifyBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;

  const out = {};
  for (const field of VERIFY_FIELDS) {
    const value = body[field];
    if (typeof value !== "string" || !value.trim() || value.length > MAX_FIELD_LENGTH) return null;
    out[field] = value.trim();
  }
  return out;
}

/**
 * La réponse de succès relayée : liste FERMÉE. Une forme inattendue n'est
 * jamais relayée comme un succès (`null` ⇒ 502) : un « vérifié » sans nom
 * masqué, une raison inconnue ou un champ en trop ne passent pas.
 */
function pickVerifyResponse(body) {
  if (!body || typeof body !== "object" || body.success !== true) return null;

  if (body.verified === true) {
    const name = body.holderNameMasked;
    if (typeof name !== "string" || !name.trim() || name.length > MAX_MASKED_NAME_LENGTH) return null;
    return withTicket({ success: true, verified: true, holderNameMasked: name }, body);
  }

  if (body.verified === false && VERIFY_REASONS.includes(body.reason)) {
    return withTicket({ success: true, verified: false, reason: body.reason }, body);
  }

  return null;
}

/**
 * Une erreur de Tx-Core (ou du transport) → `{ status, body, retryAfter }`.
 * Le refus métier (4xx) est relayé AVEC son code ; une panne est dite comme
 * telle, jamais transformée en « non vérifié ».
 */
function buildRelayError(err) {
  const status = Number(err?.status) || 502;
  const data = err?.response?.data;
  const headers = err?.response?.headers || {};
  const retryAfter = headers["retry-after"] ? String(headers["retry-after"]) : null;

  const hasCode = data && typeof data === "object" && typeof data.code === "string" && data.code;

  if (status >= 500 && !hasCode) {
    return {
      status,
      retryAfter,
      body: { success: false, code: "TX_CORE_UNAVAILABLE", message: UNAVAILABLE_MESSAGE },
    };
  }

  const body = {
    success: false,
    code: hasCode ? data.code : null,
    message: (data && typeof data === "object" && (data.message || data.error)) || (status >= 500 ? UNAVAILABLE_MESSAGE : ""),
  };
  if (data && Number.isInteger(data.retryAfterSec) && data.retryAfterSec > 0) body.retryAfterSec = data.retryAfterSec;

  return { status, retryAfter, body };
}

/** Clé du plafond de bord : le COMPTE vérifié par `protect`, l'adresse à défaut. */
function verifyLimiterKey(req) {
  const uid = req.user?._id || req.user?.id;
  return uid ? `rcpt-verify:${String(uid)}` : `rcpt-verify-ip:${rateLimitIpKey(req)}`;
}

/** Réponse du plafond de bord : même code que Tx-Core, `Retry-After` compris. */
function verifyLimitHandler(req, res, _next, options = {}) {
  const windowMs = options.windowMs || EDGE_VERIFY_LIMIT.windowMs;
  const reset = req.rateLimit?.resetTime ? new Date(req.rateLimit.resetTime).getTime() : NaN;
  const retryAfterSec = Math.max(
    1,
    Number.isFinite(reset) ? Math.ceil((reset - Date.now()) / 1000) : Math.ceil(windowMs / 1000)
  );

  res.setHeader("Retry-After", String(retryAfterSec));
  return res.status(429).json({
    success: false,
    code: RATE_LIMITED_CODE,
    message: "Trop de vérifications de numéro. Réessayez plus tard.",
    retryAfterSec,
  });
}

module.exports = {
  VERIFY_FIELDS,
  VERIFY_REASONS,
  MAX_FIELD_LENGTH,
  MAX_MASKED_NAME_LENGTH,
  EDGE_VERIFY_LIMIT,
  RATE_LIMITED_CODE,
  UNAVAILABLE_MESSAGE,
  pickVerifyBody,
  pickVerifyResponse,
  buildRelayError,
  verifyLimiterKey,
  verifyLimitHandler,
};
