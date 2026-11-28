// SSO del panel del negocio通过 OIDC/OAuth2 con PKCE. No sustituye a la sesión
// local: al validar el id_token se emite la MISMA cookie firmada que el login
// con contraseña. No crea usuarios ni tenants nuevos.
// Solo servidor. Todas las URLs y audiences vienen de variables de entorno.

import { randomUUID } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  buildAuthorizationUrl,
  constantTimeEqual,
  decodeBase64Url,
  deriveHmacKey,
  encodeBase64Url,
  generatePkceVerifier,
  oidcConfigFromEnv,
  pkceChallenge,
  validateIdClaims,
} from "./ultra/integrations.js";
import { findUserByEmail } from "./auth.js";
import { resolveTenantIdentity } from "./tenant-identity.js";

export const SSO_STATE_COOKIE = "erp_sso_state";
const SSO_STATE_TTL_SECONDS = 600;

let jwks = null;

export function ssoConfig() {
  return oidcConfigFromEnv();
}

export function ssoCookieOptions(request) {
  const secure = new URL(request.url).protocol === "https:";
  return {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/negocio/api/sso",
    maxAge: SSO_STATE_TTL_SECONDS,
  };
}

/** Estado anti-CSRF firmado: el callback no confía en el state que llega por URL. */
export async function createSsoState({ config, secret, nowSeconds = Math.floor(Date.now() / 1000) }) {
  if (!secret) throw new Error("SUPERADMIN_KEY no configurada");
  const state = randomUUID();
  const nonce = randomUUID();
  const verifier = generatePkceVerifier();
  const challenge = await pkceChallenge(verifier);
  const payload = encodeBase64Url(JSON.stringify({
    state, nonce, verifier, iat: nowSeconds, exp: nowSeconds + SSO_STATE_TTL_SECONDS,
  }));
  const key = await deriveHmacKey(secret, "erp-sso-state-v1");
  const signatureBuffer = await crypto.subtle.sign("HMAC", key, encoderFor(payload));
  const signature = encodeBase64Url(new Uint8Array(signatureBuffer));
  return {
    state,
    nonce,
    verifier,
    challenge,
    cookie: `${payload}.${signature}`,
    authorizationUrl: await buildAuthorizationUrl({
      authorizationEndpoint: config.authorizationEndpoint,
      clientId: config.clientId,
      redirectUri: config.redirectUri,
      state,
      nonce,
      codeChallenge: challenge,
    }),
  };
}

function encoderFor(value) {
  return new TextEncoder().encode(value);
}

export async function readSsoState(token, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!token || typeof token !== "string") return null;
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) return null;
  try {
    const key = await deriveHmacKey(secret, "erp-sso-state-v1");
    const expectedBuffer = await crypto.subtle.sign("HMAC", key, encoderFor(payload));
    const expected = encodeBase64Url(new Uint8Array(expectedBuffer));
    if (!constantTimeEqual(signature, expected)) return null;
    const claims = JSON.parse(decodeBase64Url(payload));
    if (!claims.state || !claims.nonce || !claims.verifier) return null;
    if (!Number.isFinite(claims.exp) || claims.exp <= nowSeconds) return null;
    return claims;
  } catch {
    return null;
  }
}

/** Canjea el código con PKCE. El client_secret es opcional (cliente público). */
export async function exchangeAuthorizationCode({ config, code, verifier, fetchImpl = fetch }) {
  if (!code || typeof code !== "string" || code.length > 512) throw new Error("Código de autorización no válido");
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.redirectUri,
    client_id: config.clientId,
    code_verifier: verifier,
  });
  if (config.clientSecret) body.set("client_secret", config.clientSecret);
  const response = await fetchImpl(config.tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("No se pudo canjear el código de autorización");
  const tokens = await response.json();
  if (typeof tokens?.id_token !== "string") throw new Error("El proveedor no entregó id_token");
  return tokens;
}

export async function verifyIdToken(idToken, { config, nonce }) {
  if (!jwks) jwks = createRemoteJWKSet(new URL(config.jwksUrl));
  const { payload } = await jwtVerify(idToken, jwks, {
    issuer: config.issuer,
    audience: config.audience,
    algorithms: ["RS256", "ES256"],
  });
  return validateIdClaims(payload, { issuer: config.issuer, audience: config.audience, nonce });
}

/** Resuelve un correo ya vinculado. Nunca crea identidades nuevas. */
export async function resolveSsoIdentity(email) {
  const identity = await resolveTenantIdentity(email);
  if (!identity) return null;
  const user = await findUserByEmail(email);
  if (!user?.active || !user.id || user.id !== identity.user_id) return null;
  return { identity, user };
}
