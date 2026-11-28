// Servidor únicamente. Persiste definiciones y observaciones ESG, deriva
// gobernanza de tablas reales del ERP y genera reportes con brechas explícitas.
// Nunca ejecuta DDL, nunca toma el tenant del body y nunca inventa datos.

import { randomUUID } from "node:crypto";
import {
  buildEsgReport,
  compareEsgPeriods,
  defineMetric,
  deriveGovernanceObservations,
  validateObservation,
} from "./esg.js";
import { accountingError } from "./accounting-service.js";
import { uuidOrNull } from "./workflow-store.js";

async function defaultRunner(tenantId, build, role, actorId) {
  const { runAsTenant } = await import("../db.js");
  return runAsTenant(tenantId, build, role, actorId);
}

const json = (value) => JSON.stringify(value ?? {});
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  error.publicMessage = message;
  return error;
}

function clampLimit(value, fallback = 100, max = 1000) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(Math.floor(parsed), max)
    : fallback;
}

function assertPeriod(period, label = "periodo") {
  const value = String(period || "");
  if (!PERIOD_RE.test(value)) throw fail(422, `${label} debe tener formato YYYY-MM`);
  return value;
}

function periodBounds(period) {
  const [year, month] = String(period).split("-").map(Number);
  const start = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`;
  const endYear = month === 12 ? year + 1 : year;
  const endMonth = month === 12 ? 1 : month + 1;
  return { start, end: `${String(endYear).padStart(4, "0")}-${String(endMonth).padStart(2, "0")}-01` };
}

function periodEndDate(period) {
  const { end } = periodBounds(period);
  return new Date(Date.parse(`${end}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
}

