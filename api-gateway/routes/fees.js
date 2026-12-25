// File: api-gateway/routes/fees.js
"use strict";

/**
 * ⚠️ CETTE PASSERELLE NE CALCULE PLUS RIEN — ELLE RELAIE.
 *
 * Le domaine de la tarification a été déplacé dans Tx-Core le 2026-09-10. Il
 * vivait ici avec huit modèles Mongoose et sa propre base, et Tx-Core — le
 * moteur d'argent — venait y chercher ses devis EN HTTP : la dépendance
 * remontait donc du cœur vers le bord. Une panne de la passerelle arrêtait les
 * virements de l'intérieur du moteur, et la base des barèmes vivait sur la
 * surface la plus exposée d'Internet.
 *
 * Stripe, PayPal et Adyen tiennent la même règle : les dépendances DESCENDENT,
 * et le bord ne possède aucun domaine. Ce qui RESTE ici est exactement ce qui
 * appartient à un bord : authentifier, autoriser, limiter, relayer.
 *
 * ⚠️ LE CONTRÔLE DE RÔLE RESTE ICI, ET C'EST ESSENTIEL. Tx-Core ne revérifie
 * pas de session : il fait confiance au canal interne. Si cette garde
 * disparaissait, les routes de Tx-Core deviendraient accessibles à tout porteur
 * du jeton interne. Verrouillé par `test/security/gatewayIsStateless.test.js`.
 */

const express = require("express");
const router = express.Router();

const { authMiddleware } = require("../src/middlewares/auth");
const requireAdmin = require("../src/middlewares/requireAdmin");
const { relayerVers } = require("../src/services/txCoreRelay");

const relais = relayerVers("/api/v1/fees");

/** Simulation : accessible avant la protection admin, comme auparavant. */
router.get("/simulate", relais);

/**
 * La session se vérifie ICI, comme sur les autres routes de l'équipe : sans
 * `AUTH_BARRIER_STRICT`, personne ne la lisait et tout administrateur était
 * refusé (test d'intrusion, 2026-12-25). Le passage par jeton interne est
 * retiré : aucun appelant, et Tx-Core exige désormais une personne.
 */
router.use(authMiddleware, requireAdmin);

router.get("/", relais);
router.get("/:id", relais);
router.post("/", relais);
router.put("/:id", relais);
router.patch("/:id", relais);
router.delete("/:id", relais);

module.exports = router;
