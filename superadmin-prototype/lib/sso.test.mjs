import test from "node:test";
import assert from "node:assert/strict";
import { createSsoState, readSsoState, ssoConfig, ssoCookieOptions } from "./sso.js";

const SECRET = "secreto-de-estado-solo-prueba";
const CONFIG = {
  issuer: "https://idp.example.com",
  audience: "erp-client",
  clientId: "erp-client",
  jwksUrl: "https://idp.example.com/certs",
  authorizationEndpoint: "https://idp.example.com/authorize",
  tokenEndpoint: "https://idp.example.com/token",
  redirectUri: "https://erp.fenloravisual.com/negocio/api/sso/callback",
};

test("el state SSO está firmado, expira y no se acepta con otra clave", async () => {
  const state = await createSsoState({ config: CONFIG, secret: SECRET, nowSeconds: 1_800_000_000 });
  const parsed = new URL(state.authorizationUrl);
  assert.equal(parsed.searchParams.get("state"), state.state);
  assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
  assert.equal(parsed.searchParams.get("nonce"), state.nonce);
  const recovered = await readSsoState(state.cookie, SECRET, 1_800_000_001);
  assert.deepEqual(recovered, {
    state: state.state, nonce: state.nonce, verifier: state.verifier,
    iat: 1_800_000_000, exp: 1_800_000_600,
  });
  assert.equal(await readSsoState(state.cookie, "otro-secreto", 1_800_000_001), null);
  assert.equal(await readSsoState(state.cookie, SECRET, 1_800_000_601), null);
  assert.equal(await readSsoState(`${state.cookie}x`, SECRET, 1_800_000_001), null);
});

test("la cookie de estado es httpOnly y queda limitada a las rutas SSO", () => {
  const options = ssoCookieOptions({ url: "https://erp.fenloravisual.com/negocio" });
  assert.equal(options.httpOnly, true);
  assert.equal(options.secure, true);
  assert.equal(options.path, "/negocio/api/sso");
  assert.equal(typeof ssoConfig().configured, "boolean");
});
