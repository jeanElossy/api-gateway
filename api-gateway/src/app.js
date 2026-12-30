



// File: src/app.js
"use strict";
const { getClientIp, pinClientIp } = require("./utils/clientIp");

const crypto = require("crypto");

/* -------------------------------------------------------------------------- */
/* Production log guard                                                       */
/* -------------------------------------------------------------------------- */

const NODE_ENV = process.env.NODE_ENV || "development";
const IS_PRODUCTION = NODE_ENV === "production";
const SILENCE_PROD_LOGS = process.env.SILENCE_PROD_LOGS !== "false";
const SHOW_PROD_WARNINGS = process.env.SHOW_PROD_WARNINGS === "true";

const originalConsole = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  debug: console.debug.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

function isDuplicateMongooseIndexWarning(value) {
  const text =
    typeof value === "string"
      ? value
      : String(value?.message || value?.stack || value || "");

  return (
    text.includes("[MONGOOSE] Warning: Duplicate schema index") ||
    text.includes("Duplicate schema index")
  );
}

if (IS_PRODUCTION && SILENCE_PROD_LOGS) {
  console.log = () => {};
  console.info = () => {};
  console.debug = () => {};
  console.warn = (...args) => {
    const text = args.map((item) => String(item?.message || item || "")).join(" ");

    if (isDuplicateMongooseIndexWarning(text)) return;

    if (SHOW_PROD_WARNINGS) {
      originalConsole.warn(...args);
    }
  };
}

process.on("warning", (warning) => {
  if (IS_PRODUCTION && SILENCE_PROD_LOGS) {
    if (isDuplicateMongooseIndexWarning(warning)) return;

    if (SHOW_PROD_WARNINGS) {
      originalConsole.warn(warning?.stack || warning?.message || warning);
    }

    return;
  }

  originalConsole.warn(warning?.stack || warning?.message || warning);
});

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const mongoSanitize = require("express-mongo-sanitize");
// Équivalent exact de xss-clean (abandonné), 2026-11-11 : `middlewares/inputHtmlEscape.js`.
const xssClean = require("./middlewares/inputHtmlEscape");
const hpp = require("hpp");
const morgan = require("morgan");
const { redactSecretPath } = require("./utils/secretPath");
const { createReadiness } = require("./services/readiness");
const axios = require("axios");
const rateLimit = require("./middlewares/rateLimiter");
const { trustProxy } = require("./utils/trustProxy");
const {
  createProxyMiddleware,
  fixRequestBody,
  responseInterceptor,
} = require("http-proxy-middleware");


const { writeProxyBody } = require("./utils/proxyBody");

const config = require("./config");
const swaggerUi = require("swagger-ui-express");
const YAML = require("yamljs");
const path = require("path");
const openapiSpec = YAML.load(path.join(__dirname, "../docs/openapi.yaml"));

const { authMiddleware } = require("./middlewares/auth");
const {
  globalIpLimiter,
  ipCeilingLimiter,
  authLoginLimiter,
  authAccountLimiter,
  meLimiter,
  announcementsLimiter,
  serviceStatusLimiter,
  statusSubscriptionLimiter,
  adminTransactionsLimiter,
  adminAdjustmentsLimiter,
  userLimiter,
} = require("./middlewares/rateLimit");

const { loggerMiddleware } = require("./middlewares/logger");
const auditHeaders = require("./middlewares/auditHeaders");
const logger = require("./logger");
const { getAllProviders, getProvider } = require("./providers");

const paymentRoutes = require("../routes/payment");
const amlRoutes = require("../routes/aml");
const feesRoutes = require("../routes/fees");
const exchangeRateRoutes = require("../routes/admin/exchangeRates.routes");
const userTransactionRoutes = require("../routes/transactions");
const adminComplianceRoutes = require("../routes/adminComplianceRoutes");

const internalTransactionsRouter = require("../routes/internalTransactions");
const internalRoutes = require("../routes/internalRoutes");
const pricingRoutes = require("../routes/pricingRoutes");
const phoneVerificationRoutes = require("../routes/phoneVerificationRoutes");
const fxRulesRoutes = require("../routes/fxRules");
const publicRoutes = require("../routes/publicRoutes");
const requirePublicSignature = require("./middlewares/requirePublicSignature");
const {
  makePublicCagnotteRead,
  publicCagnotteLimits,
} = require("./middlewares/publicCagnotteRead");
const { makePublicEmailUnsubscribe } = require("./middlewares/publicEmailUnsubscribe");
const pricingRulesRoutes = require("../routes/pricingRulesRoutes");
const pricingChangeRequestsRoutes = require("../routes/pricingChangeRequestsRoutes");
const limitsRoutes = require("../routes/limitsRoutes");
const promotionsRoutes = require("../routes/promotionsRoutes");
const limitPoliciesRoutes = require("../routes/limitPoliciesRoutes");
const requireNotRestricted = require("./middlewares/requireNotRestricted");
const validateInternalToken = require("./middlewares/validateInternalToken");
const providerWebhooksRoutes = require("../routes/providerWebhookRoutes");

const app = express();

const shouldLogVerbose = !IS_PRODUCTION && config.nodeEnv !== "test";

/**
 * 1 = un proxy de confiance devant la gateway.
 */
/**
 * Sondes de disponibilité — voir `src/services/readiness.js`.
 *
 * ⚠️ `users` A ÉTÉ RETIRÉE DES CONNEXIONS REQUISES — 2026-09-10.
 *
 * Le commentaire disait : « une passerelle qui ne peut pas lire les
 * utilisateurs ne peut authentifier personne ». Ce n'est plus vrai, et c'est
 * l'aboutissement du déplacement : `middlewares/auth.js` vérifie une SIGNATURE
 * et lit les revendications du jeton — il n'ouvre plus la base. Le dernier
 * lecteur, `middlewares/aml.js`, est parti avec l'AML dans Tx-Core.
 *
 * La connexion n'est donc plus ouverte du tout (`src/server.js`). Exiger dans
 * `/readyz` l'état d'une connexion que personne n'ouvre aurait maintenu ce
 * service HORS ROTATION en permanence — une sonde qui ment dans le sens
 * défavorable coûte aussi cher qu'une sonde qui ment dans l'autre.
 *
 * ⚠️ `main` RESTE EXIGÉE ALORS QUE PLUS AUCUN CODE NE LA LIT — 2026-09-10.
 *
 * Cette ligne disait : « la base de la passerelle porte encore
 * `TrustedDepositNumber`, lu par `services/transactions/phoneSecurity.js` ».
 * C'était son DERNIER lecteur. Il est parti dans TX Core avec la décision de
 * confiance, et `src/models/` est désormais VIDE : la passerelle ne déclare
 * plus un seul modèle et n'effectue plus une seule lecture en base.
 *
 * Conséquence à trancher, volontairement laissée en l'état plutôt que corrigée
 * en silence — c'est un changement de comportement de déploiement :
 *
 *   · `required: ["main"]` sort ce service de la rotation si une base que
 *     personne n'utilise devient injoignable ;
 *   · `mongoRequiredPrefixes` (plus bas) refuse en 500 huit préfixes qui sont
 *     tous devenus de purs RELAIS vers TX Core — aucun ne touche cette base.
 *
 * Autrement dit : la passerelle peut aujourd'hui être déclarée indisponible, et
 * refuser la tarification, à cause d'une base dont elle n'a plus besoin.
 */
const readiness = createReadiness({
  /**
   * AUCUNE connexion à rapporter : la passerelle n'ouvre plus de base
   * (`src/server.js`, 2026-09-10). Une sonde ne doit annoncer que ce qu'elle
   * mesure — rapporter l'état d'une connexion que personne n'ouvre revenait à
   * maintenir ce service hors rotation en permanence.
   *
   * Sa disponibilité tient désormais à ce qu'il fait réellement : écouter, et
   * ne pas être en cours de vidage. C'est `markStarted()` / `beginDraining()`
   * qui le disent.
   */
  readConnections: () => ({}),
  required: [],
  logger,
});

// Exposé au bootstrap : c'est lui qui sait quand les connexions sont ouvertes
// et quand l'arrêt commence.
app.set("readiness", readiness);

app.set("trust proxy", trustProxy);
app.use(pinClientIp);

/**
 * ═══ MÉTRIQUES ════════════════════════════════════════════════════════════
 *
 * La passerelle n'avait aucune instrumentation. C'est pourtant le premier point
 * que le mobile atteint : sa latence est celle que l'utilisateur ressent, et
 * elle inclut le temps passé chez l'amont. Sans mesure ici, on ne peut pas
 * distinguer « la passerelle est lente » de « le backend est lent ».
 *
 * Cardinalité bornée par `normalizeRoute` — voir l'en-tête du module. Ce point
 * compte particulièrement ici : la passerelle voit TOUTES les URL, identifiants
 * compris.
 */
const { createMetrics } = require("./services/metrics");

const metrics = createMetrics({ client: require("prom-client") });

// Monté TÔT : doit englober les limiteurs, la validation et le proxy.
app.use(metrics.httpMiddleware);

