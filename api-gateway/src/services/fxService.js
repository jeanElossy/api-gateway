"use strict";

const axios = require("axios");

const CACHE = new Map();
const TTL_MS = 30 * 1000;

function cacheKey(from, to) {
  return `${String(from).toUpperCase()}_${String(to).toUpperCase()}`;
}

function safeUpper(v) {
  return String(v || "").trim().toUpperCase();
}

function safeBaseUrl() {
  const port = Number(process.env.PORT || 4000);
  return `http://127.0.0.1:${port}`;
}

function sanitizeRatePath(p) {
  const raw = String(p || "").trim();
  if (!raw) return "/api/v1/exchange-rates/rate";

  const path = raw.startsWith("/") ? raw : `/${raw}`;
  if (/\/exchange-rates\/rate\b/i.test(path)) return path;

  return "/api/v1/exchange-rates/rate";
}

/**
 * ✅ Renvoie le vrai marché
 */
async function getMarketRate(from, to) {
  const FROM = safeUpper(from);
  const TO = safeUpper(to);
  const k = cacheKey(FROM, TO);

  const now = Date.now();
  const cached = CACHE.get(k);
  if (cached && cached.exp > now) return cached.rate;

  const base = (process.env.FX_BASE_URL || "").trim() || safeBaseUrl();
  const ratePath = sanitizeRatePath(process.env.FX_RATE_PATH);
  const url = `${base.replace(/\/+$/g, "")}${ratePath}`;

  try {
    const { data } = await axios.get(url, {
      params: {
        from: FROM,
        to: TO,
        mode: "live",
      },
      timeout: 6000,
      headers: { "x-internal-call": "pricingEngine" },
      validateStatus: (s) => s >= 200 && s < 500,
    });

    if (!data) return null;

    const rate =
      Number(data?.marketRate) ||
      Number(data?.rate) ||
      Number(data?.data?.marketRate) ||
      Number(data?.data?.rate) ||
      Number(data?.result?.marketRate) ||
      Number(data?.result?.rate);

    if (!Number.isFinite(rate) || rate <= 0) return null;

    CACHE.set(k, { rate, exp: now + TTL_MS });
    return rate;
  } catch {
    return null;
  }
}

module.exports = { getMarketRate };