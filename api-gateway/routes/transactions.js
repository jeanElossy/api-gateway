// File: routes/transactions.js
"use strict";

/**
 * --------------------------------------------------------------------------
 * Gateway Transactions Routes
 * --------------------------------------------------------------------------
 * Rôle :
 * - exposer les endpoints transactionnels au mobile/web/admin
 * - protéger les routes user avec JWT
 * - bloquer les transactions si email/téléphone/KYC/KYB non validés
 * - autoriser certaines routes techniques internes via x-internal-token
 *
 * IMPORTANT :
 * - /internal/log = route technique interne seulement
 * - toutes les autres routes = JWT requis
 * - /initiate et /confirm = profil transactionnel complet obligatoire
 * - /cancel reste autorisé avec JWT pour permettre de libérer/annuler une tx
 * - les actions admin = JWT + rôle admin/superadmin
 * --------------------------------------------------------------------------
 */

const express = require("express");
const crypto = require("crypto");

const validateTransaction = require("../src/middlewares/validateTransaction");
const requireTransactionEligibility = require("../src/middlewares/requireTransactionEligibility");
const { refuseRawCardDataOnTransactions } = require("../src/middlewares/refuseRawCardData");

const controller = require("../controllers/transactionsController");
const { requireRole } = require("../src/middlewares/authz");
const { protect } = require("../src/middlewares/auth");
const { validatePayerCode } = require("../src/middlewares/validatePayerCode");

let config = null;

try {
  config = require("../src/config");
} catch {
  config = require("../config");
}

const router = express.Router();

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Récupère la première valeur d'un header si tableau, sinon string.
 */
function firstHeaderValue(v) {
  if (Array.isArray(v)) return String(v[0] || "");
  return String(v || "");
}

/**
 * Compare 2 strings en timing-safe.
 * Retourne false si tailles différentes ou si l'une des deux est vide.
 */
