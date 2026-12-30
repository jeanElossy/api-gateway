# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> Règles de collaboration transverses → [`../../CLAUDE.md`](../../CLAUDE.md). Vue d'ensemble de l'écosystème PayNoval et conventions de code partagées → [`../../.claude/context/`](../../.claude/context/).

## Projet

PayNoval **API Gateway** : un service Express en frontal de

1. un **backend principal** (le monolithe : auth, users, balance, KYC, notifications, cagnottes…), atteint par proxy HTTP, et
2. des **emplacements de microservices de paiement par rail** (paynoval, mobilemoney, stripe, visa_direct, cashin, cashout, flutterwave), atteints par des appels axios orchestrés. ⚠️ **Seul `SERVICE_PAYNOVAL_URL` est obligatoire au démarrage** (`src/config/index.js:45`) ; les autres sont `optional()` et vides — aucun n'est déployé. Le rail **`bank` a été retiré le 2026-08-26** : sa clé survit en configuration (`src/config/index.js:331`, `providerRegistry.js:33`) mais `flowResolver.js` ne peut plus produire de flux bancaire.

Le gateway *possède* aussi nativement quelques domaines (pricing/FX/frais, conformité AML & sanctions, orchestration des transactions) adossés à sa propre base MongoDB.

CommonJS, JavaScript uniquement, pas d'étape de build, aucun linter configuré. Une suite de tests existe (`test/`, runner natif `node:test`).

## Commandes

```bash
npm start                  # node src/server.js
npm test                   # node --test "test/**/*.test.js" — 235 tests, verts (mesuré le 2026-09-15)
# Page invité : GET /api/v1/public/cagnottes/by-code/:code (+ /quote) est servie SANS signature HMAC,
# chemin exact, limiteur `gw-public-cagnotte` (src/middlewares/publicCagnotteRead.js, 2026-09-15).
# Désinscription marketing : GET/HEAD/POST /api/v1/public/email/unsubscribe, SANS signature (lien d'e-mail,
# « un clic » RFC 8058), chemin exact, limiteur `gw-public-email-unsubscribe` (src/middlewares/publicEmailUnsubscribe.js, 2026-10-20).
node --test test/pricing/diff.test.js   # un seul fichier de test
node generate-secrets.js   # régénère JWT_SECRET / INTERNAL_TOKEN et réécrit .env
```

