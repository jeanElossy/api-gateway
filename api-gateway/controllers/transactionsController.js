"use strict";

/**
 * --------------------------------------------------------------------------
 * Gateway Transactions Controller
 * --------------------------------------------------------------------------
 * Contrôleur HTTP mince :
 * - délègue toute la logique au service orchestrator
 * - unifie le format d'erreur proxy/provider
 * - ajoute des logs détaillés pour faciliter le debug runtime
 * --------------------------------------------------------------------------
 */

const {
  getTransactionOrThrow,
  listTransactionsOrFallback,
  initiateTransactionOrThrow,
  forwardSimpleActionOrThrow,
  forwardPayerCodeOrThrow,
  forwardClaimLinkResendOrThrow,
  forwardAdminActionOrThrow,
  getInsightsOrThrow,
} = require("../src/services/transactions/orchestrator");
const { invalidateUserListCache } = require("../src/services/transactions/listCache");
const { relayEngineError } = require("../src/services/serviceControlRelay");

const actorId = (req) => req?.user?._id || req?.user?.id || null;

/** A 2xx write changed the user's history: drop their cached list pages. */
function afterWrite(req, out) {
  const status = Number(out?.status || 200);
  if (status >= 200 && status < 300) invalidateUserListCache(actorId(req));
}

/**
 * ⚠️ CORRECTIF DE SÉCURITÉ (audit transactionnel).
 *
 * Ce contrôleur journalisait `req.body` intégralement à onze endroits, dont le
 * chemin d'erreur de `/initiate` — qui passe par `console.error`, le seul
 * niveau que le garde-fou de production de `src/app.js` ne réduit PAS au
 * silence. La réponse à la question de sécurité partait donc en clair dans les
 * journaux de production à chaque échec d'initiation.
 *
 * La logique de masquage vit dans un module pur (`src/utils/redactSensitive`)
 * plutôt qu'ici : ce fichier tire l'orchestrateur, donc `src/config`, qui
 * appelle `process.exit(1)` hors d'un environnement complet — il est
 * intestable. Le module, lui, est couvert par `test/redactSensitive.test.js`.
 */
const { redactSensitive: redactBody } = require("../src/utils/redactSensitive");

function safeJson(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return "[unserializable]";
  }
}

function buildErrorDetails(err) {
  return {
    message: err?.message,
    status: err?.status || err?.response?.status,
    payload: err?.payload,
    responseData: err?.response?.data,
    stack: err?.stack,
  };
}

function sendProxyError(res, err, fallbackMessage = "Erreur interne provider") {
  if (err?.payload && typeof err.payload === "object") {
    return res.status(err.status || 400).json(err.payload);
  }

  if (err?.isProviderCooldown || err?.isCloudflareChallenge) {
    const cd = err.cooldown || null;
    const message =
      "Service PayNoval temporairement indisponible (cooldown anti Cloudflare/429). Réessaye dans quelques instants.";

    return res.status(503).json({
      success: false,
      message,
      error: message,
      details: err.isCloudflareChallenge
        ? ["cloudflare_challenge"]
        : ["provider_cooldown"],
      retryAfterSec: cd?.retryAfterSec,
    });
  }

  /**
   * The engine answered with a JSON error: relay it WITH its machine code
   * (`code`, `serviceControl`, limit details…) and its `Retry-After`. Before
   * 2026-10-17 this function rebuilt `{ message, error, details }` and the code
   * was lost — the app could not tell a limit, a maintenance or a fraud refusal
   * apart. Contract: docs/architecture/service-control.md §5.
   */
  const relayed = relayEngineError(err);

  if (relayed && relayed.status >= 400) {
    for (const [name, value] of Object.entries(relayed.headers)) res.setHeader(name, value);
    return res.status(relayed.status).json(relayed.body);
  }

  const status = err?.response?.status || err?.status || 502;

  let message =
    err?.response?.data?.message ||
    err?.response?.data?.error ||
    (typeof err?.response?.data === "string" ? err.response.data : null) ||
    err?.message ||
    fallbackMessage;

  if (status === 429) {
    message =
      "Trop de requêtes vers le service de paiement PayNoval. Merci de patienter quelques instants avant de réessayer.";
  }

  const details = Array.isArray(err?.response?.data?.details)
    ? err.response.data.details
    : Array.isArray(err?.details)
    ? err.details
    : [];

  return res.status(status).json({
    success: false,
    message,
    error: message,
    details,
  });
}