function safeEqualString(aRaw, bRaw) {
  const a = Buffer.from(String(aRaw || "").trim(), "utf8");
  const b = Buffer.from(String(bRaw || "").trim(), "utf8");

  if (!a.length || !b.length) return false;
  if (a.length !== b.length) return false;

  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* Internal technical auth                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Vérification du token interne pour les appels techniques serveur-à-serveur.
 *
 * Sécurité :
 * - compare constant-time
 * - supporte header string/array
 * - n'accepte pas l'absence de secret côté serveur
 *
 * Usage :
 * - réservé aux appels internes du gateway ou services de confiance
 * - NE REMPLACE PAS un JWT user
 */
function verifyInternalToken(req, res, next) {
  const headerToken = firstHeaderValue(req.headers["x-internal-token"]);

  const expectedToken =
    process.env.GATEWAY_INTERNAL_TOKEN ||
    process.env.INTERNAL_TOKEN ||
    config?.internalToken ||
    "";

  if (!String(expectedToken).trim()) {
    return res.status(401).json({
      success: false,
      code: "INTERNAL_TOKEN_MISSING",
      error: "Non autorisé (internal token absent côté serveur).",
      message: "Non autorisé (internal token absent côté serveur).",
    });
  }

  const ok = safeEqualString(headerToken, expectedToken);

  if (!ok) {
    return res.status(401).json({
      success: false,
      code: "INVALID_INTERNAL_TOKEN",
      error: "Non autorisé (internal token invalide).",
      message: "Non autorisé (internal token invalide).",
    });
  }

  return next();
}

/* -------------------------------------------------------------------------- */
/* Internal technical routes                                                  */
/* -------------------------------------------------------------------------- */

/**
 * ⚠️ `POST /internal/log` A ÉTÉ RETIRÉE LE 2026-09-10.
 *
 * Elle écrivait une transaction dans la base DU BORD, via
 * `src/models/Transaction` — un fichier supprimé avec la base du bord. Elle
 * rendait donc déjà 500 (« Model Transaction introuvable »), et AUCUN appelant
 * n'existe dans le workspace.
 *
 * Sur le fond : le bord ne possède aucun domaine et n'a pas de grand livre. Une
 * transaction s'écrit dans Tx-Core, qui en est le moteur (invariant 12).
 */

/* -------------------------------------------------------------------------- */
/* Protected user/admin routes                                                */
/* -------------------------------------------------------------------------- */

/**
 * Tout ce qui suit nécessite un JWT user valide.
 */
router.use(protect);

/**
 * LIST toutes les transactions.
 * On ne bloque pas la lecture d’historique si le profil n’est pas complet.
 */
router.get("/", controller.listTransactions);

/**
 * GET une transaction canonique.
 * On ne bloque pas la lecture détail si le profil n’est pas complet.
 */
/** Aggregates for the charts — declared before `/:id`. */
router.get("/insights", controller.getInsights);

router.get("/:id", controller.getTransaction);

/**
 * INITIATE
 * - validation d'entrée
 * - profil complet obligatoire :
 *   email vérifié, téléphone vérifié, KYC/KYB validé
 * - AML middleware
 * - routing flow-aware côté gateway
 */
/**
 * ⚠️ `amlMiddleware` A ÉTÉ RETIRÉ DE CETTE CHAÎNE LE 2026-09-10.
 *
 * Il n'a pas été supprimé : il a été FUSIONNÉ. Il existait deux AML — 1 530
 * lignes ici, 1 533 dans Tx-Core, issues de la même souche et divergées de
 * 1 234 lignes. Chaque `POST /initiate` les traversait tous les deux et lisait
 * DEUX FOIS le même document utilisateur, une fois par service.
 *
 * Deux implémentations d'une même règle de conformité ne restent pas d'accord.
 * Elles ne l'étaient déjà plus : le criblage sanctions n'existait que du côté
 * bord, les contrôles d'éligibilité que du côté moteur.
 *
 * L'AML unique vit désormais dans `api-paynoval/src/middleware/aml.js`, monté
 * sur la route `initiate` de Tx-Core, avec le criblage descendu avec lui. Il
 * est adjacent au grand livre : aucun chemin ne déplace d'argent sans l'avoir
 * traversé (invariant A12) — ce qu'une garde au bord ne pouvait pas promettre,
 * puisqu'elle ne protégeait que ce qui passait par le bord.
 *
 * Verrouillé par `test/security/amlLivesInTxCore.test.js`, qui échoue si un AML
 * réapparaît ici.
 */
router.post(
  "/initiate",
  // No PAN / CVV ever crosses the edge on a transaction (saved-card `cardId` only).
  refuseRawCardDataOnTransactions,
  validateTransaction("initiate"),
  requireTransactionEligibility,
  controller.initiateTransaction
);

/**
 * CONFIRM
 * - validation d'entrée
 * - profil complet obligatoire avant capture/crédit
 * - routing flow-aware basé sur transaction canonique si transactionId fourni
 */
router.post(
  "/confirm",
  validateTransaction("confirm"),
  requireTransactionEligibility,
  controller.confirmTransaction
);

/**
 * CANCEL
 * - validation d'entrée
 * - volontairement sans requireTransactionEligibility
 * - un user doit pouvoir annuler une transaction en attente même si son profil
 *   n’est pas encore complet, afin de libérer/récupérer ses fonds.
 */
router.post(
  "/cancel",
  validateTransaction("cancel"),
  controller.cancelTransaction
);

/**
 * CODE DU PAYEUR (2026-12-14) — dépôt mobile money dont l'opérateur exige un
 * code. Listes fermées en entrée (`validatePayerCode`) et en sortie ; Tx-Core
 * contrôle le propriétaire, l'état et le plafond de tentatives. Sans
 * `requireTransactionEligibility` : aucun argent ne bouge ici, le dépôt a déjà
 * passé l'éligibilité à son initiation.
 */
router.post("/payer-code", validatePayerCode({ withOtp: true }), controller.submitPayerCode);
router.post("/payer-code-resend", validatePayerCode({ withOtp: false }), controller.resendPayerCode);

/**
 * RENVOI DU LIEN DE RÉCLAMATION (2026-12-16) : `{ transactionId }` seul ;
 * Tx-Core vérifie le propriétaire, l'état du lien et le nombre de renvois.
 */
router.post("/claim-link-resend", validatePayerCode({ withOtp: false }), controller.resendClaimLink);

/* -------------------------------------------------------------------------- */
/* Admin routes                                                               */
/* -------------------------------------------------------------------------- */

/**
 * REFUND
 * Réservé admin/superadmin.
 */
router.post(
  "/refund",
  requireRole(["admin", "superadmin"]),
  validateTransaction("refund"),
  controller.refundTransaction
);

/**
 * REASSIGN
 * Réservé admin/superadmin.
 */
router.post(
  "/reassign",
  requireRole(["admin", "superadmin"]),
  validateTransaction("reassign"),
  controller.reassignTransaction
);

/**
 * VALIDATE
 * Réservé admin/superadmin.
 */
router.post(
  "/validate",
  requireRole(["admin", "superadmin"]),
  validateTransaction("validate"),
  controller.validateTransaction
);

/**
 * ARCHIVE
 * Réservé admin/superadmin.
 */
router.post(
  "/archive",
  requireRole(["admin", "superadmin"]),
  validateTransaction("archive"),
  controller.archiveTransaction
);

/**
 * RELAUNCH
 * Réservé admin/superadmin.
 */
router.post(
  "/relaunch",
  requireRole(["admin", "superadmin"]),
  validateTransaction("relaunch"),
  controller.relaunchTransaction
);

module.exports = router;