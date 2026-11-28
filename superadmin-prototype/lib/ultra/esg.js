// ESG sin datos inventados. Motor puro: no consulta la BD ni decide permisos.
// Toda observación exige una fuente verificable; los factores de emisión solo
// se aplican si traen su propia referencia. Nunca se rellena un dato ausente.

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const ESG_DIMENSIONS = Object.freeze(["environmental", "social", "governance"]);
export const ESG_UNITS = Object.freeze([
  "kwh", "m3", "kg", "kgco2e", "units", "hours", "persons", "count", "ratio", "cop",
]);
export const ESG_SCOPES = Object.freeze(["scope1", "scope2", "scope3"]);
export const ESG_SOURCE_KINDS = Object.freeze(["measured", "derived"]);
export const ESG_AGGREGATIONS = Object.freeze(["sum", "average", "last"]);
export const GOVERNANCE_METRIC_CODES = Object.freeze([
  "gov.audit_events",
  "gov.balanced_entries",
  "gov.posted_closures",
]);

function fail(message) {
  const error = new Error(message);
  error.status = 400;
  error.publicMessage = message;
  return error;
}

/** Definición de métrica. No crea observaciones ni valores. */
export function defineMetric({
  tenant_id,
  code,
  name,
  dimension,
  unit,
  scope = null,
  source_kind = "measured",
  aggregation = "sum",
  factor = null,
  factor_source_ref = null,
  status = "active",
} = {}) {
  if (!tenant_id || !code || !name) throw fail("defineMetric: tenant_id, code y name requeridos");
  if (!ESG_DIMENSIONS.includes(String(dimension))) throw fail(`Dimensión ESG inválida: ${dimension}`);
  if (!ESG_UNITS.includes(String(unit))) throw fail(`Unidad ESG inválida: ${unit}`);
  if (scope !== null && !ESG_SCOPES.includes(String(scope))) throw fail(`Scope inválido: ${scope}`);
  if (!ESG_SOURCE_KINDS.includes(String(source_kind))) throw fail(`Tipo de fuente inválido: ${source_kind}`);
  if (!ESG_AGGREGATIONS.includes(String(aggregation))) throw fail(`Agregación inválida: ${aggregation}`);
  if (!["active", "inactive"].includes(String(status))) throw fail(`Estado inválido: ${status}`);
  if (factor !== null) {
    const parsed = Number(factor);
    if (!Number.isFinite(parsed) || parsed < 0) throw fail("El factor de emisión debe ser un número >= 0");
    if (!String(factor_source_ref || "").trim()) {
      throw fail("Todo factor de emisión exige factor_source_ref verificable");
    }
  }
  return Object.freeze({
    id: null,
    tenant_id,
    code: String(code),
    name: String(name),
    dimension: String(dimension),
    unit: String(unit),
    scope: scope === null ? null : String(scope),
    source_kind: String(source_kind),
    aggregation: String(aggregation),
    factor: factor === null ? null : Number(factor),
    factor_source_ref: factor === null ? null : String(factor_source_ref),
    status: String(status),
  });
}

/**
 * Una observación solo existe si dice qué la mide y cuándo. `derived` exige
 * además que la fuente sea una tabla pública del ERP, no texto libre.
 */
export function validateObservation({
  metric,
  period,
  value,
  measured_at,
  source_ref,
  source_kind = "measured",
  entity_id = null,
} = {}) {
  if (!metric?.code) throw fail("validateObservation: métrica requerida");
  if (!PERIOD_RE.test(String(period || ""))) throw fail("El periodo debe tener formato YYYY-MM");
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) throw fail("El valor observado debe ser un número >= 0");
  if (!DATE_RE.test(String(measured_at || ""))) throw fail("measured_at debe tener formato YYYY-MM-DD");
  const reference = String(source_ref || "").trim();
  if (!reference) throw fail("Toda observación exige source_ref; no se aceptan datos sin fuente");
  const kind = String(source_kind);
  if (!ESG_SOURCE_KINDS.includes(kind)) throw fail(`Tipo de fuente inválido: ${kind}`);
  if (kind === "derived" && !reference.startsWith("public.")) {
    throw fail("Una métrica derivada debe citar una tabla pública (public.…) como fuente");
  }
  return Object.freeze({
    id: null,
    metric_id: metric.id || null,
    metric_code: String(metric.code),
    period: String(period),
    value: amount,
    measured_at: String(measured_at),
    source_ref: reference,
    source_kind: kind,
    entity_id: entity_id || null,
  });
}

/**
 * Gobernanza derivada de tablas reales. Los ceros son recuentos reales, no
 * estimaciones: la consulta que los alimenta filtra por periodo del reporte.
 */
