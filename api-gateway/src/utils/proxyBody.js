"use strict";

/**
 * Corps d'une requête relayée au backend principal (2026-12-15).
 *
 * Un corps BRUT (`Buffer`, posé par `express.raw` sur les rappels signés) part
 * octet pour octet : la signature du prestataire porte sur ces octets exacts.
 * `fixRequestBody` le sérialiserait en `{"type":"Buffer","data":[…]}` et la
 * signature ne correspondrait plus. Tout autre corps garde le chemin habituel
 * (`fixRequestBody`, JSON ou formulaire).
 *
 * Pratique de Stripe et d'Adyen : la route de rappel lit le corps brut, et
 * rien entre le prestataire et le vérificateur ne le réécrit.
 */
function writeProxyBody(proxyReq, req, { fixRequestBody }) {
  if (Buffer.isBuffer(req.body)) {
    if (!req.body.length) return;
    proxyReq.setHeader("Content-Length", req.body.length);
    proxyReq.write(req.body);
    return;
  }
  fixRequestBody(proxyReq, req);
}

module.exports = { writeProxyBody };
