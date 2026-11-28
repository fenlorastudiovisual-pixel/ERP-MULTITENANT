// Asientos contables del libro único. Solo lectura; los asientos se generan desde documentos.

import { NextResponse } from "next/server";
import { dbEnabled, runAsTenant } from "../../../../../lib/db";
import { resolveBusinessContext } from "../../../../../lib/tenant-context";
import { hasPermission } from "../../../../../lib/erp/permissions";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  if (!dbEnabled) return NextResponse.json({ error: "Sin base de datos" }, { status: 503 });
  const ctx = await resolveBusinessContext(request);
  if (ctx.error) {
    const { status, ...body } = ctx.error;
    return NextResponse.json(body, { status });
  }
  if (!(await hasPermission(ctx, "finance.view"))) {
    return NextResponse.json({ error: "No tienes permiso para ver finanzas." }, { status: 403 });
  }
  const tenantId = ctx.identity.tenant_id;
  try {
    const [entries, accounts] = await runAsTenant(tenantId, (tx) => [
      tx`
        select je.id::text as id, je.number, je.entry_date, je.description, je.source_type,
               je.total_debit::float as total_debit, je.total_credit::float as total_credit, je.status,
               coalesce(detail.lines, '[]'::json) as lines
        from public.journal_entries je
        left join lateral (
          select json_agg(json_build_object(
            'id', jl.id::text,
            'account_code', a.code,
            'account_name', a.name,
            'account_type', a.account_type,
            'debit', jl.debit::float,
            'credit', jl.credit::float,
            'partner', p.name,
            'ref_type', jl.ref_type,
            'line_order', jl.line_order
          ) order by jl.line_order) as lines
          from public.journal_lines jl
          join public.accounts a on a.id = jl.account_id
          left join public.partners p on p.id = jl.partner_id
          where jl.entry_id = je.id
        ) detail on true
        where je.tenant_id = ${tenantId}::uuid
        order by je.entry_date desc, je.created_at desc limit 60
      `,
      tx`
        select code, name, account_type from public.accounts
        where tenant_id = ${tenantId}::uuid and active order by code
      `,
    ], ctx.identity.role, ctx.identity.user_id);
    return NextResponse.json({ entries, accounts });
  } catch (error) {
    return NextResponse.json({ error: error?.message || String(error) }, { status: 500 });
  }
}