/**
 * ─────────────────────────────────────────────────────────────
 * MÉTRIQUES DES DÉPENDANCES : REDIS (§37) ET POOL MONGO (§41)
 * ─────────────────────────────────────────────────────────────
 *
 * On PASSE le client déjà ouvert par `services/rateLimitStore.js`, on n'en
 * construit aucun : invariant 8 — aucune requête HTTP ne crée de connexion
 * Redis. C'est le même client que celui du cache de référentiel de change
 * (`fxRulesService`), donc UNE connexion pour trois usages.
 *
 * ═══ DEUX TAUX DE SUCCÈS, QUI NE MESURENT PAS LA MÊME CHOSE ══════════════
 *
 * `redis_keyspace_hits` / `redis_keyspace_misses` comptent les lectures vues
 * par le SERVEUR Redis, tous usages confondus — limitation de débit incluse.
 * `app_cache_hits` / `app_cache_misses` comptent ce que le cache de référentiel
 * de change a servi sans relire Mongo.
 *
 * Les deux peuvent diverger complètement : un cache applicatif à 5 % de succès
 * pendant que le serveur en affiche 99 % est parfaitement possible, et c'est ce
 * premier chiffre qui dit qu'un cache ne sert à rien. Publier l'un pour l'autre
 * ferait conclure l'inverse de la réalité — d'où les deux familles de séries.
 *
 * `__cacheStats()` construit le cache paresseusement s'il ne l'est pas encore :
 * c'est sans effet de bord, il est mémoïsé et réutilise le même client Redis.
 *
 * ⚠️ LES JAUGES DE POOL MONGO NE SONT PLUS ENREGISTRÉES — 2026-09-10.
 *
 * Elles observaient le pool ouvert par `src/db.js`. La passerelle n'ouvre plus
 * aucune base : il n'y a plus de pool, donc plus de sujet. Les publier quand
 * même aurait produit une famille de séries vide en permanence — une capacité
 * affirmée sans mesure (règle B.7), et un tableau de bord qui laisse croire
 * qu'une base est surveillée ici.
 *
 * ⚠️ `services/mongoPoolMetrics.js` (537 l.) et son test (443 l., 13 tests)
 * restent sur le disque et n'ont plus AUCUN appelant dans ce dépôt. À
 * supprimer — c'est une décision qui appartient à l'auteur du dépôt, pas un
 * effet de bord de ce correctif.
 */
const { registerRedisMetrics } = require("./services/redisMetrics");

registerRedisMetrics(metrics, {
  getClient: () => {
    try {
      return require("./services/rateLimitStore").getClient();
    } catch (err) {
      logger.warn(`[metrics] client Redis introuvable : ${err?.message || err}`);
      return null;
    }
  },
  /**
   * ⚠️ LA PASSERELLE NE POSSÈDE PLUS DE CACHE APPLICATIF — ELLE DOIT LE DIRE.
   *
   * Cette sonde publiait les statistiques du cache des règles de change
   * (`services/fxRulesService.__cacheStats()`). Ce cache a suivi la
   * tarification dans Tx-Core le 2026-09-10.
   *
   * Laisser l'appel en place aurait produit exactement le défaut R-08 corrigé
   * la veille côté backend : une jauge qui rapporte zéro parce que la source
   * n'existe plus, et qu'un exploitant lit comme « cache sain ». Un zéro
   * structurel affiché comme bonne santé est pire qu'aucune mesure
   * (règles B.6 et B.7).
   *
   * `contourne: true` est la valeur qui met `app_cache_enabled` à 0 — le
   * contrat déjà prévu par `registerRedisMetrics` pour dire « pas de cache
   * ici ». Ce n'est plus un repli d'erreur : c'est l'état réel, affirmé.
   *
   * Le cache de tarification se mesure désormais dans Tx-Core, où il vit.
   */
  appCacheStats: () => ({ contourne: true }),
  logger,
});


/* -------------------------------------------------------------------------- */
/* Identifiant de corrélation                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Monté AVANT tout le reste — limiteurs, proxys, validation, gestionnaire
 * d'erreur. Sans quoi un rejet 429 ou une erreur de validation serait
 * journalisé sans identifiant, c'est-à-dire précisément dans les cas où l'on
 * cherche à comprendre ce qui s'est passé.
 *
 * La logique vit dans `utils/requestId.js` : module pur, donc testable.
 */
const { requestIdMiddleware } = require("./utils/requestId");
const { releaseId } = require("./utils/releaseId");
app.use(requestIdMiddleware);

/* -------------------------------------------------------------------------- */
/* CORS                                                                       */
/* -------------------------------------------------------------------------- */

// Le navigateur envoie `scheme://host[:port]`, sans slash final. La config est
// déjà normalisée (voir src/config/index.js) mais on refait le passage ici pour
// que la comparaison reste juste quelle que soit la source de la valeur.
function normalizeOrigin(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw === "*") return raw;
  try {
    return new URL(raw).origin;
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

function buildAllowedOriginsSet() {
  const set = new Set();

  const add = (origin) => {
    const normalized = normalizeOrigin(origin);
    if (normalized) set.add(normalized);
  };

  (config.cors?.origins || []).forEach(add);
  (config.cors?.adminOrigins || []).forEach(add);
  (config.cors?.mobileOrigins || []).forEach(add);

  // ⚠️ Les origines de développement ne doivent JAMAIS être acceptées en
  // production : une page servie depuis localhost pouvait sinon dialoguer avec
  // l'API de production avec `Allow-Credentials: true`.
  if (!IS_PRODUCTION) {
    [
      "http://localhost:3000",
      "http://127.0.0.1:3000",
      "http://localhost:5173",
      "http://127.0.0.1:5173",
    ].forEach((origin) => set.add(origin));
  }

  return set;
}

const allowedOrigins = buildAllowedOriginsSet();
const allowAll =
  allowedOrigins.has("*") || (config.cors?.origins || []).includes("*");

function isOriginAllowed(origin) {
  if (!origin) return true;
  if (allowAll) return true;
  return allowedOrigins.has(normalizeOrigin(origin));
}

const ALLOWED_HEADERS = [
  "Content-Type",
  "Authorization",
  "X-Requested-With",

  "X-Request-Id",
  "x-request-id",

  "Idempotency-Key",
  "idempotency-key",
  "x-idempotency-key",

  // Service-control console: 2FA re-authentication of a critical action
  // (docs/architecture/service-control.md §11). Without it the browser's
  // preflight refused EVERY critical action of the console.
  "X-Step-Up-Token",
  "x-step-up-token",

  // Staff console session (paynoval-backend services/auth/staffSessions.js).
  "X-PayNoval-Console",
  "x-paynoval-console",
  "X-Staff-Idle-Ms",
  "x-staff-idle-ms",

  // App identity (contract §9) — sent by the web public pages too.
  "X-App-Version",
  "X-App-Platform",
  "X-App-Build",
  "X-App-Update-Id",
  "X-App-Runtime-Version",

  "x-internal-token",
  "x-paynoval-internal-token",

  "Cache-Control",
  "Pragma",
  "Expires",
  "Accept",
  "Origin",

  "x-signature",
  "x-paynoval-signature",

  "X-Analytics-Key",
  "x-analytics-key",

  "X-Visitor-Id",
  "x-visitor-id",

  "X-Session-Id",
  "x-session-id",
];

const EXPOSED_HEADERS = [
  "Retry-After",
  "X-PayNoval-Service-Control",
  // Staff 2FA grace period signal, read by the console (2026-10-18).
  "X-Staff-2FA-Required",
  "X-RateLimit-Limit",
  "X-RateLimit-Remaining",
  "X-Request-Id",
];

const CORS_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;

  if (origin && isOriginAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");

    if (config.cors?.allowCredentials !== false) {
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }

    res.setHeader("Access-Control-Allow-Methods", CORS_METHODS.join(","));
    res.setHeader("Access-Control-Allow-Headers", ALLOWED_HEADERS.join(", "));
    res.setHeader("Access-Control-Expose-Headers", EXPOSED_HEADERS.join(", "));
    res.setHeader("Access-Control-Max-Age", "86400");
  }
}

app.use((req, res, next) => {
  setCorsHeaders(req, res);

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  return next();
});

const corsMiddleware = cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    if (isOriginAllowed(origin)) return cb(null, true);

    /**
     * Un refus CORS est une décision de contrôle d'accès, JAMAIS une erreur
     * serveur. `cb(new Error(...))` remontait au gestionnaire d'erreurs global,
     * qui répondait 500 avec la stack complète : chaque connexion d'origine non
     * whitelistée noyait `logs/error.log` sous des incidents fantômes.
     *
     * `cb(null, false)` n'ajoute pas l'en-tête `Access-Control-Allow-Origin` —
     * le navigateur bloque alors la lecture de la réponse côté client, ce qui
     * EST le comportement CORS correct — sans transformer le refus en 500. La
     * sécurité est inchangée : aucune origine non listée ne reçoit d'en-tête
     * d'autorisation, et le CORS n'a jamais protégé des clients non-navigateur
     * (curl, service à service), pour lesquels la barrière d'auth JWT reste la
     * vraie protection.
     */
    return cb(null, false);
  },
  credentials: config.cors?.allowCredentials !== false,
  methods: CORS_METHODS,
  allowedHeaders: ALLOWED_HEADERS,
  exposedHeaders: EXPOSED_HEADERS,
  maxAge: 86400,
  optionsSuccessStatus: 204,
});

app.use((req, res, next) => {
  /**
   * socket.io ne passe PAS par le CORS HTTP du gateway.
   *
   * Le gateway n'est ici qu'un proxy transparent vers le serveur socket.io du
   * backend principal, qui gère lui-même l'origine et authentifie au handshake
   * JWT. Soumettre le transport polling de socket.io à ce middleware rejetait
   * toute connexion portant un `Origin` non whitelisté — y compris de vrais
   * clients web — alors que les WebSockets ne sont de toute façon pas soumis à
   * la same-origin policy : le contrôle n'apportait aucune sécurité et cassait
   * le transport. Le proxy est monté plus bas (`app.use("/socket.io", …)`).
   */
  if (req.path.startsWith("/socket.io")) return next();
  return corsMiddleware(req, res, next);
});

