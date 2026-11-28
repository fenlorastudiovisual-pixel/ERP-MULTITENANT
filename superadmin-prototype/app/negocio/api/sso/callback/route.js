// Callback OIDC: valida state firmado, canjea el código con PKCE, verifica el
// id_token contra JWKS y emite la sesión local habitual. No auto-provisiona.
// Si el usuario tiene MFA, debe entrar con contraseña + TOTP.

import { NextResponse } from "next/server";
import {
  SSO_STATE_COOKIE, exchangeAuthorizationCode, readSsoState,
  resolveSsoIdentity, ssoConfig, ssoCookieOptions, verifyIdToken,
} from "../../../../../lib/sso";
import {
  TENANT_SESSION_COOKIE, createTenantSession, getTenantMfa,
  registerSuccessfulLogin, tenantCookieOptions,
} from "../../../../../lib/auth";
import { constantTimeEqual } from "../../../../../lib/ultra/integrations";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function fail(request, reason = "sso_failed") {
  return NextResponse.redirect(new URL(`/negocio?error=${reason}`, request.url));
}

export async function GET(request) {
  const { configured, config } = ssoConfig();
  if (!configured) return fail(request, "sso_no_configurado");

  const params = request.nextUrl.searchParams;
  const code = params.get("code");
  const stateFromUrl = params.get("state");
  const cookie = request.cookies.get(SSO_STATE_COOKIE)?.value;
  if (!code || !stateFromUrl || !cookie) return fail(request);

  const state = await readSsoState(cookie, process.env.SUPERADMIN_KEY);
  if (!state || !constantTimeEqual(stateFromUrl, state.state)) return fail(request);

  try {
    const tokens = await exchangeAuthorizationCode({ config, code, verifier: state.verifier });
    const email = await verifyIdToken(tokens.id_token, { config, nonce: state.nonce });
    const resolved = await resolveSsoIdentity(email);
    if (!resolved) return fail(request, "sso_sin_vinculo");

    const mfa = await getTenantMfa(resolved.identity.user_id);
    if (mfa?.enabled) return fail(request, "sso_mfa");

    await registerSuccessfulLogin(resolved.user.id, null);
    const token = await createTenantSession({
      sub: resolved.user.id,
      email: resolved.user.email,
      tenantId: resolved.identity.tenant_id,
      role: resolved.identity.role === "owner" ? "tenant_owner" : "tenant_user",
      epoch: resolved.user.epoch,
    });

    const response = NextResponse.redirect(new URL("/negocio", request.url));
    response.cookies.set({
      ...tenantCookieOptions(request),
      name: TENANT_SESSION_COOKIE,
      value: token,
    });
    response.cookies.set({
      ...ssoCookieOptions(request),
      name: SSO_STATE_COOKIE,
      value: "",
      maxAge: 0,
    });
    return response;
  } catch {
    return fail(request);
  }
}