Le glob est **indispensable** : `node --test test/` (l'ancien script, corrigé le 2026-08-18) résout `test/` comme un module CommonJS et échoue en `MODULE_NOT_FOUND` sur Node 22. Les tests couvrent la logique pure (règles de pricing, gardes de modération) et ne démarrent ni serveur ni connexion Mongo — conserver cette propriété pour toute nouvelle suite.

Vérifications runtime : `GET /healthz` (gateway seul), `GET /status` (ping `/health` sur chaque provider activé dans [src/providers.json](src/providers.json)), Swagger UI sur `/docs`, spec brute sur `/openapi.json`.

⚠️ **Exposition de la doc (audit sécurité 2026-12-23).** `/docs` et `/openapi.json` étaient montés sans condition, donc accessibles sans authentification en production (OWASP API8/API9 — la spéc ne décrit que des routes publiques, mais publier la cartographie de l'API au bord en prod est une mauvaise configuration). Désormais : servis en développement/staging, **fermés en production** (404) sauf opt-in explicite `DOCS_PUBLIC=true`. Décision isolée dans la fonction pure [src/utils/docsExposure.js](src/utils/docsExposure.js) (`shouldExposeDocs`), montage conditionnel dans `src/app.js`, garde `test/security/docsExposure.test.js`. `DOCS_PUBLIC` n'est pas obligatoire : ne rien poser laisse la doc fermée en prod, le choix sûr.

Le démarrage est fail-fast : [src/config/index.js](src/config/index.js) valide `process.env` avec Joi et appelle `process.exit(1)` à la moindre violation (`JWT_SECRET` et `SERVICE_PAYNOVAL_URL` sont obligatoires ; en production `GATEWAY_INTERNAL_TOKEN` l'est aussi). `MONGO_URI_GATEWAY` / `MONGO_URI_USERS` sont optionnels côté Joi mais [src/db.js](src/db.js) quitte le process sans eux.

## Organisation des dossiers

`routes/`, `controllers/`, `scripts/`, `docs/` sont à la **racine du repo** ; `src/` contient `config/`, `middlewares/`, `models/`, `services/`, `tools/`, `utils/`. D'où les chemins relatifs mixtes (`routes/x.js` fait `require("../src/middlewares/…")`, les services font `require("../../controllers/…")`).

## Pipeline de requête — l'ordre dans [src/app.js](src/app.js) est structurant

1. garde-fou des logs prod → CORS (`setCorsHeaders` manuel + `cors()`) → helmet / mongo-sanitize / xss-clean / hpp → parsers de body
2. limiters spécifiques (login, announcements) → en-têtes `no-store` sur `/api/v1` → limiter global par IP → limiter public
3. docs & health → proxy WebSocket `/socket.io` vers le principal
4. **barrière d'authentification** : tout chemin qui ne correspond *pas* à l'allowlist passe par `authMiddleware` — voir la section dédiée plus bas, la règle n'est plus un simple tableau de préfixes
5. vérification de signature HMAC sur `/api/v1/public/*` → `publicRoutes`
6. `auditHeaders` → limiters par utilisateur (rôles privilégiés ignorés)
7. contrôle de disponibilité Mongo — uniquement pour `mongoRequiredPrefixes[]`
8. **routes natives du gateway**
9. **proxy final** : chaque préfixe de `PRINCIPAL_PREFIXES[]` est transmis à `PRINCIPAL_URL`
10. 404 → gestionnaire d'erreurs

Conséquences quand on ajoute un endpoint :

- Une route native doit être montée **avant** l'étape 9, sinon le proxy l'absorbe. `/api/v1/admin/compliance` est montée avant le proxy `/api/v1/admin` exactement pour cette raison — voir le commentaire à [src/app.js:860](src/app.js#L860).
- Accessible sans JWT → l'ajouter dans `OPEN_EXACT` (ce chemin seul) ou `OPEN_PREFIX` (ce chemin et son sous-arbre). Ne jamais réintroduire une entrée large comme `/api/v1` dans `OPEN_PREFIX`.
- Touche à Mongo → ajouter son préfixe dans `mongoRequiredPrefixes[]` pour renvoyer une 500 propre au lieu de rester bloqué quand la base est down.
- Les réponses d'erreur/429/502 rappellent `setCorsHeaders(req, res)` car elles répondent en dehors du middleware `cors()`. À conserver lors de l'ajout de nouveaux gestionnaires terminaux.

## Barrière d'authentification — refus par défaut

L'ancienne liste mélangeait deux natures de règles dans un seul tableau évalué en préfixe. L'entrée `"/api/v1"` faisait passer **tout** `/api/v1/*` : la barrière ne filtrait plus rien. Aucune porte n'était réellement ouverte (chaque routeur natif réapplique son garde, et le proxy fait réauthentifier le principal), mais la défense en profondeur était réduite à une seule couche.

Corrigé en `24714a7`. Deux tableaux distincts dans [src/app.js](src/app.js) :

- `OPEN_EXACT` — ouvert pour **ce chemin seulement** (racines d'information : `/`, `/api/v1`, `/healthz`, `/status`, `/openapi.json`).
- `OPEN_PREFIX` — ouvert pour ce chemin **et tout son sous-arbre**.

- `OPEN_PATTERNS` — ouvert pour **cette méthode et cette forme exactes** (2026-12-30) : photo d'un compte (balise `<img>`), détail et suivi d'une annonce. Un chemin contenant `..`, même encodé, n'est jamais public.

### Bascule `AUTH_BARRIER_STRICT`

**Fermée par défaut depuis le 2026-12-30** : hors des listes, une requête sans jeton valable reçoit 401 à la passerelle. `AUTH_BARRIER_STRICT=false` rouvre l'observation (rien n'est refusé, tout est journalisé en `[AUTH-BARRIER][WOULD-BLOCK]`) : secours sans redéploiement, annoncé au démarrage. Garde : `test/security/authBarrierClosed.test.js` (vraie application, faux backend).

Inventaire des appels **sans jeton**, corrigé le 2026-08-12 après lecture des logs réels :

| Client | Chemins appelés sans jeton | Couvert par |
|---|---|---|
| Mobile — `publicApi` (aucun intercepteur d'auth) | `/api/v1/auth/*`, `/api/v1/verification/start-phone` et `/check-phone`, `/api/v1/announcements` | `OPEN_PREFIX` + `OPEN_EXACT` |
| Mobile — `txApi` | `/api/v1/public/*`, `/api/v1/fees/simulate`, `/api/v1/exchange-rates/rate` | `OPEN_PREFIX` |
| Web | `/api/v1/jobs/*`, `/api/v1/auth/*`, `/api/v1/verification/*`, `/api/v1/contact` | `OPEN_PREFIX` |

> ⚠️ **Piège qui a fait échouer un premier inventaire.** Le mobile a **deux** instances axios sans jeton : `publicApi` n'a *aucun* intercepteur d'authentification, et sa liste d'appels n'apparaît nulle part dans le tableau `publicPaths` (qui ne concerne que `txApi`). Vérifier les deux.

`/api/v1/announcements` est en `OPEN_EXACT` et non en préfixe : `/api/v1/announcements/:id/seen` reste protégé. `GET /announcements/:id` et `POST /announcements/:id/track` passent par `OPEN_PATTERNS`.

**Dette de sécurité soldée le 2026-08-12** — `/api/v1/users/avatar-by-email` a figuré dans cette allowlist, au motif erroné qu'elle servait l'écran de connexion. Vérification faite, ses deux appelants (`addPaynoval.js`, `transaction-review.js`) sont post-connexion : il n'y avait aucun arbitrage produit à rendre, seulement un oubli. La route est **retirée de l'allowlist**, le mobile l'appelle désormais via `api` (avec jeton), et le backend la passe derrière `protect` + un limiteur par compte.

Sa voisine `/api/v1/users/info-by-email` était publique elle aussi et fuyait bien davantage — identifiant, nom complet, e-mail, avatar pour toute adresse devinée. Même correctif. **Elle n'est pas orpheline** : trois appelants passent par le helper `fetchUserByEmail` (deux écrans mobile, un écran back-office), invisibles si l'on cherche le chemin d'URL plutôt que le helper. Ne pas la supprimer.

Conséquence pour tester : un appel sans jeton sur ces deux routes est désormais rejeté **par le gateway**, avant tout proxy. Un `401` obtenu ici ne prouve donc rien sur le `protect` du backend — pour valider les deux couches, viser aussi le backend en direct.

**Nouvelle route appelée sans jeton** : l'ajouter à l'une des listes ET au test, sinon elle répond 401 dès le premier appel.

## Authentification : trois identifiants distincts

| Identifiant | Où | Notes |
|---|---|---|
| **JWT** user/admin | `Authorization: Bearer` | Vérifié avec `JWT_SECRET`/`PRINCIPAL_JWT_SECRET`, puis l'utilisateur est **chargé depuis la base users**. Les rôles `admin`/`superadmin`/`support` contournent les limiters utilisateur ; `requireRole` est dans [src/middlewares/authz.js](src/middlewares/authz.js). |
| **Token interne** | `x-internal-token` | `GATEWAY_INTERNAL_TOKEN` (fallback `INTERNAL_TOKEN`), comparé en temps constant. Accepté **uniquement** sur `INTERNAL_ALLOWED_PREFIXES` dans [src/middlewares/auth.js](src/middlewares/auth.js), pour qu'un token fuité ne pilote pas tout le gateway. Positionne `req.user = { system: true, role: "internal-service" }` — attention : `requireRole` laisse passer `internal-service` sur *n'importe quel* contrôle de rôle. |
| **HMAC public** | `x-signature` + `x-ts` | Pour `/api/v1/public/*`. Payload canonique `ts\nMETHOD\npath\nqueryTriée` en HMAC-SHA256 avec `PUBLIC_READONLY_HMAC_SECRET`, fenêtre anti-rejeu `PUBLIC_SIGNATURE_TTL_SEC`. Implémenté dans `config.verifyPublicSignature`. `/public/fx/latest` et `/public/fx/history` sont exemptés, ainsi que la lecture de cagnotte par code et la désinscription marketing (`/public/email/unsubscribe`, 2026-10-20 — elle répondait 401 avant). |

En sortie vers le principal, le proxy injecte `x-internal-token: PRINCIPAL_INTERNAL_TOKEN` et `x-forwarded-service: api-gateway`, et retransmet `Authorization`, le request-id, l'idempotency et les en-têtes analytics.

## Deux connexions MongoDB

- `mongoose.connect()` → **base gateway** (`MONGO_URI_GATEWAY`) : tous les modèles de `src/models/` sauf le modèle utilisateur.
- `mongoose.createConnection()` → **base users** (`MONGO_URI_USERS`), exposée via `getUsersConnection()`. [src/models/userModel.js](src/models/userModel.js) est une *factory* qui lie le schéma à cette connexion. Ne jamais enregistrer le modèle user sur la connexion par défaut.

## Orchestration des transactions (flow-first)

[routes/transactions.js](routes/transactions.js) → [controllers/transactionsController.js](controllers/transactionsController.js) (mince, uniquement la mise en forme des erreurs) → [src/services/transactions/](src/services/transactions/).

- **Le flow est la vérité métier ; le provider n'est qu'un détail d'exécution.** `flowResolver` mappe `(action, funds, destination)` vers une constante `TRANSACTION_FLOWS` ([transactionFlow.constants.js](src/services/transactions/transactionFlow.constants.js)) ; le provider est déduit du flow. Ne pas router sur un `body.provider` brut seul.
- Pour `confirm`/`cancel`/actions admin, l'orchestrateur récupère d'abord la **transaction canonique** depuis PayNoval / TX Core et route sur *son* flow ; le body de la requête est le dernier recours. `transactionOrchestratorByFlow.js` + `providerAdapters/{paynoval,mobilemoney,card}Adapter.js` font le dispatch (⚠️ **`bankAdapter.js` n'existe pas** — retiré avec le rail bancaire le 2026-08-26), `adminFlowRouter.js` gère les actions admin.
- `providerRegistry.js` associe un nom de provider à l'URL de base d'un microservice via `config.microservices` (variables `SERVICE_*_URL`). Les opérateurs mobile money (`wave`, `orange`, `mtn`, `moov`, `flutterwave`) sont ramenés au provider `mobilemoney`, l'opérateur étant déplacé dans `body.metadata.provider`.
- Tout appel sortant vers un provider passe par `safeAxiosRequest` ([httpClient.js](src/services/transactions/httpClient.js)) : User-Agent gateway, détection des challenges Cloudflare, et **disjoncteur à trois états** (`fermé` / `ouvert` / `demi-ouvert`, [circuitBreaker.js](src/services/circuitBreaker.js)) branché en `httpClient.js:61-66`. Seuil `PROVIDER_FAIL_THRESHOLD` = 5, ouverture `PROVIDER_FAIL_COOLDOWN_MS` = 30 s, plafond `PROVIDER_MAX_OPEN_MS` = 5 min. ⚠️ Ce n'est **plus** un « cooldown LRU par origine » : ce mécanisme coupait un prestataire cinq minutes sur un **seul** 429. Le nom `setProviderCooldown` a été conservé pour ne pas casser les importateurs (`httpClient.js:77-80`) — le nom trompe, le mécanisme non. Une 4xx ne compte pas comme un échec de disponibilité.
- `providers.json` / [src/providers.js](src/providers.js) est une surface *séparée*, utilisée uniquement par `GET /status` ; le routage ne la lit pas.

## Éligibilité & conformité

- `requireTransactionEligibility` ([src/middlewares/requireTransactionEligibility.js](src/middlewares/requireTransactionEligibility.js)) rappelle `/api/v1/users/me` sur le principal à chaque `initiate`/`confirm` — choix délibéré de faire confiance à un **profil frais plutôt qu'aux claims du JWT** — et bloque sur email/téléphone non vérifiés, KYC manquant (exigé de TOUT compte depuis le 2026-10-07 — plus de KYB ni de compte entreprise), ou compte bloqué/gelé/en attente, en renvoyant un `code` avec 428/403/401. `cancel` s'en affranchit volontairement pour qu'un utilisateur puisse toujours libérer des fonds en attente.
- AML : `src/middlewares/aml.js` + `src/services/aml.js` + `sanctionsScreeningService.js` (SumSub / ComplyAdvantage / ComplyAdvantage Mesh, sélectionné par les variables `SANCTIONS_SCREENING_*`, avec un interrupteur fail-open/fail-closed), persisté dans `AMLLog`. Lecture admin : `GET /api/v1/admin/compliance/transactions`.

## Pricing / FX

`pricingEngine.js` avec les modèles `PricingRule` / `PricingQuote` ; `/api/v1/pricing/quote|preview` sont ouverts, `/lock` exige un JWT. Frais (`Fee`), taux de change (`ExchangeRate`), règles FX (`FxRule`) ont chacun un CRUD admin protégé par `requireAdmin` (les frais acceptent aussi le token interne).

**Règle devises** — seuls les codes ISO (`EUR`, `XOF`, `XAF`, `CAD`, `USD`) sont stockés et transportés ; jamais de symboles type `€` ou `F CFA`. Une transaction porte un côté source (`amountSource`/`currencySource`/`feeSource`) et un côté target. Voir [src/help/multi-currency.md](src/help/multi-currency.md).

### IP cliente, connexion, journaux (2026-10-08) — voir `../../docs/architecture/security.md` §6.d et §8.f

- `src/utils/clientIp.js` est la SEULE lecture de l'adresse : `req.ip` selon `src/utils/trustProxy.js` (le répartiteur Render, puis les seules adresses de Cloudflare, qui est devant Render). Jamais `x-forwarded-for` / `x-real-ip` / `cf-connecting-ip` lus à la main : le client les écrit. Clés en IPv6 /64.
- `pinClientIp`, premier middleware de `src/app.js`, FIGE l'adresse à l'arrivée : `xfwd: true` modifie ensuite `X-Forwarded-For`, et `req.ip` relu dans `onProxyReq` donnait l'adresse du répartiteur pour tout le monde (corrigé le 2026-12-25). Toujours `getClientIp(req)`, jamais `req.ip`. Garde : `test/security/clientIpThroughProxy.test.js`.
- Le proxy principal SIGNE l'adresse pour le backend (`src/utils/clientIpAttestation.js`, `applyClientIpAttestation`) et retire d'abord tout en-tête d'attestation reçu du client.
- Connexion : `authLoginLimiter` (IP, compte) + `authAccountLimiter` (compte, toutes IP, 20 échecs / 15 min). L'identifiant n'existe qu'en empreinte HMAC (`loginIdentifierDigest`), jamais en clair dans Redis ni les journaux.
- `src/utils/logRedaction.js` masque aussi `console.*` (installé dans `src/server.js`). Gardes : `test/security/edgeClientIpAndLogin.test.js`, `test/security/clientIpAttestation.test.js`.

### Redis — limitation de débit (2026-08-25)

Architecture complète : [`../../.claude/context/redis.md`](../../.claude/context/redis.md).

- **Ne plus requérir `express-rate-limit` directement** : utiliser `src/middlewares/rateLimiter.js` (même signature, magasin partagé + compartiment dédié + `passOnStoreError`).
- Les 9 limiteurs sont **nommés explicitement**, et ce n'est pas cosmétique : `globalIpLimiter` et `userLimiter` produisent tous deux une clé `ip:<adresse>` pour un appelant anonyme. Sans préfixe distinct ils partageraient un compteur, et atteindre la limite globale fermerait aussi la limite par compte.
- `src/services/rateLimitStore.js` est une **copie** de celui du backend (dépôts séparés, pas de paquet commun) : toute correction dans l'un doit être reportée dans l'autre.
- `REDIS_URL` absente ⇒ comptage en mémoire, journalisé au démarrage.

### Contrôle de service (2026-10-17)

Contrat : [`../../docs/architecture/service-control.md`](../../docs/architecture/service-control.md). La passerelle ne décide rien : `src/services/serviceControlRelay.js` (1) transmet à Tx-Core les en-têtes `X-App-*` validés, (2) fait ignorer au disjoncteur les refus délibérés (`X-PayNoval-Service-Control`) — sans cela, cinq 503 de maintenance coupaient tout Tx-Core, relais des webhooks compris —, (3) relaie les erreurs de Tx-Core **avec leur `code`** (`sendProxyError` le perdait, `LIMIT_*` compris) et les refus du backend pendant le contrôle d'éligibilité. `/api/v1/app/status` et `/api/v1/status/public` sont en `OPEN_EXACT`, limiteur `gw-service-status`. Garde : `test/serviceControl/edgeRelay.test.js`.

### Nom du titulaire avant l'envoi (2026-12-12)

`POST /api/v1/payout-recipients/verify` `{ rail, provider, phone }` — relais vers Tx-Core, qui décide de tout (périmètre, opérateur, mode du compte, masquage « AWA K. », plafond de 20 / heure / compte). Ici : `protect` (JWT OBLIGATOIRE, la route n'est ni dans `OPEN_PREFIX` ni dans `OPEN_EXACT`), plafond de bord par compte `gw-payout-recipient-verify` (30 / heure, `PAYOUT_RECIPIENT_VERIFY_RATE_LIMIT`), relais par `appelerTxCore` (le JWT est retransmis : Tx-Core exige une identité PROUVÉE et refuse `relayerVers`, qui n'assert que `x-user-id`), listes FERMÉES en entrée et en sortie et codes d'erreur relayés (`src/services/payoutRecipientRelay.js`), `phone` masqué dans le journal verbeux. Garde : `test/payoutRecipients.test.js`. **Ticket de vérification** (2026-12-13) : `verificationTicket` relayé dans la réponse s'il a EXACTEMENT la forme émise par Tx-Core (`v1.<ISSUE>.<expiration>.<signature>`), et `recipientVerificationTicket` DÉCLARÉ dans le schéma d'initiation (`validateTransaction.js`, `stripUnknown` le retirait sinon) — c'est Tx-Core qui le juge. Garde : `test/payoutRecipientTicketRelay.test.js`.

## Conventions

- Architecture en couches : routes → controllers → services → models. Les routes ne contiennent aucune logique métier, les controllers restent minces.
- Format de réponse `{ success: boolean, ... }` avec `data` en cas de succès et `error` + souvent `message`/`code` en cas d'échec. **Les messages destinés à l'utilisateur sont en français** ; les identifiants et le code restent en anglais. Les explications à l'utilisateur se font en français (voir [`../../.claude/context/conventions.md`](../../.claude/context/conventions.md) — le `.claude/` présent dans ce dépôt est une copie obsolète d'un ancien template, ne pas s'y fier). Ne pas convertir le projet en TypeScript.
- De nombreux services/routes utilisent un helper défensif `reqAny([...chemins])` qui essaie plusieurs chemins de require. Il existe à cause du découpage racine/`src` — le conserver lors des modifications plutôt que de le « nettoyer » en un require unique.
- [src/app.js](src/app.js) réduit `console.*` au silence en production (`SILENCE_PROD_LOGS`, `SHOW_PROD_WARNINGS`). Tout ce qui doit survivre en production passe par le `logger` winston ([src/logger.js](src/logger.js)), qui écrit aussi `logs/combined.log` et `logs/error.log`.
- Les messages de commit de l'historique suivent le format `gateway paynoval file update vNNN`.

## Code mort / obsolète — ne pas prendre comme référence

- [src/services/configSyncService.js](src/services/configSyncService.js) et [src/services/transactionPricingService.js](src/services/transactionPricingService.js) requièrent `pino`, qui n'est pas une dépendance — les charger lève une exception. Rien ne les importe.
- `src/openapi.yaml` est vide ; c'est [docs/openapi.yaml](docs/openapi.yaml) qui est réellement servi.
- Non montés dans `src/app.js` : `routes/exchangeRates.routes.js` (copie à la racine — celui monté est `routes/admin/exchangeRates.routes.js`), `routes/phoneVerificationRoutes.js`, `routes/principalProxyRoutes.js`, `routes/trustedDepositNumberRoutes.js`. Middlewares inutilisés : `src/middlewares/gatewayAuth.js`, `src/middlewares/validate.js`.
