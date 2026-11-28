import test from "node:test";
import assert from "node:assert/strict";
import { createEsgService } from "./esg-service.js";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const METRIC = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function tag(strings, ...values) {
  return { text: strings.join("?"), values };
}

function fakeRunner(responder, calls) {
  return (tenantId, build, role, actorId) => {
    const built = build(tag);
    calls.push({ tenantId, built, role, actorId });
    return responder(built, tenantId);
  };
}

function metricRow(code, overrides = {}) {
  return {
    id: METRIC,
    code,
    name: code,
    dimension: "governance",
    unit: "count",
    scope: null,
    source_kind: "derived",
    aggregation: "sum",
    factor: null,
    factor_source_ref: null,
    status: "active",
    ...overrides,
  };
}

function baseResponder(overrides = {}) {
  return (built) => {
    const respond = (query) => {
      const text = query.text;
      const values = query.values || [];
      if (text.includes("insert into public.erp_esg_metrics")) return overrides.metricInsert ?? [{ id: METRIC }];
      if (text.includes("insert into public.erp_esg_observations")) return overrides.observationInsert ?? [{ id: "obs-1" }];
      if (text.includes("insert into public.erp_esg_reports")) return overrides.reportInsert ?? [{ id: "report-1" }];
      if (text.includes("from public.erp_audit_events")) return [{ n: overrides.auditEvents ?? 4 }];
      if (text.includes("from public.erp_derived_entries")) return [{ n: overrides.balancedEntries ?? 3 }];
      if (text.includes("from public.erp_workflow_instances")) return [{ n: overrides.postedClosures ?? 2 }];
      if (text.includes("from public.erp_esg_metrics")) {
        const code = values.find((value) => typeof value === "string" && value.startsWith("gov."));
        return (overrides.metrics ?? []).filter((item) => !code || item.code === code);
      }
      if (text.includes("from public.erp_esg_observations")) return overrides.observations ?? [];
      return [];
    };
    return Array.isArray(built) ? built.map(respond) : respond(built);
  };
}

test("saveMetric guarda scope como texto, nunca como UUID", async () => {
  const calls = [];
  const service = createEsgService({
    runner: fakeRunner(baseResponder(), calls), role: "owner", actorId: "u1",
  });
  const saved = await service.saveMetric(TENANT, {
    code: "env.kwh", name: "Consumo eléctrico", dimension: "environmental",
    unit: "kwh", scope: "scope2",
  });
  assert.equal(saved.id, METRIC);
  assert.equal(saved.scope, "scope2");
  const insert = calls[0].built;
  assert.match(insert.text, /insert into public\.erp_esg_metrics/);
  assert.equal(insert.values[6], "scope2");
  assert.ok(!insert.text.includes("$7::uuid"));
  assert.equal(calls[0].tenantId, TENANT);
  assert.equal(calls[0].role, "owner");
  assert.equal(calls[0].actorId, "u1");
});

test("deriveGovernance cuenta tablas reales y resuelve cada métrica por code", async () => {
  const calls = [];
  const metrics = [
    metricRow("gov.audit_events"),
    metricRow("gov.balanced_entries"),
    metricRow("gov.posted_closures"),
  ];
  const service = createEsgService({
    runner: fakeRunner(baseResponder({
      metrics, auditEvents: 5, balancedEntries: 3, postedClosures: 1,
    }), calls),
    role: "accounting", actorId: "u2",
  });
  const derived = await service.deriveGovernance(TENANT, "2026-11");
  assert.deepEqual(derived.counts, { auditEvents: 5, balancedEntries: 3, postedClosures: 1 });
  assert.equal(derived.observations.length, 3);
  assert.equal(derived.observations[0].metric_code, "gov.audit_events");
  assert.equal(derived.observations[0].metric_id, METRIC);
  assert.equal(derived.observations[0].measured_at, "2026-11-30");

  const counts = calls[0].built;
  assert.equal(counts.length, 3);
  assert.match(counts[0].text, /from public\.erp_audit_events/);
  assert.match(counts[1].text, /from public\.erp_derived_entries/);
  assert.match(counts[2].text, /from public\.erp_workflow_instances/);
  const inserts = calls.filter((call) => String(call.built.text).includes("insert into public.erp_esg_observations"));
  assert.equal(inserts.length, 3);
  assert.ok(inserts.every((call) => call.built.values.includes("2026-11")));
  assert.ok(inserts.some((call) => call.built.values.includes("public.erp_audit_events")));
});

test("buildReportFor usa métricas y observaciones del tenant con fuente", async () => {
  const service = createEsgService({ runner: fakeRunner(baseResponder({
    metrics: [metricRow("gov.audit_events"), metricRow("env.kwh", {
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      code: "env.kwh", dimension: "environmental", unit: "kwh",
      source_kind: "measured", factor: 0.2, factor_source_ref: "factor-real",
    })],
    observations: [
      { metric_code: "gov.audit_events", period: "2026-11", value: 5, measured_at: "2026-11-30", source_ref: "public.erp_audit_events", source_kind: "derived" },
      { metric_code: "env.kwh", period: "2026-11", value: 10, measured_at: "2026-11-10", source_ref: "Factura energía", source_kind: "measured" },
    ],
  }), []) });
  const report = await service.buildReportFor(TENANT, "2026-11");
  assert.equal(report.coverage.covered, 2);
  assert.equal(report.generated_at, "2026-11-30");
  assert.equal(report.rows.find((row) => row.metric_code === "env.kwh").co2e.value, 2);
  assert.equal(report.rows.find((row) => row.metric_code === "gov.audit_events").co2e, null);
});

test("saveReport es idempotente por tenant/periodo y valida el periodo", async () => {
  const calls = [];
  const service = createEsgService({ runner: fakeRunner(baseResponder(), calls) });
  const saved = await service.saveReport(TENANT, "2026-11");
  assert.equal(saved.id, "report-1");
  assert.equal(saved.period, "2026-11");
  assert.match(calls.at(-1).built.text, /on conflict \(tenant_id, period\) do update/);
  await assert.rejects(() => service.saveReport(TENANT, "11-2026"), /YYYY-MM/);
});

test("comparePeriods consulta ambos periodos y calcula la variación", async () => {
  const service = createEsgService({ runner: fakeRunner(baseResponder({
    metrics: [metricRow("gov.audit_events")],
    observations: [
      { metric_code: "gov.audit_events", period: "2026-10", value: 2, measured_at: "2026-10-31", source_ref: "public.erp_audit_events", source_kind: "derived" },
      { metric_code: "gov.audit_events", period: "2026-11", value: 5, measured_at: "2026-11-30", source_ref: "public.erp_audit_events", source_kind: "derived" },
    ],
  }), []) });
  const comparison = await service.comparePeriods(TENANT, "2026-10", "2026-11");
  assert.equal(comparison.rows[0].variance, 3);
  await assert.rejects(() => service.comparePeriods(TENANT, "10-2026", "2026-11"), /YYYY-MM/);
});