/* -------------------------------------------------------------------------- */
/* Security / parsing                                                         */
/* -------------------------------------------------------------------------- */

app.use(
  helmet({
    crossOriginResourcePolicy: false,
  })
);

app.use(mongoSanitize());
app.use(xssClean());

app.use(
  hpp({
    whitelist: [
      "page",
      "limit",
      "sort",
      "provider",
      "status",
      "skip",
      "from",
      "to",
      "base",
      "quote",
      "days",
      "siteId",
      "groupBy",

      /**
       * Compliance filters
       */
      "code",
      "q",
      "search",
    ],
  })
);

if (shouldLogVerbose) {
  morgan.token("url", (req) => redactSecretPath(req.originalUrl || req.url));
  app.use(morgan(config.logging?.level === "debug" ? "dev" : "combined"));
}

/* -------------------------------------------------------------------------- */
/* Rappels prestataires : LES OCTETS BRUTS, AVANT TOUT PARSEUR                 */
/* -------------------------------------------------------------------------- */

/**
 * ============================================================================
 * UNE SIGNATURE PORTE SUR DES OCTETS, PAS SUR UN OBJET
 * ============================================================================
 *
 * `express.json()` désérialise le corps ; l'objet obtenu est ensuite
 * re-sérialisé par axios au moment de le transmettre. Les octets qui
 * ressortent ne sont PAS ceux que le prestataire a signés : l'espacement
 * disparaît, `1.0` devient `1`, l'échappement unicode change, une clé dupliquée
 * est perdue. Le HMAC recalculé en aval porte alors sur une chaîne différente
 * de celle qui a servi à le produire.
 *
 * `controllers/providerWebhooksController.js` faisait exactement cela
 * (`data: req.body`). La vérification de signature de TX Core ne pouvait pas
 * aboutir — et si elle avait abouti, c'eût été par hasard.
 *
 * Ce parseur `raw` est monté AVANT `express.json()` et UNIQUEMENT sur le
 * préfixe des rappels : `req.body` y est un `Buffer` que l'on retransmet tel
 * quel. C'est la posture de Stripe (`express.raw({type:'application/json'})` sur
 * la route de webhook, documentée comme obligatoire) et d'Adyen.
 *
 * ⚠️ L'ORDRE EST STRUCTURANT. Déplacer cette ligne après `express.json()` la
 * rendrait sans effet : le premier parseur qui consomme le flux gagne, et le
 * second ne voit plus rien. Verrouillé par
 * `test/security/webhookRawBodyForwarded.test.js`.
 *
 * ⚠️ 2 Mo comme les autres parseurs : un rappel prestataire est un petit objet
 * JSON, et une limite haute sur une route non authentifiée est une invitation.
 */
app.use(
  "/api/v1/provider-webhooks",
  express.raw({ type: "*/*", limit: "2mb" })
);

/**
 * Rappel KYC de Sumsub (2026-12-15) : même raison. Sa signature
 * `X-Payload-Digest` porte sur les octets EXACTS ; le backend la vérifie sur
 * `req.rawBody`. Le corps reste donc un `Buffer`, retransmis tel quel au
 * principal (`writeProxyBody`). Chemin EXACT : les autres routes `/sumsub`
 * (jeton SDK, statut) restent en JSON.
 */
app.use(
  "/api/v1/sumsub/webhook",
  express.raw({ type: "*/*", limit: "2mb" })
);

app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));

if (shouldLogVerbose) {
  app.use(loggerMiddleware);
}

/* -------------------------------------------------------------------------- */
/* Rate limits spécifiques                                                    */
/* -------------------------------------------------------------------------- */

app.use("/api/v1/auth/login", authLoginLimiter, authAccountLimiter);
app.use("/api/v1/auth/login-2fa", authLoginLimiter);
app.use("/api/v1/auth/login-passkey", authLoginLimiter);
app.use("/api/v1/announcements", announcementsLimiter);
app.use("/api/v1/app/status", serviceStatusLimiter);
app.use("/api/v1/status/public", serviceStatusLimiter);
app.use("/api/v1/status/subscribe", statusSubscriptionLimiter);
app.use("/api/v1/status/unsubscribe", statusSubscriptionLimiter);

app.use("/api/v1", (req, res, next) => {
  res.setHeader(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, proxy-revalidate"
  );
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
});

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function isSocketIoRequest(req) {
  return req.path === "/socket.io" || req.path.startsWith("/socket.io/");
}

function isPrivilegedRole(req) {
  const role = String(req?.user?.role || "").toLowerCase();
  return ["admin", "superadmin", "support", "compliance"].includes(role);
}

function logErrorInNonProd(message, meta = {}) {
  if (!shouldLogVerbose) return;

  try {
    logger.error?.(message, meta);
  } catch {}
}

function logWarnInNonProd(message, meta = {}) {
  if (!shouldLogVerbose) return;

  try {
    logger.warn?.(message, meta);
  } catch {}
}

/* -------------------------------------------------------------------------- */
/* Global IP limiter                                                          */
/* -------------------------------------------------------------------------- */

app.use((req, res, next) => {
  if (req.method === "OPTIONS") return next();
  if (isSocketIoRequest(req)) return next();
  // High per-IP ceiling first (NAT-tolerant), then the per-account bucket.
  return ipCeilingLimiter(req, res, (err) => {
    if (err) return next(err);
    return globalIpLimiter(req, res, next);
  });
});

/* -------------------------------------------------------------------------- */
/* Public read-only limiter                                                   */
/* -------------------------------------------------------------------------- */

if (config.rateLimit?.public) {
  const publicLimiter = rateLimit({
  name: "gw-public",
    windowMs: config.rateLimit.public.windowMs,
    max: config.rateLimit.public.max,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.method === "OPTIONS",
    handler: (req, res) => {
      setCorsHeaders(req, res);
      res.status(429).json({
        success: false,
        message: "Trop de requêtes (public). Réessaie dans un instant.",
      });
    },
  });

  app.use("/api/v1/public", publicLimiter);
}

/* -------------------------------------------------------------------------- */
/* Docs / health                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Documentation d'API : servie en développement/staging, mais FERMÉE en
 * production sauf opt-in explicite `DOCS_PUBLIC=true`. Voir
 * `src/utils/docsExposure.js` pour le raisonnement (audit sécurité 2026-12-23,
 * OWASP API8/API9). Quand la doc n'est pas exposée, les chemins ne sont pas
 * montés du tout : une requête reçoit un 404 propre, et leurs entrées dans
 * `OPEN_EXACT` / `OPEN_PREFIX` deviennent sans objet.
 */
const { shouldExposeDocs } = require("./utils/docsExposure");
const DOCS_EXPOSED = shouldExposeDocs(NODE_ENV, process.env.DOCS_PUBLIC);

if (DOCS_EXPOSED) {
  app.get("/openapi.json", (_req, res) => res.json(openapiSpec));

  app.use(
    "/docs",
    swaggerUi.serve,
    swaggerUi.setup(openapiSpec, {
      explorer: true,
      customSiteTitle: "PayNoval Gateway API",
    })
  );
} else {
  logger?.info?.(
    "[DOCS] Documentation d'API NON exposée (production, DOCS_PUBLIC≠true) — /docs et /openapi.json renvoient 404."
  );
}

app.get("/", (_req, res) =>
  res.json({
    status: "ok",
    service: "api-gateway",
    ts: new Date().toISOString(),
  })
);

app.get("/api/v1", (_req, res) => {
  return res.status(200).json({
    success: true,
    service: "api-gateway",
    status: "ok",
    ts: new Date().toISOString(),
  });
});

/**
 * VIVACITÉ. Toujours 200 tant que la boucle d'événements répond.
 *
 * Elle ne doit dépendre d'AUCUNE dépendance externe : répondre 503 sur une
 * panne Mongo ferait redémarrer l'instance en boucle, ce qui ne répare pas
 * Mongo. Voir `src/services/readiness.js`.
 */
app.get("/healthz", (_req, res) =>
  res.json({
    status: "ok",
    version: releaseId(),
    ts: new Date().toISOString(),
  })
);

/**
 * ⚠️ `/metrics` N'EST PAS PUBLIQUE — elle divulgue la carte du service : motifs
 * de routes internes, volumes, taux d'erreur. C'est un plan de reconnaissance.
 *
 * On réutilise `validateInternalToken`, le middleware déjà en place sur
 * `/internal/*`, plutôt que d'écrire un second contrôle : une seule
 * implémentation décide ce qu'est un appel interne valide. Il répond 401 sur
 * jeton absent ou invalide.
 */
app.get("/metrics", validateInternalToken, async (_req, res) => {
  try {
    res.set("Content-Type", metrics.contentType);
    res.set("Cache-Control", "no-store");
    return res.send(await metrics.metrics());
  } catch (err) {
    return res.status(500).send(`# collecte impossible: ${err?.message || err}\n`);
  }
});

