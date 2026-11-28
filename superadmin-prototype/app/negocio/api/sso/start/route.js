// Inicio del flujo OIDC/OAuth2 con PKCE. La configuración viene solo de env;
// si no está completa, el SSO permanece desactivado y no se inventa un IdP.

import { NextResponse } from "next/server";
import {
  SSO_STATE_COOKIE, createSsoState, ssoConfig, ssoCookieOptions,
} from "../../../../../lib/sso";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const { configured, config } = ssoConfig();
  if (!configured) {
    return NextResponse.redirect(new URL("/negocio?error=sso_no_configurado", request.url));
  }
  try {
    const state = await createSsoState({ config, secret: process.env.SUPERADMIN_KEY });
    const response = NextResponse.redirect(state.authorizationUrl);
    response.cookies.set({
      ...ssoCookieOptions(request),
      name: SSO_STATE_COOKIE,
      value: state.cookie,
    });
    return response;
  } catch {
    return NextResponse.redirect(new URL("/negocio?error=sso_failed", request.url));
  }
}