export function createEsgService({ runner = defaultRunner, role = "tenant_user", actorId = "" } = {}) {
  if (typeof runner !== "function") throw new Error("createEsgService: runner inválido");
  const query = (tenantId, build) => runner(tenantId, build, role, actorId);

  async function listMetrics(tenantId, limit) {
    return query(tenantId, (tx) => tx`
      select id::text as id, code, name, dimension, unit,
             scope, source_kind, aggregation, factor::float as factor,
             factor_source_ref, status, created_at
      from public.erp_esg_metrics
      where tenant_id = ${tenantId}::uuid
      order by dimension, code
      limit ${clampLimit(limit)}::int
    `);
  }

  async function getMetric(tenantId, input = {}) {
    const id = uuidOrNull(input.id || input.metricId);
    const code = String(input.code || "").trim();
    if (!id && !code) throw fail(422, "Indica metricId o code de la métrica");
    const rows = await query(tenantId, (tx) => tx`
      select id::text as id, code, name, dimension, unit,
             scope, source_kind, aggregation, factor::float as factor,
             factor_source_ref, status
      from public.erp_esg_metrics
      where tenant_id = ${tenantId}::uuid
        and (${id}::uuid is null or id = ${id}::uuid)
        and (${code} = '' or code = ${code})
      limit 2
    `);
    if (!rows.length) throw fail(404, "Métrica ESG no encontrada");
    if (rows.length > 1) throw fail(422, "La métrica es ambigua; indica el id");
    return rows[0];
  }

  async function saveMetric(tenantId, input = {}) {
    const metric = defineMetric({ ...input, tenant_id: tenantId });
    const id = randomUUID();
    const [row] = await query(tenantId, (tx) => tx`
      insert into public.erp_esg_metrics
        (id, tenant_id, code, name, dimension, unit, scope, source_kind,
         aggregation, factor, factor_source_ref, status)
      values
        (${id}::uuid, ${tenantId}::uuid, ${metric.code}, ${metric.name},
         ${metric.dimension}, ${metric.unit}, ${metric.scope},
         ${metric.source_kind}, ${metric.aggregation},
         ${metric.factor}::numeric, ${metric.factor_source_ref}, ${metric.status})
      on conflict (tenant_id, code) do update set
        name = excluded.name,
        unit = excluded.unit,
        scope = excluded.scope,
        source_kind = excluded.source_kind,
        aggregation = excluded.aggregation,
        factor = excluded.factor,
        factor_source_ref = excluded.factor_source_ref,
        status = excluded.status
      returning id::text as id
    `);
    return { ...metric, id: row.id };
  }

  async function listObservations(tenantId, period, limit) {
    return query(tenantId, (tx) => tx`
      select o.id::text as id, o.metric_id::text as metric_id,
             m.code as metric_code, o.period, o.value::float as value,
             o.measured_at::text as measured_at, o.source_ref, o.source_kind,
             o.entity_id::text as entity_id, o.created_at
      from public.erp_esg_observations o
      join public.erp_esg_metrics m
        on m.id = o.metric_id and m.tenant_id = o.tenant_id
      where o.tenant_id = ${tenantId}::uuid
        and (${String(period || "")} = '' or o.period = ${String(period || "")})
      order by o.period desc, o.measured_at desc, m.code
      limit ${clampLimit(limit)}::int
    `);
  }

  async function saveObservation(tenantId, input = {}) {
    const metric = await getMetric(tenantId, input);
    const observation = validateObservation({ ...input, metric });
    const [row] = await query(tenantId, (tx) => tx`
      insert into public.erp_esg_observations
        (tenant_id, metric_id, period, value, measured_at, source_ref, source_kind, entity_id)
      values
        (${tenantId}::uuid, ${metric.id}::uuid, ${observation.period},
         ${observation.value}::numeric, ${observation.measured_at}::date,
         ${observation.source_ref}, ${observation.source_kind},
         ${uuidOrNull(observation.entity_id)}::uuid)
      on conflict (tenant_id, metric_id, period, source_ref) do update set
        value = excluded.value,
        measured_at = excluded.measured_at,
        source_kind = excluded.source_kind
      returning id::text as id
    `);
    return { ...observation, id: row.id, metric_id: metric.id };
  }

  /**
   * Cuenta eventos, asientos balanceados y cierres posteados en el periodo.
   * Cero significa "ninguna fila", nunca "dato estimado".
   */
  async function deriveGovernance(tenantId, period) {
    const normalized = assertPeriod(period);
    const { start, end } = periodBounds(normalized);
    const counts = await query(tenantId, (tx) => [
      tx`
        select count(*)::float as n from public.erp_audit_events
        where tenant_id = ${tenantId}::uuid
          and occurred_at >= ${start}::date and occurred_at < ${end}::date
      `,
      tx`
        select count(*)::float as n from public.erp_derived_entries
        where tenant_id = ${tenantId}::uuid
          and entry_date >= ${start}::date and entry_date < ${end}::date
          and total_debit = total_credit
      `,
      tx`
        select count(*)::float as n from public.erp_workflow_instances
        where tenant_id = ${tenantId}::uuid and state = 'posted'
          and created_at >= ${start}::date and created_at < ${end}::date
      `,
    ]);
    // runAsTenant devuelve un resultado por query; cada resultado es un array
    // de filas. count(*) siempre trae una sola fila con alias `n`.
    const [auditEvents, balancedEntries, postedClosures] = counts.map(
      (rows) => Number(rows?.[0]?.n) || 0,
    );
    const items = deriveGovernanceObservations({
      audit_events: auditEvents,
      balanced_entries: balancedEntries,
      posted_closures: postedClosures,
      period: normalized,
      measured_at: periodEndDate(normalized),
    });
    const saved = [];
    // deriveGovernanceObservations devuelve metric_code; saveObservation resuelve
    // la métrica por `code`, así que hay que pasar ese campo explícitamente.
    for (const item of items) {
      saved.push(await saveObservation(tenantId, { ...item, code: item.metric_code }));
    }
    return { period: normalized, counts: { auditEvents, balancedEntries, postedClosures }, observations: saved };
  }

  async function buildReportFor(tenantId, period) {
    const normalized = assertPeriod(period);
    const [metrics, observations] = await query(tenantId, (tx) => [
      tx`
        select id::text as id, code, name, dimension, unit,
               scope, source_kind, aggregation, factor::float as factor,
               factor_source_ref, status
        from public.erp_esg_metrics
        where tenant_id = ${tenantId}::uuid and status = 'active'
      `,
      tx`
        select o.id::text as id, o.metric_id::text as metric_id,
               m.code as metric_code, o.period, o.value::float as value,
               o.measured_at::text as measured_at, o.source_ref, o.source_kind,
               o.entity_id::text as entity_id, o.created_at
        from public.erp_esg_observations o
        join public.erp_esg_metrics m
          on m.id = o.metric_id and m.tenant_id = o.tenant_id
        where o.tenant_id = ${tenantId}::uuid and o.period = ${normalized}
      `,
    ]);
    return buildEsgReport({ metrics, observations, period: normalized, generated_at: periodEndDate(normalized) });
  }

  async function saveReport(tenantId, period) {
    const normalized = assertPeriod(period);
    const report = await buildReportFor(tenantId, normalized);
    const [row] = await query(tenantId, (tx) => tx`
      insert into public.erp_esg_reports (tenant_id, period, payload)
      values (${tenantId}::uuid, ${normalized}, ${json(report)}::jsonb)
      on conflict (tenant_id, period) do update set payload = excluded.payload
      returning id::text as id
    `);
    return { id: row.id, ...report };
  }

  async function listReports(tenantId, limit) {
    return query(tenantId, (tx) => tx`
      select id::text as id, period, payload, created_at
      from public.erp_esg_reports
      where tenant_id = ${tenantId}::uuid
      order by period desc
      limit ${clampLimit(limit, 24)}::int
    `);
  }

  async function comparePeriods(tenantId, from, to) {
    const fromPeriod = assertPeriod(from, "periodo inicial");
    const toPeriod = assertPeriod(to, "periodo final");
    const [metrics, observations] = await query(tenantId, (tx) => [
      tx`
        select id::text as id, code, name, dimension, unit,
               aggregation, factor::float as factor, factor_source_ref
        from public.erp_esg_metrics
        where tenant_id = ${tenantId}::uuid and status = 'active'
      `,
      tx`
        select o.id::text as id, o.metric_id::text as metric_id,
               m.code as metric_code, o.period, o.value::float as value,
               o.measured_at::text as measured_at, o.source_ref, o.source_kind
        from public.erp_esg_observations o
        join public.erp_esg_metrics m
          on m.id = o.metric_id and m.tenant_id = o.tenant_id
        where o.tenant_id = ${tenantId}::uuid and o.period in (${fromPeriod}, ${toPeriod})
      `,
    ]);
    return compareEsgPeriods({ metrics, observations, from: fromPeriod, to: toPeriod });
  }

  return {
    listMetrics,
    getMetric,
    saveMetric,
    listObservations,
    saveObservation,
    deriveGovernance,
    buildReportFor,
    saveReport,
    listReports,
    comparePeriods,
  };
}

export { accountingError };