/**
 * DISPONIBILITÉ. 503 quand une connexion critique manque ou pendant le vidage.
 *
 * ⚠️ C'est CETTE route que le répartiteur de charge doit interroger, pas
 * `/healthz`. La passerelle est ce que le mobile atteint en premier : une
 * instance dont Mongo est déconnectée doit sortir de la rotation, pas répondre
 * 500 à chaque appel.
 *
 * Le disjoncteur des fournisseurs n'y figure PAS : un fournisseur en panne ne
 * doit pas retirer la passerelle de la rotation — elle sert bien d'autres
 * routes, et toutes les instances tomberaient ensemble.
 */
app.get("/readyz", (_req, res) => {
  const state = readiness.snapshot();

  // Un répartiteur ou un CDN qui mettrait la réponse en cache continuerait de
  // croire l'instance disponible après sa chute.
  res.set("Cache-Control", "no-store");

  return res.status(state.httpStatus).json({
    ready: state.ready,
    status: state.status,
    checks: state.checks,
    ts: new Date().toISOString(),
  });
});

app.get("/status", async (_req, res) => {
  const statuses = {};

  await Promise.all(
    getAllProviders().map(async (name) => {
      const provider = getProvider(name);
      if (!provider || !provider.enabled) return;

      try {
        const health = await axios.get(
          provider.url + (provider.health || "/health"),
          {
            timeout: 3000,
          }
        );

        statuses[name] = {
          up: true,
          status: health.data?.status || "ok",
        };
      } catch (err) {
        statuses[name] = {
          up: false,
          error: err.message,
        };
      }
    })
  );

  res.json({
    gateway: "ok",
    microservices: statuses,
  });
});

/* -------------------------------------------------------------------------- */
/* Proxy backend principal                                                    */
/* -------------------------------------------------------------------------- */

const PRINCIPAL_BASE =
  config.principalUrl || process.env.PRINCIPAL_API_BASE_URL || "";

/**
 * IP CLIENTE ATTESTÉE — voir `src/utils/clientIpAttestation.js`.
 *
 * Derrière la passerelle, le principal voit l'adresse de la PASSERELLE, et
 * l'entrée la plus à gauche de `X-Forwarded-For` est écrite par le client :
 * aucune des deux ne peut servir de clé de limitation ni de preuve. La
 * passerelle — seul saut qui connaît l'adresse réelle — la transmet signée.
 */
const clientIpAttestation = require("./utils/clientIpAttestation");
/* Le secret DÉJÀ partagé avec le principal (celui de `internalProtect`). */
const CLIENT_IP_ATTESTATION_KEY = clientIpAttestation.deriveAttestationKey(
  config.principalInternalToken
);

if (!CLIENT_IP_ATTESTATION_KEY) {
  logger.warn(
    "[PROXY] IP cliente NON attestée (PRINCIPAL_INTERNAL_TOKEN absent) — conséquence : " +
      "le principal ne connaît que l'adresse de la passerelle ; ses limiteurs par IP " +
      "regroupent tous les clients."
  );
}

/**
 * Retire TOUJOURS les en-têtes d'attestation reçus du client (un client ne
 * s'atteste pas lui-même), puis pose la nôtre, liée à la requête relayée.
 */
function applyClientIpAttestation(proxyReq, req) {
  for (const name of clientIpAttestation.ATTESTATION_HEADERS) {
    try {
      proxyReq.removeHeader(name);
    } catch {}
  }

  try {
    const headers = clientIpAttestation.buildAttestationHeaders({
      key: CLIENT_IP_ATTESTATION_KEY,
      // Jamais `req.ip` ici : le relais a déjà modifié l'en-tête (`utils/clientIp.js`).
      ip: getClientIp(req),
      method: proxyReq.method || req.method,
      path: proxyReq.path,
    });

    if (!headers) return;

    for (const [name, value] of Object.entries(headers)) {
      proxyReq.setHeader(name, value);
    }
  } catch (err) {
    // Not fatal for the request, but never silent: the principal will fall
    // back to the gateway address for this call.
    // `reason`, not `message`: winston would replace the log line with it, and
    // this warning used to read as an anonymous header error.
    logger.warn("[PROXY] attestation d'IP non posée", { reason: err?.message });
  }
}

/**
 * Chemins du backend principal qui attendent le jeton interne du gateway.
 * Liste FERMÉE : voir l'explication au point d'injection (`onProxyReq`).
 */
const PRINCIPAL_INTERNAL_TOKEN_PREFIXES = ["/api/v1/fx"];

function needsPrincipalInternalToken(req) {
  const path = String(req?.originalUrl || req?.url || "").split("?")[0];
  return PRINCIPAL_INTERNAL_TOKEN_PREFIXES.some(
    (p) => path === p || path.startsWith(`${p}/`)
  );
}

const PRINCIPAL_PREFIXES = [
  "/api/v1/auth",
  "/api/v1/users",
  "/api/v1/balance",
  "/api/v1/cagnottes",
  "/api/v1/vaults",
  "/api/v1/notifications",
  "/api/v1/cards",
  "/api/v1/bank-accounts",
  "/api/v1/mobiles",
  "/api/v1/paynovals",
  "/api/v1/chat",
  "/api/v1/devices",
  "/api/v1/verification",
  "/api/v1/kyc",
  // KYC Sumsub (2026-12-15) : jeton du SDK et statut (JWT), rappel signé (ouvert).
  "/api/v1/sumsub",
  "/api/v1/legal",
  "/api/v1/demo-invitations",
  "/api/v1/badges",
  "/api/v1/upload",
  "/api/v1/rates",

  /**
   * IMPORTANT :
   * Toutes les routes admin non natives Gateway vont vers le backend principal.
   * Les routes natives Gateway comme /api/v1/admin/compliance doivent être montées
   * avant le proxy final.
   */
  "/api/v1/admin",

  "/api/v1/feedback",
  "/api/v1/contact",
  "/api/v1/reports",
  "/api/v1/jobs",
  "/api/v1/support",
  "/api/v1/tools",
  "/api/v1/moderation",
  "/api/v1/announcements",
  "/api/v1/app-version",
  "/api/v1/app",
  "/api/v1/status",
  "/api/v1/referrals",

  /**
   * ⚠️ `/api/v1/internal/referral` et `/api/v1/internal/referrals` ONT ÉTÉ
   * RETIRÉS DE CETTE LISTE — ne pas les remettre.
   *
   * Ces endpoints évaluent l'éligibilité d'un bonus et déclenchent un versement.
   * Les proxifier ici les rendait joignables depuis Internet : ils figuraient de
   * surcroît dans `OPEN_PREFIX`, donc sans aucune authentification au niveau du
   * gateway, protégés par le seul secret partagé du backend principal — lequel
   * laissait passer les requêtes lorsque sa variable d'environnement était
   * absente.
   *
   * Le parrainage est un échange strictement service-à-service : Tx-Core appelle
   * le backend principal directement, sur le réseau privé. Rien ne doit
   * l'atteindre par la porte publique. Toute requête publique vers ces chemins
   * tombe désormais sur le 404 final, ce qui est le comportement voulu.
   */

  "/api/v1/fx",
  "/api/v1/analytics",

  /**
   * Supervision. Deux surfaces sous ce préfixe, et elles n'ont pas le même
   * régime :
   *
   *   · `/api/v1/monitoring/client-events` — INGESTION, ouverte (voir
   *     `OPEN_EXACT` plus bas). Appelée par un téléphone ou un navigateur qui
   *     n'a parfois aucun jeton à présenter, parce que la panne s'est produite
   *     AVANT la connexion ;
   *   · tout le reste — LECTURE, réservée au staff. Elle vit sous
   *     `/api/v1/admin/monitoring`, donc sous le préfixe `admin`, et hérite de
   *     ses gardes. Rien de lisible n'est exposé ici.
   */
  "/api/v1/monitoring",
];

