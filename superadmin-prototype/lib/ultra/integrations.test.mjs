import test from "node:test";
import assert from "node:assert/strict";
import {
  API_KEY_SCOPES,
  WEBHOOK_EVENT_TYPES,
  buildAuthorizationUrl,
  constantTimeEqual,
  decodeBase64Url,
  encodeBase64Url,
  generateApiKey,
  generatePkceVerifier,
  hashApiKey,
  isApiKeyUsable,
  oidcConfigFromEnv,
  parseAllowedHosts,
  pkceChallenge,
  signWebhookPayload,
  validateEndpoint,
  validateEventTypes,
  validateIdClaims,
  validateScopes,
  validateSecretRef,
  verifyWebhookSignature,
} from "./integrations.js";

const SECRET = "secreto-de-prueba-solo-en-memoria";
const HOSTS = ["hooks.example.com", "erp.fenloravisual.com"];

test("la firma HMAC verifica el cuerpo exacto y rechaza replay", async () => {
  const body = JSON.stringify({ event_id: "evt-1", event_type: "workflow.completed" });
  const timestamp = 1_800_000_000;
  const header = await signWebhookPayload(SECRET, { timestamp, body });
  assert.match(header, /^t=1800000000,v1=[0-9a-f]{64}$/);
  assert.equal(await verifyWebhookSignature(SECRET, header, body, { nowSeconds: timestamp + 10 }), true);
  assert.equal(await verifyWebhookSignature(SECRET, header, `${body} `, { nowSeconds: timestamp + 10 }), false);
  assert.equal(await verifyWebhookSignature("otro-secreto", header, body, { nowSeconds: timestamp + 10 }), false);
  assert.equal(await verifyWebhookSignature(SECRET, header, body, { nowSeconds: timestamp + 301 }), false);
  assert.equal(await verifyWebhookSignature(SECRET, header, body, { nowSeconds: timestamp - 301 }), false);
});

test("cabeceros parciales o multi-firma nunca se aceptan", async () => {
  const body = "{}";
  for (const header of ["", "v1=abc", "t=1800000000", "t=1800000000,v1=abc,v1=def", "t=x,v1=" + "a".repeat(64)]) {
    assert.equal(await verifyWebhookSignature(SECRET, header, body, { nowSeconds: 1_800_000_000 }), false);
  }
  assert.equal(constantTimeEqual("abc", "abd"), false);
  assert.equal(constantTimeEqual("abc", "abc"), true);
});

test("el endpoint exige HTTPS, sin credenciales y host allowlisted", () => {
  assert.equal(validateEndpoint("https://hooks.example.com/erp?a=1", HOSTS), "https://hooks.example.com/erp?a=1");
  assert.throws(() => validateEndpoint("http://hooks.example.com/erp", HOSTS), /HTTPS/);
  assert.throws(() => validateEndpoint("https://u:p@hooks.example.com/erp", HOSTS), /credenciales/);
  assert.throws(() => validateEndpoint("https://127.0.0.1/erp", HOSTS), /Host de webhook/);
  assert.throws(() => validateEndpoint("https://localhost/erp", HOSTS), /Host de webhook/);
  assert.throws(() => validateEndpoint("https://hooks.evil.com/erp", HOSTS), /Host no autorizado/);
  assert.throws(() => validateEndpoint("https://hooks.example.com/erp", []), /Host no autorizado/);
  assert.deepEqual(parseAllowedHosts(" Hooks.Example.COM , ,erp.fenloravisual.com "), HOSTS);
});

test("referencias de secreto y tipos de evento solo aceptan valores allowlisted", () => {
  assert.equal(validateSecretRef("WEBHOOK_SAMJURO_SECRET"), "WEBHOOK_SAMJURO_SECRET");
  assert.throws(() => validateSecretRef("sk_live_abc123"), /nombre de variable/);
  assert.deepEqual(validateEventTypes(["workflow.completed", "agent.executed", "workflow.completed"]),
    ["agent.executed", "workflow.completed"]);
  assert.throws(() => validateEventTypes(["workflow.deleted"]), /Tipo de evento no permitido/);
  assert.deepEqual(validateScopes(["esg.read", "finance.read", "esg.read"]), ["esg.read", "finance.read"]);
  assert.throws(() => validateScopes(["finance.write"]), /Scope no permitido/);
  assert.equal(API_KEY_SCOPES.includes("finance.write"), false);
  assert.equal(WEBHOOK_EVENT_TYPES.includes("workflow.completed"), true);
});

