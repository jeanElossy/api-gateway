"use strict";

/**
 * Masque les données personnelles des réponses de la console. Pur.
 *
 * Copie à l'identique de `paynoval-backend/services/privacy/piiMasking.js` : les
 * pages de conformité passent par la passerelle, et rendaient les adresses en clair.
 */

const MASK = "•";

const EMAIL_KEY = /email$/i;
const PHONE_KEY = /(phone|phonenumber|phonee164|msisdn|mobilenumber)$/i;
const SECRET_KEY =
  /^(iddocumentnumber|idnumber|documentnumber|passportnumber|nationalid|taxid|iban|bankaccountnumber|accountnumber|cardnumber|pan|numero)$/i;

// Staff identities are not client data: an operator must see who acted.
// Identity documents: only their presence is shown, reading one is audited.
const KYC_FILE_KEY = /^(recto|verso|doc|selfie)url$/i;

const STAFF_OWNER_KEY =
  /^(actor|actoremail|requestedby|approvedby|rejectedby|reviewedby|assignedto|createdby|updatedby|admin|agent|staff|decidedby|handledby|claimedby)$/i;

const MAX_DEPTH = 14;

function maskEmail(value) {
  const [local, domain] = String(value).split("@");
  if (!domain) return MASK.repeat(4);
  const dot = domain.lastIndexOf(".");
  const tld = dot > 0 ? domain.slice(dot) : "";
  return `${local.slice(0, 1)}${MASK.repeat(3)}@${MASK.repeat(3)}${tld}`;
}

function maskPhone(value) {
  const text = String(value).trim();
  const digits = text.replace(/\D/g, "");
  if (digits.length < 6) return MASK.repeat(4);
  return `${text.startsWith("+") ? "+" : ""}${MASK.repeat(4)}${digits.slice(-4)}`;
}

function maskValue(key, value) {
  if (typeof value !== "string" || !value) return value;
  if (value.includes(MASK)) return value;
  if (SECRET_KEY.test(key) || KYC_FILE_KEY.test(key)) return MASK.repeat(4);
  if (EMAIL_KEY.test(key)) return maskEmail(value);
  if (PHONE_KEY.test(key)) return maskPhone(value);
  return value;
}

function isPlain(value) {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Un même objet présent deux fois rend deux fois sa copie MASQUÉE, jamais l'original. */
function maskDeep(input, depth = 0, seen = new WeakMap()) {
  if (input === null || typeof input !== "object") return input;
  if (seen.has(input)) return seen.get(input);
  // A truncated walk must not return data unmasked: fail closed.
  if (depth > MAX_DEPTH) return MASK.repeat(4);

  let source = input;
  if (typeof source.toJSON === "function" && !(source instanceof Date)) {
    source = source.toJSON();
    if (source === null || typeof source !== "object") return source;
  }
  if (!Array.isArray(source) && !isPlain(source)) return source;

  // Enregistrée AVANT la descente : une référence circulaire retrouve la copie.
  const output = Array.isArray(source) ? [] : {};
  seen.set(input, output);

  if (Array.isArray(source)) {
    for (const item of source) output.push(maskDeep(item, depth + 1, seen));
    return output;
  }

  for (const [key, value] of Object.entries(source)) {
    if (STAFF_OWNER_KEY.test(key)) {
      output[key] = value;
    } else if (key === "kycDocuments" && Array.isArray(value)) {
      output[key] = value.map(() => MASK.repeat(4));
    } else if (typeof value === "string") {
      output[key] = maskValue(key, value);
    } else {
      output[key] = maskDeep(value, depth + 1, seen);
    }
  }
  return output;
}

const hasMask = (value) => typeof value === "string" && value.includes(MASK);

module.exports = { MASK, hasMask, maskDeep, maskEmail, maskPhone };