function makePrincipalProxy() {
  if (!PRINCIPAL_BASE) {
    logWarnInNonProd(
      "[PROXY] PRINCIPAL_BASE missing -> principal routes disabled"
    );
    return null;
  }

  const isHttp = /^http:\/\//i.test(PRINCIPAL_BASE);

  return createProxyMiddleware({
    target: PRINCIPAL_BASE,
    changeOrigin: true,
    xfwd: true,
    ws: true,
    logLevel: IS_PRODUCTION ? "silent" : "debug",
    proxyTimeout: 30000,
    timeout: 30000,
    secure: !isHttp,
    selfHandleResponse: true,

    pathRewrite: (pathReq) => {
      if (pathReq.startsWith("/api/v1/analytics")) {
        return pathReq.replace(/^\/api\/v1\/analytics/, "/analytics");
      }

      return pathReq;
    },

    onProxyReq: (proxyReq, req, res) => {
      if (res?.headersSent || res?.writableEnded) return;

      applyClientIpAttestation(proxyReq, req);

      const requestId = req.headers["x-request-id"];

      if (requestId) {
        try {
          proxyReq.setHeader("X-Request-Id", requestId);
        } catch {}
      }

      if (req.headers.authorization) {
        try {
          proxyReq.setHeader("Authorization", req.headers.authorization);
        } catch {}
      }

      if (req.headers["idempotency-key"]) {
        try {
          proxyReq.setHeader("idempotency-key", req.headers["idempotency-key"]);
        } catch {}
      }

      if (req.headers["x-idempotency-key"]) {
        try {
          proxyReq.setHeader(
            "x-idempotency-key",
            req.headers["x-idempotency-key"]
          );
        } catch {}
      }

      if (req.headers["x-analytics-key"]) {
        try {
          proxyReq.setHeader("x-analytics-key", req.headers["x-analytics-key"]);
        } catch {}
      }

      if (req.headers["x-visitor-id"]) {
        try {
          proxyReq.setHeader("x-visitor-id", req.headers["x-visitor-id"]);
        } catch {}
      }

      if (req.headers["x-session-id"]) {
        try {
          proxyReq.setHeader("x-session-id", req.headers["x-session-id"]);
        } catch {}
      }

      /**
       * ⚠️ LE JETON INTERNE N'EST PLUS AJOUTÉ À TOUT (2026-09-17).
       *
       * Il était posé sur CHAQUE requête publique relayée. Le backend principal
       * traite `x-internal-token` comme une authentification de SERVICE : toute
       * route du principal protégée par ce seul jeton et située sous un préfixe
       * relayé devenait donc atteignable par n'importe quel appelant du
       * gateway — le gateway prêtait son identité. C'est le « député confus »,
       * et il ne demande aucune faute du principal pour se produire : il suffit
       * qu'une route interne soit ajoutée sous un préfixe déjà relayé.
       *
       * Une seule famille de routes en dépend réellement aujourd'hui :
       * `/api/v1/fx` (`routes/fxRoutes.js`, `internalProtect`). Le jeton n'est
       * donc plus posé que là. Pour signer une route « service à service » de
       * plus, l'ajouter ICI, explicitement — jamais élargir au tout-venant.
       *
       * `x-forwarded-service`, lui, reste sur toutes les requêtes : il DIT d'où
       * vient l'appel, il n'autorise rien.
       */
      if (config.principalInternalToken && needsPrincipalInternalToken(req)) {
        try {
          proxyReq.setHeader(
            "x-internal-token",
            String(config.principalInternalToken)
          );
        } catch {}
      }

      try {
        proxyReq.setHeader("x-forwarded-service", "api-gateway");
      } catch {}

      /**
       * ⚠️ TOUJOURS EN DERNIER. `fixRequestBody` écrit le corps, ce qui envoie
       * les en-têtes : tout `setHeader` placé après lève
       * ERR_HTTP_HEADERS_SENT. Sur chaque POST, l'attestation d'IP n'était donc
       * jamais posée et le principal voyait l'adresse de la passerelle à la
       * place du visiteur (2026-10-30).
       */
      try {
        writeProxyBody(proxyReq, req, { fixRequestBody });
      } catch {}
    },

    onProxyRes: responseInterceptor(
      async (responseBuffer, proxyRes, req, res) => {
        const status = proxyRes.statusCode || 502;
        const contentType = String(proxyRes.headers["content-type"] || "");

        if (status === 429 && contentType.includes("text/html")) {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          return JSON.stringify({
            success: false,
            error: "UPSTREAM_RATE_LIMITED",
            message:
              "Le service principal a rejeté la requête (429). Cause probable : protection/anti-bot sur l'URL publique. Solution : utiliser l'Internal URL Render pour PRINCIPAL_URL.",
            path: req.originalUrl,
          });
        }

        if (status === 403 && contentType.includes("text/html")) {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          return JSON.stringify({
            success: false,
            error: "UPSTREAM_FORBIDDEN",
            message:
              "Le service principal a renvoyé un challenge/protection (403). Utilise l'Internal URL Render pour PRINCIPAL_URL.",
            path: req.originalUrl,
          });
        }

        return responseBuffer;
      }
    ),

    onError: (err, req, res) => {
      logErrorInNonProd("[PROXY principal] error", {
        message: err.message,
        path: req.originalUrl,
      });

      if (!res.headersSent) {
        setCorsHeaders(req, res);
        res.status(502).json({
          success: false,
          error: "Principal upstream unavailable",
        });
      }
    },
  });
}

function makePrincipalSocketProxy() {
  if (!PRINCIPAL_BASE) {
    logWarnInNonProd(
      "[SOCKET PROXY] PRINCIPAL_BASE missing -> socket proxy disabled"
    );
    return null;
  }

  const isHttp = /^http:\/\//i.test(PRINCIPAL_BASE);

  return createProxyMiddleware({
    target: PRINCIPAL_BASE,
    changeOrigin: true,
    xfwd: true,
    ws: true,
    secure: !isHttp,
    logLevel: IS_PRODUCTION ? "silent" : "debug",
    proxyTimeout: 30000,
    timeout: 30000,

    onProxyReqWs: (proxyReq, req) => {
      applyClientIpAttestation(proxyReq, req);

      try {
        const requestId = req.headers["x-request-id"];
        if (requestId) proxyReq.setHeader("X-Request-Id", requestId);

        /**
         * Pas de jeton interne sur la poignée de main WebSocket : le socket du
         * principal s'authentifie par JWT (`socket.js`) et ne lit jamais cet
         * en-tête. Le poser ne servait à rien et étendait sa surface.
         */
        proxyReq.setHeader("x-forwarded-service", "api-gateway");
      } catch {}
    },

    onError: (err, req, res) => {
      logErrorInNonProd("[SOCKET PROXY] error", {
        message: err.message,
        path: req.originalUrl,
      });

      if (res && !res.headersSent) {
        setCorsHeaders(req, res);
        res.status(502).json({
          success: false,
          error: "Principal socket upstream unavailable",
        });
      }
    },
  });
}

const principalProxy = makePrincipalProxy();
const principalSocketProxy = makePrincipalSocketProxy();

if (principalSocketProxy) {
  app.use("/socket.io", principalSocketProxy);
}

/* -------------------------------------------------------------------------- */
/* Auth global                                                                */
/* -------------------------------------------------------------------------- */

/**
 * BARRIÈRE D'AUTHENTIFICATION — ALLOWLIST EN REFUS PAR DÉFAUT
 * -----------------------------------------------------------------------------
 * ⚠️ CORRECTIF DE SÉCURITÉ. L'ancienne liste mélangeait deux natures de règles
 * dans un seul tableau évalué en « préfixe » :
 *
 *     const openEndpoints = ["/", "/api/v1", "/api/v1/auth", …];
 *     req.path === e || req.path.startsWith(e + "/")
 *
 * L'entrée "/api/v1" faisait donc passer TOUT chemin commençant par "/api/v1/"
 * — soit la totalité de l'API, y compris /api/v1/admin et /api/v1/users. La
 * barrière documentée ne filtrait plus rien. Aucune porte n'était réellement
 * ouverte (chaque routeur natif réapplique son propre garde, et le proxy fait
 * réauthentifier le backend principal), mais la défense en profondeur était
 * réduite à une seule couche : la prochaine route native qui aurait oublié son
 * garde aurait été publiquement accessible.
 *
 * Les deux natures sont désormais séparées :
 *   - OPEN_EXACT  : ouvert pour CE chemin seulement (racines d'information).
 *   - OPEN_PREFIX : ouvert pour ce chemin et tout son sous-arbre.
 */
