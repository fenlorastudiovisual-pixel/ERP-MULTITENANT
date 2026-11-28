// Motor puro de integraciones del Ultra ERP. No consulta la BD, no lee .env y
// no decide permisos: solo valida y firma. Todo secreto llega como parámetro.
// Diseñado para funcionar igual en Node y en el runtime de Cloudflare Workers.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const API_KEY_SCOPES = Object.freeze([
  "finance.read",
  "esg.read",
  "workflow.read",
  "integration.read",
]);
export const WEBHOOK_EVENT_TYPES = Object.freeze([
  "agent.executed",
  "workflow.started",
  "workflow.transitioned",
  "workflow.completed",
]);
export const SIGNATURE_TOLERANCE_SECONDS = 300;
const SECRET_REF_RE = /^[A-Z][A-Z0-9_]{2,127}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;

function fail(message, status = 422) {
  const error = new Error(message);
  error.status = status;
  error.publicMessage = message;
  return error;
}

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text) {
  const normalized = String(text).replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Comparación de tiempo constante; nunca usa `===` sobre secretos. */
export function constantTimeEqual(left, right) {
  const a = typeof left === "string" ? encoder.encode(left) : left;
  const b = typeof right === "string" ? encoder.encode(right) : right;
  if (!a || !b || a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a[i] ^ b[i];
  return difference === 0;
}

/** Deriva una clave HMAC independiente para cada contexto. Nunca se versiona. */
export async function deriveHmacKey(secret, context) {
  if (!secret || typeof secret !== "string") throw fail("Secreto de integración no configurado", 503);
  const root = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const derived = await crypto.subtle.sign("HMAC", root, encoder.encode(context));
  return crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

// ── Webhooks firmados ────────────────────────────────────────────────────────

/** Firma `t=<unix>,v1=<hex>` sobre `${timestamp}.${body}`, no sobre JSON reordenado. */
export async function signWebhookPayload(secret, { timestamp, body }) {
  const ts = Number(timestamp);
  if (!Number.isSafeInteger(ts) || ts <= 0) throw fail("Timestamp de firma inválido");
  const key = await deriveHmacKey(secret, "erp-webhook-v1");
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(`${ts}.${String(body)}`)),
  );
  return `t=${ts},v1=${toHex(signature)}`;
}

/**
 * Verifica firma y ventana temporal. Cualquier entrada mal formada devuelve
 * false: no se rellena ni se interpreta un cabecero parcial.
 */
export async function verifyWebhookSignature(secret, header, body, options = {}) {
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = options.tolerance ?? SIGNATURE_TOLERANCE_SECONDS;
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/i.exec(String(header || ""));
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds - timestamp) > tolerance) return false;
  try {
    const expected = await signWebhookPayload(secret, { timestamp, body });
    return constantTimeEqual(match[2].toLowerCase(), expected.slice(expected.indexOf("v1=") + 3));
  } catch {
    return false;
  }
}

/** Solo HTTPS, sin credenciales en la URL y con host exactamente allowlisted. */
export function validateEndpoint(url, allowedHosts = []) {
  let parsed;
  try { parsed = new URL(String(url || "")); } catch { throw fail("Endpoint de webhook no válido"); }
  if (parsed.protocol !== "https:") throw fail("El endpoint de webhook debe usar HTTPS");
  if (parsed.username || parsed.password) throw fail("El endpoint no puede incluir credenciales");
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") ||
    host.endsWith(".local") || host.endsWith(".test") || host.endsWith(".invalid") ||
    IPV4_RE.test(host) || host.includes(":")
  ) {
    throw fail("Host de webhook no permitido");
  }
  const allowed = (Array.isArray(allowedHosts) ? allowedHosts : [])
    .map((value) => String(value).trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(host)) {
    throw fail("Host no autorizado: configura la lista de hosts permitidos de integraciones");
  }
  return `${parsed.origin}${parsed.pathname}${parsed.search}`;
}

export function parseAllowedHosts(raw) {
  return String(raw || "").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
}

export function validateSecretRef(ref) {
  const value = String(ref || "");
  if (!SECRET_REF_RE.test(value)) {
    throw fail("secret_ref debe ser un nombre de variable entero, sin valor secreto");
  }
  return value;
}

export function validateEventTypes(list) {
  if (!Array.isArray(list) || !list.length) throw fail("event_types debe ser una lista no vacía");
  const values = [...new Set(list.map((value) => String(value)))];
  const unknown = values.find((value) => !WEBHOOK_EVENT_TYPES.includes(value));
  if (unknown) throw fail(`Tipo de evento no permitido: ${unknown}`);
  return values.sort();
}

// ── API keys de solo lectura ─────────────────────────────────────────────────

export function validateScopes(list) {
  if (!Array.isArray(list) || !list.length) throw fail("scopes debe ser una lista no vacía");
  const values = [...new Set(list.map((value) => String(value)))];
  const unknown = values.find((value) => !API_KEY_SCOPES.includes(value));
  if (unknown) throw fail(`Scope no permitido: ${unknown}`);
  return values.sort();
}