export function deriveGovernanceObservations({
  audit_events = 0,
  balanced_entries = 0,
  posted_closures = 0,
  period,
  measured_at,
} = {}) {
  const values = { "gov.audit_events": audit_events, "gov.balanced_entries": balanced_entries, "gov.posted_closures": posted_closures };
  const references = {
    "gov.audit_events": "public.erp_audit_events",
    "gov.balanced_entries": "public.erp_derived_entries",
    "gov.posted_closures": "public.erp_workflow_instances",
  };
  return GOVERNANCE_METRIC_CODES.map((code) => validateObservation({
    metric: { code },
    period,
    value: values[code],
    measured_at,
    source_ref: references[code],
    source_kind: "derived",
  }));
}

/**
 * Reporte agregado por dimensión. Las brechas se hacen explícitas: no se
 * rellena un dato ausente ni se convierte a kgCO2e sin factor con fuente.
 */
export function buildEsgReport({
  metrics = [],
  observations = [],
  period,
  generated_at = new Date().toISOString().slice(0, 10),
} = {}) {
  if (!PERIOD_RE.test(String(period || ""))) throw fail("El reporte exige periodo YYYY-MM");
  if (!DATE_RE.test(String(generated_at || ""))) throw fail("generated_at debe ser YYYY-MM-DD");

  const byMetric = new Map();
  for (const item of observations) {
    if (String(item.period) !== String(period)) continue;
    // Defensa en profundidad: una observación sin fuente nunca entra al reporte.
    if (!String(item.source_ref || "").trim()) {
      throw fail(`Observación de ${item.metric_code} sin source_ref`);
    }
    if (!byMetric.has(item.metric_code)) byMetric.set(item.metric_code, []);
    byMetric.get(item.metric_code).push(item);
  }

  const rows = [];
  const gaps = [];
  const dimensions = new Map();

  for (const metric of metrics) {
    const items = (byMetric.get(metric.code) || [])
      .slice()
      .sort((a, b) => String(a.measured_at).localeCompare(String(b.measured_at)));
    if (!items.length) {
      gaps.push({ metric_code: metric.code, reason: "sin observaciones en el periodo" });
      continue;
    }

    const sum = items.reduce((total, item) => total + Number(item.value), 0);
    const aggregation = metric.aggregation || "sum";
    const value = aggregation === "last" ? Number(items.at(-1).value)
      : aggregation === "average" ? sum / items.length
        : sum;

    const row = {
      metric_code: metric.code,
      name: metric.name,
      dimension: metric.dimension,
      unit: metric.unit,
      aggregation,
      value,
      observations: items.length,
      source_kinds: [...new Set(items.map((item) => item.source_kind))].sort(),
      sources: [...new Set(items.map((item) => item.source_ref))].sort(),
      co2e: null,
    };
    // Solo la dimensión ambiental se convierte a kgCO2e. Los recuentos de
    // gobernanza no son emisiones y jamás se transforman en CO2e.
    if (metric.dimension === "environmental" && metric.unit !== "kgco2e") {
      if (metric.factor !== null && metric.factor !== undefined && metric.factor_source_ref) {
        row.co2e = {
          value: value * Number(metric.factor),
          factor: Number(metric.factor),
          factor_source_ref: metric.factor_source_ref,
        };
      } else {
        gaps.push({ metric_code: metric.code, reason: "sin factor de emisión con fuente; no se convierte a kgCO2e" });
      }
    }
    rows.push(row);
    if (!dimensions.has(metric.dimension)) dimensions.set(metric.dimension, []);
    dimensions.get(metric.dimension).push(row);
  }

  const total = metrics.length;
  const covered = rows.length;
  return Object.freeze({
    period: String(period),
    generated_at: String(generated_at),
    coverage: { total, covered, pct: total ? Math.round((covered / total) * 100) : 0 },
    dimensions: [...dimensions.entries()].map(([dimension, items]) => ({ dimension, rows: items })),
    rows,
    gaps,
    co2e_total: rows.reduce((sum, row) => sum + (row.co2e?.value || 0), 0),
  });
}

/** Compara el mismo periodo entre años; nunca mezcla unidades ni fuentes. */
export function compareEsgPeriods({ metrics = [], observations = [], from, to } = {}) {
  const current = buildEsgReport({ metrics, observations, period: to });
  const previous = buildEsgReport({ metrics, observations, period: from });
  const byCode = new Map(current.rows.map((row) => [row.metric_code, row]));
  const rows = previous.rows.map((row) => {
    const now = byCode.get(row.metric_code);
    if (!now) return { metric_code: row.metric_code, reason: "sin datos en el periodo actual" };
    if (now.unit !== row.unit) {
      throw fail(`No se puede comparar ${row.metric_code}: unidades distintas (${row.unit} vs ${now.unit})`);
    }
    return {
      metric_code: row.metric_code,
      unit: row.unit,
      from: row.value,
      to: now.value,
      variance: now.value - row.value,
    };
  });
  return Object.freeze({ from, to, rows });
}
