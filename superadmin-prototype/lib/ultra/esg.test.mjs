import test from "node:test";
import assert from "node:assert/strict";
import {
  buildEsgReport,
  compareEsgPeriods,
  defineMetric,
  deriveGovernanceObservations,
  validateObservation,
} from "./esg.js";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function metric(overrides = {}) {
  return defineMetric({
    tenant_id: TENANT,
    code: "env.kwh",
    name: "Consumo eléctrico",
    dimension: "environmental",
    unit: "kwh",
    ...overrides,
  });
}

test("defineMetric exige referencia verificable para cualquier factor de emisión", () => {
  const withFactor = metric({ factor: 0.25, factor_source_ref: "https://ejemplo.invalid/factor-2026" });
  assert.equal(withFactor.factor, 0.25);
  assert.equal(withFactor.factor_source_ref, "https://ejemplo.invalid/factor-2026");

  assert.throws(() => metric({ factor: 0.25 }), /factor_source_ref/);
  assert.throws(() => metric({ dimension: "unknown" }), /Dimensión ESG inválida/);
  assert.throws(() => metric({ scope: "scope4" }), /Scope inválido/);
  assert.throws(() => metric({ unit: "kwh", aggregation: "median" }), /Agregación inválida/);
});

test("validateObservation rechaza datos sin fuente y exige public. en derivadas", () => {
  const item = metric();
  assert.throws(() => validateObservation({
    metric: item, period: "2026-11", value: 10, measured_at: "2026-11-30",
  }), /source_ref/);
  assert.throws(() => validateObservation({
    metric: item, period: "2026-11", value: 10, measured_at: "2026-11-30",
    source_ref: "factura sin tabla", source_kind: "derived",
  }), /public\./);

  const observation = validateObservation({
    metric: item, period: "2026-11", value: 10, measured_at: "2026-11-30",
    source_ref: "Factura de energía 2026-11",
  });
  assert.equal(observation.metric_code, "env.kwh");
  assert.equal(observation.source_kind, "measured");
  assert.throws(() => validateObservation({
    metric: item, period: "11-2026", value: 10, measured_at: "2026-11-30", source_ref: "x",
  }), /YYYY-MM/);
});

test("deriveGovernanceObservations cita tablas públicas reales", () => {
  const items = deriveGovernanceObservations({
    audit_events: 5,
    balanced_entries: 3,
    posted_closures: 1,
    period: "2026-11",
    measured_at: "2026-11-30",
  });
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((item) => item.metric_code), [
    "gov.audit_events", "gov.balanced_entries", "gov.posted_closures",
  ]);
  assert.deepEqual(items.map((item) => item.source_ref), [
    "public.erp_audit_events", "public.erp_derived_entries", "public.erp_workflow_instances",
  ]);
  assert.ok(items.every((item) => item.source_kind === "derived"));
});

test("buildEsgReport agrega, convierte solo si hay factor con fuente y muestra brechas", () => {
  const metrics = [
    metric({ factor: 0.2, factor_source_ref: "https://ejemplo.invalid/factor-2026" }),
    metric({ code: "social.hours", name: "Horas de formación", dimension: "social", unit: "hours" }),
    metric({ code: "gov.audit_events", name: "Eventos de auditoría", dimension: "governance", unit: "count", source_kind: "derived" }),
  ];
  const observations = [
    validateObservation({ metric: metrics[0], period: "2026-11", value: 100, measured_at: "2026-11-05", source_ref: "Factura luz 11" }),
    validateObservation({ metric: metrics[0], period: "2026-11", value: 200, measured_at: "2026-11-20", source_ref: "Factura luz 11" }),
    validateObservation({ metric: metrics[2], period: "2026-11", value: 7, measured_at: "2026-11-30", source_ref: "public.erp_audit_events", source_kind: "derived" }),
    validateObservation({ metric: metrics[0], period: "2026-10", value: 50, measured_at: "2026-10-31", source_ref: "Factura luz 10" }),
  ];

  const report = buildEsgReport({ metrics, observations, period: "2026-11", generated_at: "2026-11-30" });
  assert.deepEqual(report.coverage, { total: 3, covered: 2, pct: 67 });
  const power = report.rows.find((row) => row.metric_code === "env.kwh");
  assert.equal(power.value, 300);
  assert.equal(power.co2e.value, 60);
  assert.equal(power.co2e.factor_source_ref, "https://ejemplo.invalid/factor-2026");
  const governance = report.rows.find((row) => row.metric_code === "gov.audit_events");
  assert.equal(governance.co2e, null);
  assert.deepEqual(report.gaps.map((gap) => gap.metric_code), ["social.hours"]);
  assert.equal(report.dimensions.find((dim) => dim.dimension === "governance").rows.length, 1);
});

test("buildEsgReport respeta average/last y nunca acepta observaciones sin fuente", () => {
  const items = [
    { metric_code: "env.kwh", period: "2026-11", value: 100, measured_at: "2026-11-01", source_ref: "factura-1" },
    { metric_code: "env.kwh", period: "2026-11", value: 300, measured_at: "2026-11-30", source_ref: "factura-2" },
  ];
  const average = buildEsgReport({
    metrics: [metric({ aggregation: "average" })], observations: items, period: "2026-11",
  });
  assert.equal(average.rows[0].value, 200);
  const last = buildEsgReport({
    metrics: [metric({ aggregation: "last" })], observations: items, period: "2026-11",
  });
  assert.equal(last.rows[0].value, 300);
  assert.throws(() => buildEsgReport({
    metrics: [metric()],
    observations: [{ metric_code: "env.kwh", period: "2026-11", value: 1, measured_at: "2026-11-30" }],
    period: "2026-11",
  }), /source_ref/);
});

test("compareEsgPeriods compara el mismo código sin mezclar periodos", () => {
  const item = metric();
  const observations = [
    validateObservation({ metric: item, period: "2026-10", value: 100, measured_at: "2026-10-31", source_ref: "factura-10" }),
    validateObservation({ metric: item, period: "2026-11", value: 150, measured_at: "2026-11-30", source_ref: "factura-11" }),
  ];
  const comparison = compareEsgPeriods({
    metrics: [item], observations, from: "2026-10", to: "2026-11",
  });
  assert.equal(comparison.rows[0].from, 100);
  assert.equal(comparison.rows[0].to, 150);
  assert.equal(comparison.rows[0].variance, 50);
});
