// Verificación de Fase 3B en la BD del ERP. Solo usa el tenant piloto.
// No imprime secretos ni escribe datos inventados: la gobernanza se deriva
// de tablas reales y el reporte guarda sus brechas explícitas.

import { runAsSuperAdmin, runAsTenant } from "../lib/db.js";
import { createEsgService } from "../lib/ultra/esg-service.js";

const TENANT = "76fa9913-4ee3-40c4-bd43-ff300ad78d61";
const PERIOD = "2026-11";

try {
  const service = createEsgService({ role: "owner", actorId: "" });
  const derived = await service.deriveGovernance(TENANT, PERIOD);
  const report = await service.saveReport(TENANT, PERIOD);
  const metrics = await service.listMetrics(TENANT);

  const salesRows = await runAsTenant(TENANT, (tx) => tx`
    select count(*)::int as n from public.erp_esg_metrics
  `, "sales");

  const rlsRows = await runAsSuperAdmin((tx) => tx`
    select
      c.relname as table_name,
      c.relrowsecurity as rls,
      c.relforcerowsecurity as forced
    from pg_class c
    where c.oid in (
      to_regclass('public.erp_esg_metrics'),
      to_regclass('public.erp_esg_observations'),
      to_regclass('public.erp_esg_reports')
    )
    order by c.relname
  `);

  console.log(JSON.stringify({
    period: PERIOD,
    metrics: metrics.map((item) => `${item.code} (${item.dimension}/${item.unit}/${item.source_kind})`),
    counts: derived.counts,
    observations: derived.observations.map((item) => ({
      code: item.metric_code,
      value: item.value,
      source_ref: item.source_ref,
      measured_at: item.measured_at,
    })),
    report: {
      id: report.id,
      coverage: report.coverage,
      co2e_total: report.co2e_total,
      gaps: report.gaps,
      rows: report.rows.map((row) => `${row.metric_code}=${row.value} ${row.unit}`),
    },
    sales_metric_visibility: salesRows[0]?.n,
    rls: rlsRows.map((row) => `${row.table_name}:rls=${row.rls},forced=${row.forced}`),
  }, null, 2));
} catch (error) {
  console.error("No se pudo verificar ESG:", error?.message || String(error));
  process.exit(1);
}