exports.getTransaction = async (req, res) => {
  try {
    console.log("[Gateway][Controller][getTransaction] request", {
      params: req?.params,
      query: req?.query,
      userId: req?.user?._id || req?.user?.id || null,
    });

    const out = await getTransactionOrThrow(req);

    console.log("[Gateway][Controller][getTransaction] success", {
      status: out?.status || 200,
      hasBody: !!out?.body,
    });

    return res.status(out.status || 200).json(out.body);
  } catch (err) {
    console.error(
      "[Gateway][Controller][getTransaction] error",
      buildErrorDetails(err)
    );
    return sendProxyError(res, err, "Erreur lors du proxy GET transaction");
  }
};

exports.getInsights = async (req, res) => {
  try {
    const out = await getInsightsOrThrow(req);
    return res.status(out.status || 200).json(out.body);
  } catch (err) {
    console.error("[Gateway][Controller][getInsights] error", buildErrorDetails(err));
    return sendProxyError(res, err, "Erreur lors du proxy GET insights");
  }
};

exports.listTransactions = async (req, res) => {
  try {
    console.log("[Gateway][Controller][listTransactions] request", {
      query: req?.query,
      userId: req?.user?._id || req?.user?.id || null,
    });

    const out = await listTransactionsOrFallback(req);

    console.log("[Gateway][Controller][listTransactions] success", {
      status: out?.status || 200,
      bodyPreview: {
        success: out?.body?.success,
        count: out?.body?.count,
        total: out?.body?.total,
        warning: out?.body?.warning,
      },
    });

    /**
     * `Retry-After` accompagne les 429 et 503 produits par l'orchestrateur.
     * Sans lui, le client ne peut que deviner quand réessayer — et devine mal,
     * en général en réessayant tout de suite, ce qui aggrave la saturation.
     */
    if (out?.headers && typeof out.headers === "object") {
      for (const [name, value] of Object.entries(out.headers)) {
        if (value != null) res.set(name, String(value));
      }
    }

    return res.status(out.status || 200).json(out.body);
  } catch (err) {
    console.error(
      "[Gateway][Controller][listTransactions] error",
      buildErrorDetails(err)
    );

    return res.status(500).json({
      success: false,
      message: "Erreur interne (listTransactions).",
      error: "Erreur interne (listTransactions).",
      details: [],
    });
  }
};

exports.initiateTransaction = async (req, res) => {
  try {
    console.log("[Gateway][Controller][initiateTransaction] request.body", redactBody(req?.body));
    console.log(
      "[Gateway][Controller][initiateTransaction] request.body.json",
      safeJson(redactBody(req?.body))
    );

    const out = await initiateTransactionOrThrow(req);

    // Never the body: it carries the recipient's details (rule B.4).
    console.log("[Gateway][Controller][initiateTransaction] success", {
      status: out?.status || 200,
      hasBody: !!out?.body,
      transactionId: out?.body?.transactionId || out?.body?.data?.id || null,
    });

    afterWrite(req, out);

    return res.status(out.status || 200).json(out.body);
  } catch (err) {
    console.error("[Gateway][Controller][initiateTransaction] error", {
      ...buildErrorDetails(err),
      requestBody: redactBody(req?.body),
    });

    return sendProxyError(res, err, "Erreur interne provider");
  }
};

exports.confirmTransaction = async (req, res) => {
  try {
    console.log("[Gateway][Controller][confirmTransaction] request", {
      body: redactBody(req?.body),
      params: req?.params,
      query: req?.query,
    });

    const out = await forwardSimpleActionOrThrow(req, "confirm");

    console.log("[Gateway][Controller][confirmTransaction] success", {
      status: out?.status || 200,
      hasBody: !!out?.body,
    });

    afterWrite(req, out);

    return res.status(out.status || 200).json(out.body);
  } catch (err) {
    console.error(
      "[Gateway][Controller][confirmTransaction] error",
      buildErrorDetails(err)
    );
    return sendProxyError(res, err, "Erreur interne provider (confirm)");
  }
};

exports.cancelTransaction = async (req, res) => {
  try {
    console.log("[Gateway][Controller][cancelTransaction] request", {
      body: redactBody(req?.body),
      params: req?.params,
      query: req?.query,
    });

    const out = await forwardSimpleActionOrThrow(req, "cancel");

    console.log("[Gateway][Controller][cancelTransaction] success", {
      status: out?.status || 200,
      hasBody: !!out?.body,
    });

    afterWrite(req, out);

    return res.status(out.status || 200).json(out.body);
  } catch (err) {
    console.error(
      "[Gateway][Controller][cancelTransaction] error",
      buildErrorDetails(err)
    );
    return sendProxyError(res, err, "Erreur interne provider (cancel)");
  }
};

/**
 * Code du payeur d'un dépôt mobile money (2026-12-14). Le code n'est jamais
 * journalisé : seul le statut de la réponse l'est.
 */
