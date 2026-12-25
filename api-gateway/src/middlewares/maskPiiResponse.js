"use strict";

const { maskDeep } = require("../utils/piiMasking");

/**
 * Cache les données personnelles des clients dans les pages de la console servies ici,
 * comme `middleware/maskPiiResponses.js` du backend. Le relais, lui, ne touche à rien.
 */
module.exports = function maskPiiResponse(_req, res, next) {
  res.set("Cache-Control", "no-store");
  const json = res.json.bind(res);
  res.json = (body) => json(maskDeep(body));
  next();
};