/** La clave se devuelve una sola vez; en BD solo quedan prefix, hint y hash. */
export function generateApiKey({ env = "live", random = crypto.getRandomValues(new Uint8Array(24)) } = {}) {
  const environment = env === "test" ? "test" : "live";
  if (!(random instanceof Uint8Array) || random.length < 16) throw fail("Entropía insuficiente para la API key");
  const prefix = environment === "test" ? "erp_test_" : "erp_live_";
  const key = `${prefix}${toBase64Url(random)}`;
  return { key, prefix, hint: `${key.slice(0, 12)}…${key.slice(-4)}`, env: environment };
}

export async function hashApiKey(key, secret) {
  const value = String(key || "");
  if (!/^erp_(live|test)_[A-Za-z0-9_-]{32,}$/.test(value)) throw fail("Formato de API key no válido", 401);
  const hmac = await deriveHmacKey(secret, "erp-api-key-v1");
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", hmac, encoder.encode(value))));
}

export function isApiKeyUsable(row, requiredScope, nowMs = Date.now()) {
  if (!row || row.status !== "active") return false;
  if (row.expires_at && Date.parse(row.expires_at) <= nowMs) return false;
  const scopes = Array.isArray(row.scopes) ? row.scopes : [];
  return scopes.includes(requiredScope);
}

// ── OIDC / OAuth2 con PKCE ───────────────────────────────────────────────────

export function generatePkceVerifier(random = crypto.getRandomValues(new Uint8Array(32))) {
  const verifier = toBase64Url(random);
  if (!VERIFIER_RE.test(verifier)) throw fail("Verificador PKCE no válido");
  return verifier;
}

export async function pkceChallenge(verifier) {
  if (!VERIFIER_RE.test(String(verifier || ""))) throw fail("Verificador PKCE no válido");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier)));
  return toBase64Url(digest);
}

export async function buildAuthorizationUrl({
  authorizationEndpoint, clientId, redirectUri, state, nonce, codeChallenge,
}) {
  if (!authorizationEndpoint || !clientId || !redirectUri || !state || !nonce || !codeChallenge) {
    throw fail("Configuración OIDC incompleta", 503);
  }
  const url = new URL(authorizationEndpoint);
  if (url.protocol !== "https:") throw fail("El endpoint de autorización debe usar HTTPS");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

/** Valida claims tras verificar la firma con JWKS. No crea identidades nuevas. */
export function validateIdClaims(payload, { issuer, audience, nonce, nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  if (!payload || typeof payload !== "object") throw fail("id_token sin claims válidos", 401);
  if (!issuer || !audience || !nonce) throw fail("Configuración OIDC incompleta", 503);
  if (payload.iss !== issuer) throw fail("Emisor del id_token no autorizado", 401);
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(audience)) throw fail("Audiencia del id_token no autorizada", 401);
  if (payload.azp && payload.azp !== audience) throw fail("Cliente del id_token no autorizado", 401);
  if (payload.nonce !== nonce) throw fail("Nonce del id_token no coincide", 401);
  if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) <= nowSeconds) {
    throw fail("id_token expirado", 401);
  }
  if (Number(payload.iat) > nowSeconds + 60) throw fail("id_token emitido en el futuro", 401);
  if (payload.email_verified !== true || typeof payload.email !== "string" || !payload.email.trim()) {
    throw fail("El proveedor no entregó un correo verificado", 401);
  }
  return payload.email.trim().toLowerCase();
}

export function oidcConfigFromEnv(env = process.env) {
  const config = {
    issuer: env.OIDC_ISSUER || "",
    audience: env.OIDC_AUDIENCE || "",
    clientId: env.OIDC_CLIENT_ID || "",
    jwksUrl: env.OIDC_JWKS_URL || "",
    authorizationEndpoint: env.OIDC_AUTHORIZATION_ENDPOINT || "",
    tokenEndpoint: env.OIDC_TOKEN_ENDPOINT || "",
    redirectUri: env.OIDC_REDIRECT_URI || "",
    // Cliente público con PKCE: el secreto es opcional, nunca obligatorio.
    clientSecret: env.OIDC_CLIENT_SECRET || "",
  };
  const required = [
    "issuer", "audience", "clientId", "jwksUrl",
    "authorizationEndpoint", "tokenEndpoint", "redirectUri",
  ];
  const configured = required.every((key) => Boolean(config[key]));
  return { configured, config };
}

export function decodeBase64Url(value) {
  return decoder.decode(fromBase64Url(value));
}

export function encodeBase64Url(value) {
  // WebCrypto devuelve ArrayBuffer; toBase64Url necesita bytes iterables (Uint8Array).
  if (typeof value === "string") return toBase64Url(encoder.encode(value));
  if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === "[object ArrayBuffer]") {
    return toBase64Url(new Uint8Array(value));
  }
  if (ArrayBuffer.isView(value)) {
    return toBase64Url(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  return toBase64Url(value);
}