function payerCodeHandler(action, fallbackMessage) {
  return async (req, res) => {
    try {
      const out = await forwardPayerCodeOrThrow(req, action);
      console.log(`[Gateway][Controller][${action}] relayé`, { status: out?.status || 200 });
      return res.status(out.status || 200).json(out.body);
    } catch (err) {
      console.error(`[Gateway][Controller][${action}] error`, {
        status: err?.status || err?.response?.status,
        code: err?.payload?.code || err?.code || null,
      });
      return sendProxyError(res, err, fallbackMessage);
    }
  };
}

exports.resendClaimLink = async (req, res) => {
  try {
    const out = await forwardClaimLinkResendOrThrow(req);
    return res.status(out.status || 200).json(out.body);
  } catch (err) {
    console.error("[Gateway][Controller][claim-link-resend] error", {
      status: err?.status || err?.response?.status,
      code: err?.payload?.code || err?.code || null,
    });
    return sendProxyError(res, err, "Renvoi du lien momentanément impossible. Réessayez dans un instant.");
  }
};

exports.submitPayerCode = payerCodeHandler(
  "payer-code",
  "Validation momentanément impossible. Réessayez dans un instant."
);
exports.resendPayerCode = payerCodeHandler(
  "payer-code-resend",
  "Renvoi du code momentanément impossible. Réessayez dans un instant."
);

exports.refundTransaction = async (req, res) => {
  try {
    console.log("[Gateway][Controller][refundTransaction] request", {
      body: redactBody(req?.body),
      params: req?.params,
      query: req?.query,
    });

    const out = await forwardAdminActionOrThrow(req, "refund");

    console.log("[Gateway][Controller][refundTransaction] success", {
      status: out?.status || 200,
      hasBody: !!out?.body,
    });

    return res.status(out.status || 200).json(out.body);
  } catch (err) {
    console.error(
      "[Gateway][Controller][refundTransaction] error",
      buildErrorDetails(err)
    );
    return sendProxyError(res, err, "Erreur proxy refund");
  }
};

exports.reassignTransaction = async (req, res) => {
  try {
    console.log("[Gateway][Controller][reassignTransaction] request", {
      body: redactBody(req?.body),
      params: req?.params,
      query: req?.query,
    });

    const out = await forwardAdminActionOrThrow(req, "reassign");

    console.log("[Gateway][Controller][reassignTransaction] success", {
      status: out?.status || 200,
      hasBody: !!out?.body,
    });

    return res.status(out.status || 200).json(out.body);
  } catch (err) {
    console.error(
      "[Gateway][Controller][reassignTransaction] error",
      buildErrorDetails(err)
    );
    return sendProxyError(res, err, "Erreur proxy reassign");
  }
};

exports.validateTransaction = async (req, res) => {
  try {
    console.log("[Gateway][Controller][validateTransaction] request", {
      body: redactBody(req?.body),
      params: req?.params,
      query: req?.query,
    });

    const out = await forwardAdminActionOrThrow(req, "validate");

    console.log("[Gateway][Controller][validateTransaction] success", {
      status: out?.status || 200,
      hasBody: !!out?.body,
    });

    return res.status(out.status || 200).json(out.body);
  } catch (err) {
    console.error(
      "[Gateway][Controller][validateTransaction] error",
      buildErrorDetails(err)
    );
    return sendProxyError(res, err, "Erreur proxy validate");
  }
};

exports.archiveTransaction = async (req, res) => {
  try {
    console.log("[Gateway][Controller][archiveTransaction] request", {
      body: redactBody(req?.body),
      params: req?.params,
      query: req?.query,
    });

    const out = await forwardAdminActionOrThrow(req, "archive");

    console.log("[Gateway][Controller][archiveTransaction] success", {
      status: out?.status || 200,
      hasBody: !!out?.body,
    });

    return res.status(out.status || 200).json(out.body);
  } catch (err) {
    console.error(
      "[Gateway][Controller][archiveTransaction] error",
      buildErrorDetails(err)
    );
    return sendProxyError(res, err, "Erreur proxy archive");
  }
};

exports.relaunchTransaction = async (req, res) => {
  try {
    console.log("[Gateway][Controller][relaunchTransaction] request", {
      body: redactBody(req?.body),
      params: req?.params,
      query: req?.query,
    });

    const out = await forwardAdminActionOrThrow(req, "relaunch");

    console.log("[Gateway][Controller][relaunchTransaction] success", {
      status: out?.status || 200,
      hasBody: !!out?.body,
    });

    return res.status(out.status || 200).json(out.body);
  } catch (err) {
    console.error(
      "[Gateway][Controller][relaunchTransaction] error",
      buildErrorDetails(err)
    );
    return sendProxyError(res, err, "Erreur proxy relaunch");
  }
};

