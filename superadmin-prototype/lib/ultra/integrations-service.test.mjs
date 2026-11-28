import test from "node:test";
import assert from "node:assert/strict";
import { createIntegrationsService } from "./integrations-service.js";
import { verifyWebhookSignature } from "./integrations.js";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const KEY_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NEW_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SECRET = "superadmin-key-de-prueba";
const WEBHOOK_SECRET = "webhook-secret-de-prueba";
const FIXED_NOW = Date.parse("2026-11-30T00:00:00.000Z");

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

function baseResponder(overrides = {}) {
  return (built) => {
    const respond = (query) => {
      const text = query.text;
      if (text.includes("insert into public.erp_api_keys")) return overrides.apiKeyInsert ?? [{ id: KEY_ID }];
      if (text.includes("update public.erp_api_keys")) return overrides.apiKeyUpdate ?? [{ id: KEY_ID }];
      if (text.includes("from public.erp_api_keys")) return overrides.apiKeyRows ?? [];
      if (text.includes("insert into public.erp_webhook_subscriptions")) return overrides.subscriptionInsert ?? [{ id: KEY_ID }];
      if (text.includes("update public.erp_webhook_subscriptions")) return overrides.subscriptionUpdate ?? [{ id: KEY_ID, code: "ERP", status: "disabled" }];
      if (text.includes("insert into public.erp_event_envelope")) return overrides.envelopeInsert ?? [{ id: KEY_ID }];
      if (text.includes("from public.erp_event_envelope")) return overrides.envelopeRows ?? [{ id: KEY_ID }];
      if (text.includes("insert into public.erp_event_deliveries")) return overrides.deliveryInsert ?? [{ id: NEW_ID, endpoint: "https://hooks.example.com/erp", status: "pending" }];
      if (text.includes("from public.erp_event_deliveries d")) return overrides.due ?? [];
      if (text.includes("update public.erp_event_deliveries")) return [{}];
      if (text.includes("insert into public.erp_dead_letters")) return [{}];
      if (text.includes("from public.erp_webhook_subscriptions")) return overrides.subscriptions ?? [];
      return [];
    };
    return Array.isArray(built) ? built.map(respond) : respond(built);
  };
}

function serviceWith(overrides = {}, responder = baseResponder(overrides), calls = []) {
  return {
    calls,
    service: createIntegrationsService({
      runner: fakeRunner(responder, calls),
      role: "owner",
      actorId: "u-1",
      secret: SECRET,
      secrets: { WEBHOOK_SECRET },
      allowedHosts: ["hooks.example.com"],
      now: () => new Date(FIXED_NOW),
      random: (size) => new Uint8Array(size).fill(7),
      ...overrides,
    }),
  };
}