const OPEN_EXACT = [
  "/",
  "/api/v1",
  "/healthz",
  "/status",
  "/openapi.json",

  /**
   * Appelés par l'app mobile AVANT toute connexion, via l'instance `publicApi`
   * qui n'attache jamais de jeton (aucun intercepteur d'authentification).
   *
   * Volontairement en EXACT et non en préfixe : `/api/v1/announcements/:id/seen`
   * reste protégé.
   *
   * `/api/v1/users/avatar-by-email` y a figuré brièvement, le temps de
   * constater que ses deux écrans appelants sont post-connexion. Le client
   * envoie désormais son jeton et la route est passée derrière `protect` côté
   * backend : elle n'a plus rien à faire ici.
   */
  "/api/v1/announcements",

  /**
   * Rappel KYC de Sumsub (2026-12-15) : appelé par Sumsub, qui ne porte aucun
   * jeton. Il s'authentifie par sa SIGNATURE, vérifiée par le backend sur le
   * corps brut (relecture de l'état chez Sumsub ensuite). EXACT : le jeton du
   * SDK et le statut (`/api/v1/sumsub/*`) restent derrière la barrière.
   */
  "/api/v1/sumsub/webhook",

  /**
   * Porte de mise à jour applicative. Interrogée AVANT la connexion, et c'est
   * tout son intérêt : une version périmée doit être signalée même à quelqu'un
   * qui n'arrive plus à se connecter avec elle. Ne divulgue rien — versions
   * minimales et liens de store sont des informations publiques.
   *
   * En EXACT : seul `/check` est ouvert, le reste du préfixe reste protégé.
   */
  "/api/v1/app-version/check",

  /**
   * Centre de contrôle de service (2026-10-17) — état lu par l'app AVANT la
   * connexion (écran de maintenance, mise à jour) et par la page de statut
   * publique. Ne divulgue rien d'interne : ni motif, ni administrateur, ni
   * infrastructure. En EXACT : `/api/v1/app/*` et `/api/v1/status/*` restent
   * protégés. Contrat : docs/architecture/service-control.md §10.
   */
  "/api/v1/app/status",
  "/api/v1/status/public",

  /**
   * Abonnement e-mail à la page de statut (2026-10-20) — un visiteur sans
   * compte. Double confirmation et désinscription par lien signé côté backend
   * (services/statusSubscriptions/policy.js). En EXACT, comme le reste de
   * `/api/v1/status`.
   */
  "/api/v1/status/subscribe",
  "/api/v1/status/subscribe/confirm",
  "/api/v1/status/unsubscribe",

  /**
   * Collecte analytique du site public. Appelée par le navigateur d'un visiteur
   * anonyme, qui n'a par définition aucun jeton à présenter.
   *
   * En EXACT, et c'est tout l'objet du changement : le préfixe entier était
   * ouvert auparavant, ce qui rendait publiques les LECTURES d'audience
   * (`/overview`, `/geography`, …). Seule l'écriture l'est désormais.
   *
   * Elle n'est pas sans défense pour autant : limitation de débit sur la route,
   * liste blanche de `siteId` et clé de collecte optionnelle
   * (`ANALYTICS_REQUIRE_KEY`) sont appliquées côté backend principal.
   */
  "/api/v1/analytics/collect",

  /**
   * Ingestion des événements de supervision du mobile et du back-office.
   *
   * ⚠️ OUVERTE DÉLIBÉRÉMENT, et la raison est la même que pour la collecte
   * analytique : l'appelant n'a parfois aucun jeton à présenter. Mieux — les
   * pannes les plus graves se produisent AVANT la connexion : un écran de
   * connexion qui plante, une inscription qui échoue, une application qui ne
   * démarre pas. Exiger un jeton reviendrait à ne jamais voir précisément
   * ces pannes-là, celles qui empêchent d'obtenir un jeton.
   *
   * ⚠️ EN EXACT, PAS EN PRÉFIXE. C'est la leçon tirée juste au-dessus pour
   * `/api/v1/analytics` : ouvrir le préfixe entier aurait rendu publiques les
   * futures routes de LECTURE qu'on ajouterait sous `/monitoring`. Seule
   * l'écriture est ouverte, et elle le reste même si le sous-arbre grandit.
   *
   * Elle n'est pas sans défense : limitation de débit partagée (Redis), liste
   * blanche d'entrée stricte, corps borné à 50 événements et écriture non
   * bloquante — tout cela côté backend principal
   * (`routes/monitoringClientRoutes.js`).
   */
  "/api/v1/monitoring/client-events",

  /**
   * Formulaire de contact du site public. Envoyé par un visiteur anonyme, qui
   * n'a par définition aucun jeton à présenter.
   *
   * En EXACT, et c'est le changement : le préfixe entier était ouvert, donc
   * `GET /api/v1/contact` et `GET /api/v1/contact/:id` l'étaient aussi. Ces
   * deux routes servent les tickets d'un utilisateur — elles exigent désormais
   * `protect` côté backend, et n'ont plus rien à faire dans une liste
   * d'ouverture.
   *
   * Seule la création est publique. Elle est limitée en débit sur la route
   * (5 envois par quart d'heure et par adresse), ce qui compte pour un endpoint
   * qui déclenche deux e-mails à chaque appel.
   */
  "/api/v1/contact",

  /**
   * Barème de parrainage, pour la page publique du site.
   *
   * Cette page affichait le barème EN DUR dans ses fichiers de langue. Deux
   * copies d'un engagement financier finissent toujours par diverger : elle
   * promettait la région du parrain quand le moteur applique celle du filleul,
   * annonçait un parrainage « illimité » face à un plafond de 20 par an, et
   * taisait le minimum par transaction comme la liste fermée de pays. Un
   * visiteur lisait un contrat que le système n'applique pas.
   *
   * La route ne rend que le barème en vigueur — aucune donnée personnelle, rien
   * qu'un engagement commercial déjà public par nature.
   *
   * ⚠️ EN EXACT, et c'est essentiel : `/api/v1/referrals` en préfixe ouvrirait
   * `/me`, `/history`, `/rewards` et `/bonus`, qui servent les récompenses
   * NOMINATIVES d'un utilisateur. Ne jamais transformer cette entrée en
   * préfixe.
   */
  "/api/v1/referrals/program",

  /**
   * Conditions d'utilisation en vigueur — lues AVANT l'inscription (écran
   * public de l'app). Texte public par nature, aucune donnée personnelle.
   *
   * ⚠️ EN EXACT : `/api/v1/legal/terms/accept` enregistre une preuve
   * NOMINATIVE et exige un jeton. Ne jamais ouvrir `/api/v1/legal` en préfixe.
   */
  "/api/v1/legal/terms/current",
];

const OPEN_PREFIX = [
  "/docs",
  "/socket.io",

  "/api/v1/auth",
  "/api/v1/verification",
  "/api/v1/public",

  "/api/v1/fees/simulate",
  "/api/v1/commissions/simulate",
  "/api/v1/exchange-rates/rate",
  "/api/v1/pricing",

  "/internal/transactions",

  /**
   * Restreint depuis `/api/v1/internal`, qui ouvrait TOUT l'espace interne.
   * Seules les deux routes natives du gateway (`/transactions/notify` et
   * `/transactions/log`) ont besoin d'être joignables ici, et elles portent
   * chacune `validateInternalToken`. Élargir ce préfixe rouvrirait la porte au
   * parrainage et à tout endpoint interne ajouté plus tard.
   */
  "/api/v1/internal/transactions",
  "/api/v1/transactions/internal",

  "/api/v1/jobs",
  "/api/v1/reports",
  "/api/v1/feedback/threads",
  "/api/v1/provider-webhooks",

  /**
   * Page 3-D Secure de TEST du mode simulation : ouverte dans le navigateur
   * intégré, qui n'a pas de JWT. Le jeton à usage unique de l'URL (haché et
   * vérifié par Tx-Core, 15 min) est l'autorisation. Seul ce sous-arbre est
   * ouvert : le reste de `/api/v1/sandbox` exige le JWT.
   */
  "/api/v1/sandbox/3ds",

  /**
   * Invitation à un accès démo : la personne n'a pas encore de compte. Le jeton
   * à usage unique de l'URL (haché, à durée limitée) est l'autorisation.
   */
  "/api/v1/demo-invitations",

  /**
   * Réclamation d'un transfert par son destinataire (2026-11-04) : il n'a pas
   * de compte. Le jeton à usage unique du lien reçu par SMS est l'autorisation,
   * avec le code SMS et la réponse de sécurité ; Tx-Core vérifie tout.
   */
  "/api/v1/transfer-claims",

  /**
   * Paiement d'un INVITÉ à une cagnotte (`routes/payment.js`) : le contributeur
   * n'a pas de compte, il ne peut présenter aucun jeton. Absent de cette liste
   * jusqu'au 2026-12-14 — il ne passait qu'en mode observation, et
   * `AUTH_BARRIER_STRICT=true` aurait refusé TOUT paiement invité. Sous-arbre
   * entier : `POST /` (encaissement) et `/collections/:reference/payer-code(-resend)`
   * (code du payeur). Chaque route y porte son limiteur public et sa liste fermée ;
   * Tx-Core n'accepte ces appels qu'avec le jeton interne de la passerelle.
   */
  "/api/v1/pay",

  /**
   * ⚠️ `/api/v1/analytics` figurait ici, en PRÉFIXE.
   *
   * Tout le sous-arbre était donc réputé public — y compris les lectures
   * `/overview`, `/geography`, `/top-pages` et `/locales`, qui exposent
   * l'audience du site : fréquentation, pays d'origine, pages les plus
   * consultées. Le routeur backend ne posait lui non plus aucun garde. La
   * combinaison rendait ces chiffres lisibles par quiconque connaissait l'URL.
   *
   * Seule la collecte a besoin d'être ouverte : elle est appelée par le
   * navigateur d'un visiteur anonyme, qui ne peut présenter aucun jeton. Elle
   * passe donc en EXACT ci-dessus, et les lectures repassent derrière la
   * barrière d'authentification. Côté backend, `routes/analytics.routes.js`
   * exige désormais un rôle `admin` ou `superadmin` sur ces mêmes lectures.
   */
];

/** Conservé pour compatibilité de lecture : plus aucun code ne doit s'en servir. */
const openEndpoints = [...OPEN_EXACT, ...OPEN_PREFIX];

/**
 * Lectures publiques à identifiant (2026-12-30) : la photo d'un compte est chargée par une balise
 * `<img>`, et une annonce s'affiche avant la connexion. Méthode et forme exactes, rien d'autre.
 */
const OPEN_PATTERNS = [
  { method: "GET", path: /^\/api\/v1\/users\/[0-9a-f]{24}\/avatar$/i },
  { method: "GET", path: /^\/api\/v1\/announcements\/[0-9a-f]{24}$/i },
  { method: "POST", path: /^\/api\/v1\/announcements\/[0-9a-f]{24}\/track$/i },
];

/** `..`, même encodé : un relais peut le résoudre vers une route protégée. */
const DOT_SEGMENT = /(^|\/|%2f)(\.|%2e){1,2}(\/|%2f|$)/i;

function isOpenRequest({ method, path }) {
  if (DOT_SEGMENT.test(path)) return false;
  if (OPEN_EXACT.includes(path)) return true;
  if (OPEN_PREFIX.some((e) => path === e || path.startsWith(e + "/"))) return true;
  return OPEN_PATTERNS.some((e) => e.method === method && e.path.test(path));
}

/**
 * FERMÉE PAR DÉFAUT (2026-12-30) : hors des listes ci-dessus, une requête sans jeton valable est
 * refusée ici, et chaque service revérifie derrière. Une route oubliée échoue fermée.
 *
 * `AUTH_BARRIER_STRICT=false` rouvre l'observation (rien n'est refusé, tout est journalisé) sans
 * redéployer : secours si un parcours public manquait à la liste. Toute autre valeur ferme.
 */
const AUTH_BARRIER_STRICT =
  String(process.env.AUTH_BARRIER_STRICT || "").trim().toLowerCase() !== "false";

