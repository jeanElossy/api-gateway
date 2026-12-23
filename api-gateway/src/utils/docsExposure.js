"use strict";

/**
 * Décide si la documentation d'API (`/docs` et `/openapi.json`) doit être
 * servie par le gateway.
 *
 * Contexte sécurité (audit 2026-12-23) : `/docs` (Swagger UI) et
 * `/openapi.json` étaient montés SANS condition, donc accessibles sans
 * authentification en production. Même si la spéc servie ne décrit que des
 * routes publiques (aucun chemin interne ni admin), exposer au bord la
 * cartographie de l'API en production est une mauvaise configuration
 * (OWASP API8/API9). Les programmes de sécurité des fintechs modernes
 * (Revolut, N26, Wise) ne publient pas la doc de leur passerelle sur le
 * domaine de production : elle reste en interne, ou derrière un accès dédié.
 *
 * Règle appliquée :
 *   - hors production (développement, staging, test) : TOUJOURS servie — les
 *     développeurs et l'intégration en ont besoin ;
 *   - en production : servie UNIQUEMENT si `DOCS_PUBLIC` vaut explicitement
 *     « true ». Défaut = fermé. Aucune variable obligatoire n'est introduite :
 *     ne rien poser laisse la doc fermée en production, ce qui est le choix sûr.
 *
 * Fonction PURE et sans effet de bord, pour rester testable sans démarrer de
 * serveur (propriété des suites de ce dépôt).
 *
 * @param {string} nodeEnv  Valeur de `NODE_ENV`.
 * @param {string} docsPublic  Valeur brute de la variable `DOCS_PUBLIC`.
 * @returns {boolean} true si la doc doit être montée.
 */
function shouldExposeDocs(nodeEnv, docsPublic) {
  const isProduction = String(nodeEnv || "").trim() === "production";
  if (!isProduction) return true;
  // En production : opt-in explicite et strict. Seule la chaîne « true »
  // (casse et espaces ignorés) ouvre la doc ; toute autre valeur la ferme.
  return String(docsPublic || "").trim().toLowerCase() === "true";
}

module.exports = { shouldExposeDocs };