test("la API key se devuelve una vez y solo el hash persistente permite usarla", async () => {
  const random = new Uint8Array(24).fill(7);
  const generated = generateApiKey({ env: "live", random });
  assert.match(generated.key, /^erp_live_[A-Za-z0-9_-]{32,}$/);
  assert.equal(generated.key.includes(generated.hint), false);
  assert.equal(generated.hint.startsWith("erp_live_"), true);
  const hash = await hashApiKey(generated.key, SECRET);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(hash, await hashApiKey(generated.key, "otro-secreto"));
  await assert.rejects(() => hashApiKey("sk_live_123", SECRET), /Formato de API key/);
  assert.equal(generateApiKey({ env: "test", random }).prefix, "erp_test_");
});

test("una API key vencida, rotada o sin scope no es usable", () => {
  const row = { status: "active", scopes: ["esg.read"], expires_at: "2099-01-01T00:00:00.000Z" };
  assert.equal(isApiKeyUsable(row, "esg.read", 1_800_000_000_000), true);
  assert.equal(isApiKeyUsable(row, "finance.read", 1_800_000_000_000), false);
  assert.equal(isApiKeyUsable({ ...row, status: "rotated" }, "esg.read", 1_800_000_000_000), false);
  assert.equal(isApiKeyUsable(
    { ...row, expires_at: "2020-01-01T00:00:00.000Z" }, "esg.read", 1_800_000_000_000,
  ), false);
});

test("PKCE usa S256 con el vector conocido de RFC 7636", async () => {
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  assert.equal(await pkceChallenge(verifier), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  assert.equal(generatePkceVerifier(new Uint8Array(32).fill(3)).length, 43);
  await assert.rejects(() => pkceChallenge("corto"), /Verificador PKCE/);
});

test("la URL de autorización exige HTTPS y fija PKCE, state y nonce", async () => {
  const url = await buildAuthorizationUrl({
    authorizationEndpoint: "https://idp.example.com/authorize",
    clientId: "erp-client",
    redirectUri: "https://erp.fenloravisual.com/negocio/api/sso/callback",
    state: "state-1", nonce: "nonce-1", codeChallenge: "challenge-1",
  });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("response_type"), "code");
  assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
  assert.equal(parsed.searchParams.get("state"), "state-1");
  assert.equal(parsed.searchParams.get("nonce"), "nonce-1");
  await assert.rejects(() => buildAuthorizationUrl({
    authorizationEndpoint: "http://idp.example.com/authorize",
    clientId: "erp-client", redirectUri: "https://erp.fenloravisual.com/cb",
    state: "s", nonce: "n", codeChallenge: "c",
  }), /HTTPS/);
});

test("los claims OIDC se validan completos y sin auto-provisión", () => {
  const claims = {
    iss: "https://idp.example.com", aud: "erp-client", azp: "erp-client",
    nonce: "nonce-1", exp: 1_800_003_600, iat: 1_800_000_000,
    email: "SEBASMON1611@GMAIL.COM", email_verified: true,
  };
  const base = { issuer: "https://idp.example.com", audience: "erp-client", nonce: "nonce-1", nowSeconds: 1_800_000_000 };
  assert.equal(validateIdClaims(claims, base), "sebasmon1611@gmail.com");
  assert.throws(() => validateIdClaims({ ...claims, iss: "https://otro.example.com" }, base), /Emisor/);
  assert.throws(() => validateIdClaims({ ...claims, aud: "otro-cliente" }, base), /Audiencia/);
  assert.throws(() => validateIdClaims({ ...claims, nonce: "otro" }, base), /Nonce/);
  assert.throws(() => validateIdClaims({ ...claims, email_verified: false }, base), /correo verificado/);
  assert.throws(() => validateIdClaims({ ...claims, exp: 1_799_999_999 }, base), /expirado/);
  assert.throws(() => validateIdClaims({ ...claims, azp: "otro-cliente" }, base), /Cliente/);
});

test("OIDC queda desactivado si falta cualquier variable de configuración", () => {
  const complete = {
    OIDC_ISSUER: "https://idp.example.com", OIDC_AUDIENCE: "erp-client",
    OIDC_CLIENT_ID: "erp-client", OIDC_JWKS_URL: "https://idp.example.com/certs",
    OIDC_AUTHORIZATION_ENDPOINT: "https://idp.example.com/authorize",
    OIDC_TOKEN_ENDPOINT: "https://idp.example.com/token",
    OIDC_REDIRECT_URI: "https://erp.fenloravisual.com/negocio/api/sso/callback",
  };
  assert.equal(oidcConfigFromEnv(complete).configured, true);
  assert.equal(oidcConfigFromEnv({ ...complete, OIDC_CLIENT_SECRET: "no-debe-ser-requerido" }).configured, true);
  assert.equal(oidcConfigFromEnv({ ...complete, OIDC_AUDIENCE: "" }).configured, false);
  assert.equal(decodeBase64Url(encodeBase64Url("hola")), "hola");
});