if (!AUTH_BARRIER_STRICT) {
  logger.warn(
    "[AUTH-BARRIER] OUVERTE (AUTH_BARRIER_STRICT=false) : une route /api/v1 oubliée passe sans jeton. " +
      "Retirer la variable pour refermer."
  );
}

/**
 * Le mode observation ne doit journaliser QUE ce qui casserait réellement.
 *
 * ⚠️ Première version défectueuse : elle journalisait tout chemin hors
 * allowlist, y compris les requêtes porteuses d'un jeton valide — soit la
 * quasi-totalité du trafic de l'application. Des milliers de lignes indiquant
 * « sera protégé », qu'on lit naturellement comme « sera bloqué », alors que ces
 * requêtes passeraient sans encombre. Du bruit à la place du signal, et un
 * inventaire impossible à établir.
 *
 * Ce qui casserait en mode strict, c'est une requête SANS aucun identifiant
 * exploitable. C'est cela, et cela seul, qu'on veut voir.
 */
function hasUsableCredential(req) {
  const auth = String(req.headers.authorization || "");

  if (/^bearer\s+\S+/i.test(auth)) return true;
  if (req.headers["x-internal-token"]) return true;

  // Requête publique signée en HMAC (voir requirePublicSignature).
  if (req.headers["x-signature"] && req.headers["x-ts"]) return true;

  return false;
}

app.use((req, res, next) => {
  if (isOpenRequest(req)) return next();

  if (!AUTH_BARRIER_STRICT) {
    // L'ancienne évaluation laissait tout /api/v1/* passer : on ne change pas
    // le comportement, on l'observe.
    const wasOpenBefore = req.path.startsWith("/api/v1/");

    if (wasOpenBefore) {
      if (!hasUsableCredential(req)) {
        logger.warn(
          `[AUTH-BARRIER][WOULD-BLOCK] ${req.method} ${req.path} — sans identifiant, ` +
            `cette requête serait REFUSÉE barrière fermée`
        );
      }

      return next();
    }
  }

  return authMiddleware(req, res, next);
});

/* -------------------------------------------------------------------------- */
/* Public cagnotte reads — unsigned, exact paths (see publicCagnotteRead.js)  */
/* -------------------------------------------------------------------------- */

const publicCagnotteLimiter = rateLimit({
  name: "gw-public-cagnotte",
  ...publicCagnotteLimits(config.rateLimit?.publicCagnotte),
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    setCorsHeaders(req, res);
    res.status(429).json({
      success: false,
      code: "RATE_LIMITED",
      message: "Trop de requêtes. Réessaie dans un instant.",
    });
  },
});

app.use(
  "/api/v1/public",
  makePublicCagnotteRead({
    proxy: principalProxy,
    limiter: publicCagnotteLimiter,
    setCors: setCorsHeaders,
  })
);

/**
 * Désinscription des e-mails marketing (2026-10-20) : le lien de chaque e-mail
 * et le POST « un clic » de Gmail / Yahoo ne peuvent pas signer. Chemin exact,
 * limite dédiée, AVANT la vérification de signature
 * (src/middlewares/publicEmailUnsubscribe.js).
 */
const publicEmailUnsubscribeLimiter = rateLimit({
  name: "gw-public-email-unsubscribe",
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    setCorsHeaders(req, res);
    res.status(429).json({
      success: false,
      code: "RATE_LIMITED",
      message: "Trop de requêtes. Réessaie dans un instant.",
    });
  },
});

app.use(
  "/api/v1/public",
  makePublicEmailUnsubscribe({
    proxy: principalProxy,
    limiter: publicEmailUnsubscribeLimiter,
    setCors: setCorsHeaders,
  })
);

/* -------------------------------------------------------------------------- */
/* Public signed routes                                                       */
/* -------------------------------------------------------------------------- */

app.use("/api/v1/public", (req, res, next) => {
  const openPublicFx = req.path === "/fx/latest" || req.path === "/fx/history";

  if (openPublicFx) {
    return next();
  }

  if (!config.publicReadonlySecret) {
    return res.status(503).json({
      success: false,
      message:
        "Public read-only is not configured (missing PUBLIC_READONLY_HMAC_SECRET).",
    });
  }

  return requirePublicSignature(req, res, next);
});

app.use("/api/v1/public", publicRoutes);

/* -------------------------------------------------------------------------- */
/* Post-auth middleware                                                       */
/* -------------------------------------------------------------------------- */

app.use(auditHeaders);

app.use("/api/v1/users/me", (req, res, next) => {
  if (isPrivilegedRole(req)) return next();
  return meLimiter(req, res, next);
});

app.use((req, res, next) => {
  if (isSocketIoRequest(req)) return next();
  if (isPrivilegedRole(req)) return next();

  if (
    req.path === "/api/v1/provider-webhooks" ||
    req.path.startsWith("/api/v1/provider-webhooks/")
  ) {
    return next();
  }

  return userLimiter(req, res, next);
});

/* -------------------------------------------------------------------------- */
/* ⚠️ LA PORTE « MONGO REQUIS » A ÉTÉ RETIRÉE — 2026-09-10                     */
/* -------------------------------------------------------------------------- */
/*
 * Huit préfixes refusaient en 500 tant que `mongoose.connection.readyState`
 * valait autre chose que 1 :
 *
 *     /api/v1/aml            /api/v1/pricing
 *     /api/v1/fees           /api/v1/fx-rules
 *     /api/v1/commissions    /api/v1/pricing-rules
 *     /api/v1/exchange-rates /api/v1/pricing-change-requests
 *
 * Cette porte a été juste : ces routes lisaient la base de la passerelle. Elles
 * sont TOUTES devenues de purs relais vers Tx-Core — l'AML y a été fusionnée,
 * puis le domaine des prix y a été déplacé. Aucune ne touche plus une base
 * d'ici, et la passerelle n'en ouvre plus (`src/server.js`).
 *
 * Conservée, elle aurait produit exactement l'inverse de son intention : un
 * refus systématique en 500 de la tarification, faute d'une connexion que plus
 * personne n'ouvre. Une garde dont la condition n'est plus mesurée ne protège
 * pas — elle bloque.
 *
 * Verrouillé par `test/security/gatewayIsStateless.test.js`.
 */

/* -------------------------------------------------------------------------- */
/* Native gateway routes                                                      */
/* -------------------------------------------------------------------------- */

app.use("/api/v1/provider-webhooks", providerWebhooksRoutes);

app.use("/api/v1/pay", paymentRoutes);
app.use("/internal/transactions", internalTransactionsRouter);
app.use("/api/v1/internal", internalRoutes);
app.use("/api/v1/transactions", userTransactionRoutes);

/**
 * Mode simulation (2026-10-06) — outils du compte sandbox (JWT) et page 3DS
 * de test (publique, jeton à usage unique). Relayés à Tx-Core, qui décide.
 */
app.use("/api/v1/sandbox", require("../routes/sandbox"));

/** Réclamation d'un transfert par son destinataire — relayée à Tx-Core (2026-11-04). */
app.use("/api/v1/transfer-claims", require("../routes/transferClaims"));

/**
 * Nom du titulaire d'un numéro, vérifié chez l'opérateur et montré MASQUÉ à
 * l'expéditeur avant l'envoi (2026-12-12) — relayé à Tx-Core, qui décide.
 * JWT OBLIGATOIRE : absent de `OPEN_PREFIX` et d'`OPEN_EXACT`. Plafond de bord
 * par compte (`gw-payout-recipient-verify`).
 */
app.use("/api/v1/payout-recipients", require("../routes/payoutRecipients"));

/**
 * IMPORTANT :
 * Ancienne route native supprimée :
 *
 * const transactionRoutes = require("../routes/admin/transactions.admin.routes");
 * app.use("/api/v1/admin/transactions", adminTransactionsLimiter, transactionRoutes);
 *
 * Maintenant, /api/v1/admin/transactions part vers le backend principal.
 * On garde seulement le limiter, puis on laisse la requête continuer jusqu’au proxy final.
 */
app.use("/api/v1/admin/transactions", adminTransactionsLimiter);

/**
 * Ajustements manuels de solde — crédit / débit d'un compte client décidé au
 * back-office.
 *
 * Comme `/api/v1/admin/transactions`, la route n'est PAS native : seul le
 * limiteur est appliqué ici, puis la requête poursuit jusqu'au proxy final vers
 * le backend principal, qui détient la double validation demandeur ≠ valideur.
 *
 * Ce montage doit rester AVANT le proxy `/api/v1/admin`, sinon le limiteur ne
 * s'applique jamais : le proxy absorberait la requête en amont.
 *
 * Endpoints (portés par le principal) :
 *   GET  /api/v1/admin/adjustments            — file des demandes
 *   POST /api/v1/admin/adjustments            — créer une demande
 *   POST /api/v1/admin/adjustments/:id/approve
 *   POST /api/v1/admin/adjustments/:id/reject
 */
app.use("/api/v1/admin/adjustments", adminAdjustmentsLimiter);

/**
 * Conformité transactions :
 * Cette route doit rester AVANT le proxy final /api/v1/admin,
 * sinon elle sera envoyée au backend principal.
 *
 * Endpoint :
 * GET /api/v1/admin/compliance/transactions
 */
app.use(
  "/api/v1/admin/compliance",
  adminTransactionsLimiter,
  adminComplianceRoutes
);

app.use("/api/v1/aml", amlRoutes);
app.use("/api/v1/fees", feesRoutes);