test("createApiKey guarda hash, nunca la clave en claro y oculta el hash al listar", async () => {
  const { service, calls } = serviceWith();
  const created = await service.createApiKey(TENANT, {
    name: "Integración contable", env: "live", scopes: ["esg.read", "finance.read"],
  });
  assert.match(created.secret, /^erp_live_/);
  assert.equal(created.apiKey.id, KEY_ID);
  const insert = calls[0].built;
  assert.match(insert.text, /insert into public\.erp_api_keys/);
  assert.equal(insert.values.includes(created.secret), false);
  assert.match(insert.values.find((value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)), /^[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(insert.values.find((value) => String(value).includes("esg.read"))), ["esg.read", "finance.read"]);

  const listing = await service.listApiKeys(TENANT);
  assert.match(calls.at(-1).built.text, /select id::text as id, name, key_env, key_prefix, key_hint, scopes, status/);
  assert.equal(calls.at(-1).built.text.includes("key_hash"), false);
  assert.deepEqual(listing, []);
  await assert.rejects(() => service.createApiKey(TENANT, { name: "x", scopes: ["finance.write"] }), /Scope no permitido/);
});

test("rotateApiKey deja la anterior activa por un solape acotado y devuelve una clave nueva", async () => {
  const current = { id: KEY_ID, key_env: "live", scopes: ["esg.read"], status: "active", key_prefix: "erp_live_abcdefghijkl" };
  const { service, calls } = serviceWith({ apiKeyRows: [current], apiKeyInsert: [{ id: NEW_ID, scopes: ["esg.read"] }] });
  const result = await service.rotateApiKey(TENANT, KEY_ID, { overlapHours: 12 });
  assert.equal(result.apiKey.id, NEW_ID);
  assert.equal(result.previous.id, KEY_ID);
  assert.equal(result.previous.expires_at, new Date(FIXED_NOW + 12 * 3600 * 1000).toISOString());
  assert.notEqual(result.secret, undefined);
  const [update, insert] = calls[1].built;
  assert.match(update.text, /status = 'rotated'/);
  assert.equal(update.values.includes(result.previous.expires_at), true);
  assert.equal(insert.values.includes(KEY_ID), true);
  assert.equal(insert.values.includes(result.secret), false);
  await assert.rejects(() => service.rotateApiKey(TENANT, KEY_ID, { overlapHours: 999 }), /overlapHours/);
});

test("revokeApiKey no elimina la fila y lookupApiKey exige scope y estado activo", async () => {
  const revoked = await serviceWith({ apiKeyUpdate: [{ id: KEY_ID, status: "revoked" }] }).service.revokeApiKey(TENANT, KEY_ID);
  assert.equal(revoked.status, "revoked");

  const adminRunner = (build) => Promise.resolve(build(tag).text.includes("from public.erp_api_keys")
    ? [{ id: KEY_ID, tenant_id: TENANT, scopes: ["esg.read"], status: "active", expires_at: "2099-01-01T00:00:00.000Z" }]
    : []);
  const withAdmin = createIntegrationsService({
    runner: fakeRunner(baseResponder(), []),
    adminRunner,
    secret: SECRET,
    now: () => new Date(FIXED_NOW),
  });
  const identity = await withAdmin.lookupApiKey("erp_live_" + "a".repeat(32), "esg.read");
  assert.equal(identity.tenantId, TENANT);
  assert.equal(identity.role, "api_key");
  assert.equal(identity.actorId, `api_key:${KEY_ID}`);
  await assert.rejects(() => withAdmin.lookupApiKey("erp_live_" + "a".repeat(32), "finance.read"), /API key no válida/);
});

test("createSubscription valida HTTPS, host allowlisted y referencia de secreto", async () => {
  const { service, calls } = serviceWith();
  const row = await service.createSubscription(TENANT, {
    code: "ERP-HOOK", endpoint: "https://hooks.example.com/erp",
    event_types: ["workflow.completed", "agent.executed"], secret_ref: "WEBHOOK_SECRET",
  });
  assert.equal(row.id, KEY_ID);
  const insert = calls[0].built;
  assert.equal(insert.values.includes(WEBHOOK_SECRET), false);
  assert.equal(insert.values.includes("WEBHOOK_SECRET"), true);
  assert.deepEqual(JSON.parse(insert.values.find((value) => String(value).includes("workflow.completed"))),
    ["agent.executed", "workflow.completed"]);
  await assert.rejects(() => service.createSubscription(TENANT, {
    code: "BAD", endpoint: "http://hooks.example.com/erp", event_types: ["agent.executed"], secret_ref: "WEBHOOK_SECRET",
  }), /HTTPS/);
  await assert.rejects(() => service.createSubscription(TENANT, {
    code: "BAD", endpoint: "https://hooks.evil.com/erp", event_types: ["agent.executed"], secret_ref: "WEBHOOK_SECRET",
  }), /Host no autorizado/);
  await assert.rejects(() => service.createSubscription(TENANT, {
    code: "BAD", endpoint: "https://hooks.example.com/erp", event_types: ["agent.executed"], secret_ref: "sk_live_123",
  }), /nombre de variable/);
});

test("publishEvent solo publica tipos allowlisted y crea entregas idempotentes", async () => {
  const { service, calls } = serviceWith({
    subscriptions: [{ id: KEY_ID }],
  });
  const published = await service.publishEvent(TENANT, {
    event_type: "workflow.completed", event_id: KEY_ID,
    aggregate_type: "workflowInstance", aggregate_id: NEW_ID,
    payload: { ok: true },
  });
  assert.equal(published.event_id, KEY_ID);
  assert.equal(published.deliveries.length, 1);
  assert.match(calls[0].built.text, /insert into public\.erp_event_envelope/);
  assert.match(calls[2].built.text, /on conflict \(tenant_id, envelope_id, subscription_id\) do nothing/);
  await assert.rejects(() => service.publishEvent(TENANT, { event_type: "workflow.deleted" }), /Tipo de evento no permitido/);
});

test("deliverPending firma el cuerpo, marca entregas y hace dead letter al agotar intentos", async () => {
  const due = [{
    id: KEY_ID, subscription_id: NEW_ID, endpoint: "https://hooks.example.com/erp",
    attempts: 2, secret_ref: "WEBHOOK_SECRET", max_attempts: 3,
    event_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    event_type: "workflow.completed", payload: { ok: true },
    occurred_at: "2026-11-30T00:00:00.000Z",
  }];
  const sent = [];
  const calls = [];
  const withSender = createIntegrationsService({
    runner: fakeRunner(baseResponder({ due }), calls),
    role: "owner",
    actorId: "u-1",
    secret: SECRET,
    secrets: { WEBHOOK_SECRET },
    allowedHosts: ["hooks.example.com"],
    now: () => new Date(FIXED_NOW),
    sender: async (endpoint, body, headers) => {
      sent.push({ endpoint, body, headers });
      return { ok: false, status: 500 };
    },
  });
  const result = await withSender.deliverPending(TENANT, { limit: 5 });
  assert.deepEqual(result, { processed: 1, delivered: 0, failed: 1, deadLettered: 1 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].endpoint, "https://hooks.example.com/erp");
  assert.equal(await verifyWebhookSignature(WEBHOOK_SECRET, sent[0].headers["x-erp-signature"], sent[0].body,
    { nowSeconds: FIXED_NOW / 1000 }), true);
  assert.equal(sent[0].body.includes(WEBHOOK_SECRET), false);
  const queries = calls.at(-1).built;
  assert.ok(queries.some((query) => query.values.includes("failed")));
  assert.ok(queries.some((query) => query.text.includes("insert into public.erp_dead_letters")));
});

test("sin secreto configurado la entrega falla de forma segura y sin filtrar valores", async () => {
  const due = [{
    id: KEY_ID, subscription_id: NEW_ID, endpoint: "https://hooks.example.com/erp",
    attempts: 0, secret_ref: "WEBHOOK_SECRET", max_attempts: 3,
    event_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    event_type: "workflow.completed", payload: {}, occurred_at: "2026-11-30T00:00:00.000Z",
  }];
  const calls = [];
  const service = createIntegrationsService({
    runner: fakeRunner(baseResponder({ due }), calls),
    secrets: {}, allowedHosts: ["hooks.example.com"],
    now: () => new Date(FIXED_NOW),
    sender: async () => ({ ok: true, status: 200 }),
  });
  const result = await service.deliverPending(TENANT);
  assert.equal(result.delivered, 0);
  const queries = calls.at(-1).built;
  assert.ok(queries.some((query) => query.values.includes("Secreto de webhook no configurado en el servidor")));
});
