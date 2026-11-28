// ESG del Ultra ERP: definiciones, observaciones trazables, gobernanza
// derivada de tablas reales y reportes con brechas explícitas.
// Lectura con finance.view; escritura con journal.post. El tenant siempre
// viene de la sesión, nunca del body.

import { NextResponse } from "next/server";
import { dbEnabled } from "../../../../../lib/db";
import { resolveBusinessContext } from "../../../../../lib/tenant-context";
import { hasPermission, requirePermission, writeAudit } from "../../../../../lib/erp/permissions";
import { accountingError, createEsgService } from "../../../../../lib/ultra/esg-service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ACTIONS = new Set(["metric", "observation", "report", "derive"]);
const VIEWS = new Set(["metrics", "observations", "report", "reports", "comparison"]);

function serviceFor(ctx) {
  return createEsgService({
    role: ctx.identity.role,
    actorId: ctx.identity.user_id || "",
  });
}

function currentPeriod() {
  return new Date().toISOString().slice(0, 7);
}

export async function GET(request) {
  if (!dbEnabled) return NextResponse.json({ error: "Sin base de datos" }, { status: 503 });
  const ctx = await resolveBusinessContext(request);
  if (ctx.error) {
    const { status, ...body } = ctx.error;
    return NextResponse.json(body, { status });
  }
  if (!(await hasPermission(ctx, "finance.view"))) {
    return NextResponse.json({ error: "No tienes permiso para ver información ESG." }, { status: 403 });
  }

  const params = request.nextUrl.searchParams;
  const view = String(params.get("view") || "metrics");
  if (!VIEWS.has(view)) {
    return NextResponse.json({ error: "Vista no soportada" }, { status: 400 });
  }

  const tenantId = ctx.identity.tenant_id;
  const period = String(params.get("period") || currentPeriod());

  try {
    const service = serviceFor(ctx);
    if (view === "observations") {
      return NextResponse.json({
        period,
        observations: await service.listObservations(tenantId, period, params.get("limit")),
      });
    }
    if (view === "report") {
      return NextResponse.json({ report: await service.buildReportFor(tenantId, period) });
    }
    if (view === "reports") {
      return NextResponse.json({ reports: await service.listReports(tenantId, params.get("limit")) });
    }
    if (view === "comparison") {
      const comparison = await service.comparePeriods(
        tenantId,
        params.get("from"),
        params.get("to") || currentPeriod(),
      );
      return NextResponse.json({ comparison });
    }
    return NextResponse.json({ metrics: await service.listMetrics(tenantId, params.get("limit")) });
  } catch (error) {
    const safe = accountingError(error);
    return NextResponse.json({ error: safe.publicMessage }, { status: safe.status });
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
  if (!ACTIONS.has(action)) {
    return NextResponse.json({ error: "Acción no soportada" }, { status: 400 });
  }

  try {
    await requirePermission(ctx, "journal.post");
    const service = serviceFor(ctx);
    const tenantId = ctx.identity.tenant_id;

    if (action === "metric") {
      const saved = await service.saveMetric(tenantId, body);
      await writeAudit(ctx, "ultra.esg.metric.save", "esgMetric", saved.id, {
        code: saved.code, dimension: saved.dimension, unit: saved.unit,
      });
      return NextResponse.json({ metric: saved }, { status: 201 });
    }

    if (action === "observation") {
      const saved = await service.saveObservation(tenantId, body);
      await writeAudit(ctx, "ultra.esg.observation.save", "esgObservation", saved.id, {
        code: saved.metric_code, period: saved.period, source_kind: saved.source_kind,
      });
      return NextResponse.json({ observation: saved }, { status: 201 });
    }

    if (action === "report") {
      const saved = await service.saveReport(tenantId, body.period);
      await writeAudit(ctx, "ultra.esg.report.save", "esgReport", saved.id, {
        period: saved.period, covered: saved.coverage?.covered, gaps: saved.gaps?.length,
      });
      return NextResponse.json({ report: saved }, { status: 201 });
    }

    const derived = await service.deriveGovernance(tenantId, body.period);
    await writeAudit(ctx, "ultra.esg.governance.derive", "esgObservation", derived.observations[0]?.id || "", {
      period: derived.period, counts: derived.counts, observations: derived.observations.length,
    });
    return NextResponse.json({ derived }, { status: 201 });
  } catch (error) {
    const safe = accountingError(error);
    return NextResponse.json({ error: safe.publicMessage }, { status: safe.status });
  }
}