/**
 * ⚠️ CE MONTAGE MANQUAIT — ET C'EST TOUT LE DÉFAUT.
 *
 * `routes/phoneVerificationRoutes.js` existait, avec 353 lignes de contrôleur
 * natif derrière lui, et n'était référencé par AUCUN fichier. Le préfixe était
 * également absent de `PRINCIPAL_PREFIXES`. Les trois appels que
 * l'application mobile fait déjà (`tools/api.js`) rendaient donc 404, et un
 * dépôt vers un numéro tiers ne pouvait jamais être débloqué.
 *
 * Le routeur est désormais un RELAIS vers Tx-Core, qui détient la décision et
 * le registre. Le bord ne garde que ce qui lui revient : authentifier, puis
 * transmettre.
 */
app.use("/api/v1/phone-verification", phoneVerificationRoutes);
/**
 * `/api/v1/exchange-rates/rate` est PUBLIC (page des taux du site) et n'avait
 * que le limiteur global par IP. Chaque paire inconnue déclenchait un appel au
 * fournisseur de change côté Tx-Core : faire défiler les paires épuisait son
 * quota, et le refroidissement qui s'ensuit fait échouer les DEVIS des vraies
 * transactions. Tx-Core met désormais la table en cache (un appel par période) ;
 * ce limiteur dédié borne en plus le volume au bord (2026-09-16).
 */
const exchangeRateLimiter = rateLimit({
  name: "gw-exchange-rate",
  windowMs: 60 * 1000,
  max: Number(process.env.EXCHANGE_RATE_RATE_LIMIT || 120),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === "OPTIONS",
  handler: (req, res) => {
    setCorsHeaders(req, res);
    res.status(429).json({
      success: false,
      message: "Trop de consultations de taux. Réessayez dans une minute.",
    });
  },
});

app.use("/api/v1/exchange-rates", exchangeRateLimiter);
app.use("/api/v1/exchange-rates", exchangeRateRoutes);

/**
 * /api/v1/pricing est ouvert sans JWT : le simulateur public en dépend. Il
 * reste donc borné par un limiteur qui lui est propre, dimensionné pour un
 * usage de simulateur et non de boucle automatisée.
 *
 * Chaque devis déclenche une lecture des règles (servie par le cache) et, si le
 * corridor n'est pas en PASS_THROUGH figé, un appel FX externe.
 */
const pricingQuoteLimiter = rateLimit({
  name: "gw-pricing-quote",
  windowMs: 60 * 1000,
  max: Number(process.env.PRICING_QUOTE_RATE_LIMIT || 60),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === "OPTIONS",
  handler: (req, res) => {
    setCorsHeaders(req, res);
    res.status(429).json({
      success: false,
      message: "Trop de simulations tarifaires. Réessayez dans une minute.",
    });
  },
});

app.use("/api/v1/pricing", pricingQuoteLimiter);
app.use("/api/v1/pricing", pricingRoutes);
app.use("/api/v1/fx-rules", fxRulesRoutes);
app.use("/api/v1/pricing-rules", pricingRulesRoutes);
app.use("/api/v1/pricing-change-requests", pricingChangeRequestsRoutes);

/**
 * Plafonds (2026-10-17) — relais purs vers Tx-Core : le client lit ses
 * plafonds, le back-office gouverne la politique (quatre yeux côté Tx-Core).
 */
app.use("/api/v1/limits", limitsRoutes);
app.use("/api/v1/promotions", promotionsRoutes);
app.use("/api/v1/limit-policies", limitPoliciesRoutes);

/**
 * Surfaces PROXIFIÉES sensibles : le gateway les transmet au backend principal
 * sans les faire passer par `requireTransactionEligibility`, monté uniquement
 * sur les routes de transaction natives.
 *
 * Le garde s'applique donc ici, avant le proxy final. Le backend principal
 * refait le même contrôle : c'est une défense en profondeur, pas un doublon
 * inutile — la règle vaut aussi bien pour le web que pour l'application mobile,
 * puisque les deux passent par ce gateway.
 */
app.use(
  "/api/v1/cagnottes",
  requireNotRestricted({
    methods: ["POST"],
    /**
     * Chemins bloqués, et EUX SEULS. Ce qui envoie de l'argent à un autre
     * utilisateur PayNoval, ou crée une collecte :
     *   POST /                                → création
     *   POST /:id/join                        → participation (porte un montant)
     *   POST /:id/participations/paynoval     → participation sur solde PayNoval
     *
     * Restent ouverts, volontairement :
     *   POST /:id/close                       → un compte restreint doit pouvoir
     *                                           liquider sa propre cagnotte
     *   POST /:id/subscribe                   → simple abonnement, aucun argent
     *   POST /:id/external-payment-callback   → webhook provider, authentifié par
     *                                           token gateway et sans req.user
     */
    paths: [
      /^\/$/,
      /^\/[^/]+\/join$/,
      /^\/[^/]+\/participations\/paynoval$/,
      // Le devis prépare un débit : même refus qu'à la confirmation (2026-09-10).
      /^\/[^/]+\/participations\/quote$/,
    ],
  })
);

/* -------------------------------------------------------------------------- */
/* Final proxy to principal backend                                           */
/* -------------------------------------------------------------------------- */

if (principalProxy) {
  const uniquePrefixes = Array.from(new Set(PRINCIPAL_PREFIXES));

  uniquePrefixes.forEach((prefix) => {
    app.use(prefix, principalProxy);
  });
}

/* -------------------------------------------------------------------------- */
/* 404                                                                        */
/* -------------------------------------------------------------------------- */

app.use((req, res) =>
  res.status(404).json({
    success: false,
    error: "Ressource non trouvée",
  })
);

/* -------------------------------------------------------------------------- */
/* Error handler                                                              */
/* -------------------------------------------------------------------------- */

/**
 * ═══ SENTRY — APRÈS LES ROUTES, AVANT LE GESTIONNAIRE CI-DESSOUS ═════════
 *
 * ⚠️ MONTÉ ICI ET PAS DANS `server.js`, ET CE N'EST PAS UN CHOIX DE STYLE.
 *
 * `server.js` fait `require('./app')`, qui exécute ce fichier ENTIÈREMENT —
 * gestionnaire d'erreurs compris. Un montage depuis `server.js` arriverait donc
 * APRÈS lui, et ce gestionnaire rend une réponse puis clôt la requête : Sentry
 * ne verrait jamais aucune erreur.
 *
 * L'initialisation, elle, reste dans `server.js`, AVANT ce `require` — c'est ce
 * que la v8+ du SDK exige pour son instrumentation automatique. Les deux moitiés
 * ne peuvent pas vivre au même endroit, et c'est la raison de cette séparation.
 *
 * `setupExpressErrorHandler` rend `true` seulement s'il a réellement été monté :
 * on le journalise plutôt que de le supposer. C'est exactement ce qui manquait
 * au code de Tx Core, qui ne montait rien et n'en disait rien (défaut D1).
 */
{
  // eslint-disable-next-line global-require
  const { setupExpressErrorHandler } = require("./services/errorTracking");
  if (setupExpressErrorHandler(app)) {
    console.log("[errorTracking] gestionnaire d'erreurs Express monté (gateway)");
  }
}

app.use((err, req, res, _next) => {
  const status = err.status || 500;

  // ⚠️ Le log était enfermé dans `if (!IS_PRODUCTION)` : aucune erreur n'était
  // tracée en production, donc aucun incident diagnosticable. On journalise
  // TOUJOURS, avec un identifiant de corrélation renvoyé au client.
  const requestId =
    req.headers["x-request-id"] ||
    req.id ||
    crypto.randomUUID?.() ||
    String(Date.now());

  logger.error("[API ERROR]", {
    requestId,
    message: err.message,
    stack: err.stack,
    status,
    path: req.originalUrl,
    method: req.method,
    ip: getClientIp(req),
    userAgent: req.headers["user-agent"],
    user: req.user?.email,
    // Le corps n'est journalisé qu'hors production, et MASQUÉ (2026-11-04) :
    // jeton de réclamation, code SMS ou réponse de sécurité n'ont rien à faire
    // dans un journal, fût-il de développement (règle B.4).
    ...(IS_PRODUCTION ? {} : { body: require("./utils/redactSensitive").redactSensitive(req.body) }),
  });

  setCorsHeaders(req, res);
  res.setHeader("X-Request-Id", String(requestId));

  // Les erreurs de validation Joi sont utiles au client et ne fuient rien.
  if (err.isJoi && err.details) {
    return res.status(status).json({
      success: false,
      error: err.details.map((detail) => detail.message).join("; "),
      requestId,
    });
  }

  // ⚠️ `err.message` brut pouvait exposer des URL internes, des noms de
  // collection Mongo ou des détails d'implémentation. En production, on ne
  // renvoie le message que pour les erreurs métier explicites (4xx).
  const isClientError = status >= 400 && status < 500;
  const exposeMessage = !IS_PRODUCTION || isClientError;

  return res.status(status).json({
    success: false,
    error: exposeMessage ? err.message || "Erreur serveur" : "Erreur serveur",
    requestId,
  });
});

module.exports = app;

/**
 * Exporté pour le test `test/security/principalInternalToken.test.js` : cette
 * liste décide qui parle au principal AU NOM DU GATEWAY. Elle doit rester
 * vérifiable sans démarrer le serveur.
 */
module.exports.needsPrincipalInternalToken = needsPrincipalInternalToken;
module.exports.PRINCIPAL_INTERNAL_TOKEN_PREFIXES = PRINCIPAL_INTERNAL_TOKEN_PREFIXES;
