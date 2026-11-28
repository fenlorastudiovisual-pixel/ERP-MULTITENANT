// Feed de solo lectura para integraciones externas. Se autentica con API key
// Bearer, nunca con el body, y cada consulta corre con el rol RLS `api_key`.
// No expone escritura, ni datos de otros tenants, ni claves.

import { NextResponse } from "next/server";
import { dbEnabled, runAsTenant } from "../../../../../lib/db";
import { resolveApiKey } from "../../../../../lib/ultra/api-key-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SCOPE_BY_VIEW = {
  balances: "finance.read",
  esg: "esg.read",
  workflows: "workflow.read",
  deliveries: "integration.read",
};

export async function GET(request) {
  if (!dbEnabled) return NextResponse.json({ error: "Sin base de datos" }, { status: 503 });
  const view = String(request.nextUrl.searchParams.get("view") || "balances");
  const scope = SCOPE_BY_VIEW[view];
  if (!scope) return NextResponse.json({ error: "Vista no soportada" }, { status: 400 });

  const auth = await resolveApiKey(request, scope);
  if (auth.error) {
    const { status, ...body } = auth.error;
    return NextResponse.json(body, { status });
  }

  const tenantId = auth.tenantId;
  const reader = (build) => runAsTenant(tenantId, build, "api_key", auth.actorId);

  try {
    if (view === "balances") {
      const rows = await reader((tx) => tx`
        select ledger_id::text as ledger_id, currency,
               sum(total_debit)::float as debit,
               sum(total_credit)::float as credit,
               count(*)::int as entries
        from public.erp_derived_entries
        where tenant_id = ${tenantId}::uuid and status = 'posted'
        group by ledger_id, currency
        order by ledger_id, currency
      `);
      return NextResponse.json({ view, balances: rows });
    }

    if (view === "esg") {
      const rows = await reader((tx) => tx`
        select period, payload, created_at::text as created_at
        from public.erp_esg_reports
        where tenant_id = ${tenantId}::uuid
        order by created_at desc
        limit 1
      `);
      return NextResponse.json({ view, report: rows[0] || null });
    }

    if (view === "workflows") {
      const rows = await reader((tx) => tx`
        select state, status, count(*)::int as n
        from public.erp_workflow_instances
        where tenant_id = ${tenantId}::uuid
        group by state, status
        order by state, status
      `);
      return NextResponse.json({ view, workflows: rows });
    }

    const rows = await reader((tx) => tx`
      select d.id::text as id, d.status, d.attempts,
             d.delivered_at::text as delivered_at, e.event_type
      from public.erp_event_deliveries d
      join public.erp_event_envelope e on e.id = d.envelope_id and e.tenant_id = d.tenant_id
      where d.tenant_id = ${tenantId}::uuid
      order by d.created_at desc
      limit 50
    `);
    return NextResponse.json({ view, deliveries: rows });
  } catch {
    return NextResponse.json({ error: "No se pudo leer el feed" }, { status: 503 });
  }
}
