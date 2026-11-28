// Administración de integraciones del Ultra ERP: API keys, suscripciones de
// webhook y entregas. Lectura con finance.view; escritura con journal.post.
// El tenant siempre viene de la sesión; los secretos nunca entran por el body.

import { NextResponse } from "next/server";
import { dbEnabled } from "../../../../../lib/db";
import { resolveBusinessContext } from "../../../../../lib/tenant-context";
import { hasPermission, requirePermission, writeAudit } from "../../../../../lib/erp/permissions";
import { accountingError } from "../../../../../lib/ultra/accounting-service";
import { createIntegrationsService } from "../../../../../lib/ultra/integrations-service";
import { ssoConfig } from "../../../../../lib/sso";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const VIEWS = new Set(["keys", "subscriptions", "deliveries", "status"]);
const ACTIONS = new Set(["key", "rotate", "revoke", "subscription", "disable", "publish", "deliver"]);

function serviceFor(ctx) {
  return createIntegrationsService({
    role: ctx.identity.role,
    actorId: ctx.identity.user_id || "",
  });
}

function safeBody(error) {
  const safe = accountingError(error);
  return NextResponse.json({ error: safe.publicMessage }, { status: safe.status });
}

export async function GET(request) {
  if (!dbEnabled) return NextResponse.json({ error: "Sin base de datos" }, { status: 503 });
  const ctx = await resolveBusinessContext(request);
  if (ctx.error) {
    const { status, ...body } = ctx.error;
    return NextResponse.json(body, { status });
  }
  if (!(await hasPermission(ctx, "finance.view"))) {
    return NextResponse.json({ error: "No tienes permiso para ver integraciones." }, { status: 403 });
  }

  const view = String(request.nextUrl.searchParams.get("view") || "keys");
  if (!VIEWS.has(view)) return NextResponse.json({ error: "Vista no soportada" }, { status: 400 });
  const limit = request.nextUrl.searchParams.get("limit");

  try {
    const service = serviceFor(ctx);
    const tenantId = ctx.identity.tenant_id;
    if (view === "keys") return NextResponse.json({ keys: await service.listApiKeys(tenantId, limit) });
    if (view === "subscriptions") {
      return NextResponse.json({ subscriptions: await service.listSubscriptions(tenantId, limit) });
    }
    if (view === "deliveries") {
      return NextResponse.json({ deliveries: await service.listDeliveries(tenantId, limit) });
    }
    const config = ssoConfig();
    return NextResponse.json({
      status: {
        oidcConfigured: config.configured,
        webhookHostsConfigured: Boolean(process.env.INTEGRATION_ALLOWED_HOSTS),
      },
    });
  } catch (error) {
    return safeBody(error);
  }
}

export async function POST(request) {
  if (!dbEnabled) return NextResponse.json({ error: "Sin base de datos" }, { status: 503 });
  const ctx = await resolveBusinessContext(request);
  if (ctx.error) {
    const { status, ...body } = ctx.error;
    return NextResponse.json(body, { status });
  }

  let body = {};
  try { body = (await request.json()) || {}; } catch {
    return NextResponse.json({ error: "Datos inválidos" }, { status: 400 });
  }
  const action = String(body.action || "");
  if (!ACTIONS.has(action)) return NextResponse.json({ error: "Acción no soportada" }, { status: 400 });

  try {
    await requirePermission(ctx, "journal.post");
    const service = serviceFor(ctx);
    const tenantId = ctx.identity.tenant_id;

    if (action === "key") {
      const created = await service.createApiKey(tenantId, body);
      await writeAudit(ctx, "ultra.integration.key.create", "apiKey", created.apiKey.id, {
        key_env: created.apiKey.key_env, scopes: created.apiKey.scopes,
      });
      // La clave en claro viaja una sola vez en esta respuesta; no se audita.
      return NextResponse.json({ key: created.apiKey, secret: created.secret }, { status: 201 });
    }

    if (action === "rotate") {
      const rotated = await service.rotateApiKey(tenantId, body.id, body);
      await writeAudit(ctx, "ultra.integration.key.rotate", "apiKey", rotated.apiKey.id, {
        previous: rotated.previous.id, expires_at: rotated.previous.expires_at,
      });
      return NextResponse.json({ key: rotated.apiKey, previous: rotated.previous, secret: rotated.secret }, { status: 201 });
    }

    if (action === "revoke") {
      const revoked = await service.revokeApiKey(tenantId, body.id);
      await writeAudit(ctx, "ultra.integration.key.revoke", "apiKey", revoked.id, { status: revoked.status });
      return NextResponse.json({ key: revoked });
    }

    if (action === "subscription") {
      const subscription = await service.createSubscription(tenantId, body);
      await writeAudit(ctx, "ultra.integration.subscription.create", "webhookSubscription", subscription.id, {
        code: subscription.code, endpoint: subscription.endpoint,
        event_types: subscription.event_types, secret_ref: subscription.secret_ref,
      });
      return NextResponse.json({ subscription }, { status: 201 });
    }

    if (action === "disable") {
      const subscription = await service.disableSubscription(tenantId, body.id);
      await writeAudit(ctx, "ultra.integration.subscription.disable", "webhookSubscription", subscription.id, {
        code: subscription.code,
      });
      return NextResponse.json({ subscription });
    }

    if (action === "publish") {
      const published = await service.publishEvent(tenantId, body);
      await writeAudit(ctx, "ultra.integration.event.publish", "eventEnvelope", published.envelope_id, {
        event_id: published.event_id, event_type: body.event_type, deliveries: published.deliveries.length,
      });
      return NextResponse.json({ published }, { status: 201 });
    }

    const result = await service.deliverPending(tenantId, body);
    await writeAudit(ctx, "ultra.integration.webhook.deliver", "eventDelivery", "", result);
    return NextResponse.json({ result });
  } catch (error) {
    return safeBody(error);
  }
}
