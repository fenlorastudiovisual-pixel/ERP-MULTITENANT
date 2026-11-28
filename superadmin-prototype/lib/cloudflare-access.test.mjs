import test from "node:test";
import assert from "node:assert/strict";
import {
  createCloudflareAccessClient,
  cloudflareAccessEnabled,
  normalizeEmail,
  syncRecoveryAccessEmails,
  syncBusinessAppPaths,
} from "./cloudflare-access.js";

const TOKEN = "token-de-prueba-no-real";
const ACCOUNT = "cuenta-de-prueba";
const APP = {
  id: "app-1",
  name: "ERP Multitenant - Recuperacion",
  domain: "erp.fenloravisual.com",
  type: "self_hosted",
  destinations: [{ type: "public", uri: "erp.fenloravisual.com/negocio/recuperar*" }],
  policy_ids: ["pol-1"],
};
const PANEL = {
  id: "app-2",
  name: "ERP Multitenant — Panel negocio",
  domain: "erp.fenloravisual.com",
  type: "self_hosted",
  destinations: [{ type: "public", uri: "erp.fenloravisual.com/negocio*" }],
  policy_ids: ["pol-bypass"],
};

function policy(overrides = {}) {
  return {
    id: "pol-1",
    name: "Acceso negocio",
    decision: "allow",
    include: [{ email: { email: "viejo@example.com" } }],
    exclude: [],
    require: [{ auth_method: { auth_method: "otp" } }],
    precedence: 1,
    session_duration: "24h",
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function fakeCloudflare({ apps = [structuredClone(APP)], policies = [policy()], reusablePolicies = [] } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const { pathname } = new URL(url);
    calls.push({
      pathname,
      method: options.method || "GET",
      headers: options.headers,
      body: options.body ? JSON.parse(options.body) : null,
    });
    const id = pathname.split("/").pop();
    let result;
    if (pathname.endsWith("/access/apps")) result = apps;
    else if (pathname.endsWith("/access/policies")) result = reusablePolicies;
    else if (/\/access\/apps\/[^/]+\/policies$/.test(pathname)) result = policies;
    else if (/\/access\/apps\/[^/]+\/policies\/[^/]+$/.test(pathname)) {
      if ((options.method || "GET") === "PUT") {
        const index = policies.findIndex((item) => item.id === id);
        policies[index] = { ...policies[index], ...JSON.parse(options.body) };
      }
      result = policies.find((item) => item.id === id) || null;
    } else if (/\/access\/policies\/[^/]+$/.test(pathname)) {
      if ((options.method || "GET") === "PUT") {
        const index = reusablePolicies.findIndex((item) => item.id === id);
        reusablePolicies[index] = { ...reusablePolicies[index], ...JSON.parse(options.body) };
      }
      result = reusablePolicies.find((item) => item.id === id) || null;
    } else if (/\/access\/apps\/[^/]+$/.test(pathname)) {
      if ((options.method || "GET") === "PUT") {
        const index = apps.findIndex((item) => item.id === id);
        apps[index] = { ...apps[index], ...JSON.parse(options.body) };
      }
      result = apps.find((item) => item.id === id) || null;
    } else {
      throw new Error(`Ruta inesperada: ${pathname}`);
    }
    return { ok: true, status: 200, json: async () => ({ success: true, result }) };
  };
  return { fetchImpl, calls, apps, policies, reusablePolicies };
}

function clientFor(fetchImpl, overrides = {}) {
  return createCloudflareAccessClient({
    token: TOKEN, accountId: ACCOUNT, fetchImpl, ...overrides,
  });
}

test("cloudflareAccessEnabled exige token y cuenta, y normalizeEmail valida", () => {
  assert.equal(cloudflareAccessEnabled({ CF_API_TOKEN: TOKEN }), false);
  assert.equal(cloudflareAccessEnabled({ CF_ACCOUNT_ID: ACCOUNT }), false);
  assert.equal(cloudflareAccessEnabled({ CF_API_TOKEN: TOKEN, CF_ACCOUNT_ID: ACCOUNT }), true);
  assert.equal(normalizeEmail("  SEBASMON1611@GMAIL.COM "), "sebasmon1611@gmail.com");
  assert.equal(normalizeEmail("sin-arrobagmail.com"), null);
});

test("sin credenciales no llama a la API y devuelve skipped", async () => {
  const { fetchImpl, calls } = fakeCloudflare();
  const client = createCloudflareAccessClient({ fetchImpl });
  const result = await client.ensureRecoveryEmail("owner@example.com");
  assert.equal(client.enabled, false);
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "cloudflare_access_no_configurado");
  assert.equal(calls.length, 0);
});

test("añade el correo a include sin borrar reglas ni exponer el token", async () => {
  const { fetchImpl, calls } = fakeCloudflare();
  const result = await clientFor(fetchImpl).ensureRecoveryEmail("Nuevo@Example.com");
  assert.deepEqual(result, { ok: true, changed: true, email: "nuevo@example.com" });

  const put = calls.find((call) => call.method === "PUT");
  assert.ok(put, "debe existir un PUT a la policy");
  assert.equal(put.pathname, `/client/v4/accounts/${ACCOUNT}/access/apps/app-1/policies/pol-1`);
  assert.equal(put.headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(put.body.include, [
    { email: { email: "viejo@example.com" } },
    { email: { email: "nuevo@example.com" } },
  ]);
  assert.deepEqual(put.body.require, [{ auth_method: { auth_method: "otp" } }]);
  assert.equal(put.body.decision, "allow");
  assert.equal(put.body.created_at, undefined, "no se reenvían campos de solo lectura");
  assert.equal(JSON.stringify(put.body).includes(TOKEN), false);
});

test("una segunda llamada es idempotente: no repite el PUT", async () => {
  const { fetchImpl, calls, policies } = fakeCloudflare();
  const client = clientFor(fetchImpl);
  await client.ensureRecoveryEmail("viejo@example.com");
  assert.equal(calls.filter((call) => call.method === "PUT").length, 0);
  assert.equal(policies[0].include.length, 1);
});

test("política reutilizable: se actualiza por el endpoint de cuenta, no el de app", async () => {
  const reutilizable = policy();
  const { fetchImpl, calls, reusablePolicies } = fakeCloudflare({
    policies: [reutilizable],
    reusablePolicies: [reutilizable],
  });
  const result = await clientFor(fetchImpl).ensureRecoveryEmail("Nuevo@Example.com");
  assert.deepEqual(result, { ok: true, changed: true, email: "nuevo@example.com" });
  const put = calls.find((call) => call.method === "PUT");
  assert.equal(put.pathname, `/client/v4/accounts/${ACCOUNT}/access/policies/pol-1`);
  assert.equal(
    calls.some((call) => call.method === "PUT" && call.pathname.includes("/access/apps/")),
    false,
  );
  assert.deepEqual(put.body.include, [
    { email: { email: "viejo@example.com" } },
    { email: { email: "nuevo@example.com" } },
  ]);
  assert.equal(reusablePolicies[0].include.length, 2);
});

test("fail-closed: policy legacy y reutilizable con el mismo nombre pero distinto id", async () => {
  const ambigua = fakeCloudflare({
    policies: [policy({ id: "pol-1" })],
    reusablePolicies: [policy({ id: "pol-2" })],
  });
  const result = await clientFor(ambigua.fetchImpl).ensureRecoveryEmail("owner@example.com");
  assert.equal(result.reason, "policy_no_encontrada_o_ambigua");
  assert.equal(ambigua.calls.some((call) => call.method === "PUT"), false);
});

test("policyId explícito reutilizable usa el endpoint de cuenta", async () => {
  const { fetchImpl, calls } = fakeCloudflare({ reusablePolicies: [policy()] });
  const result = await clientFor(fetchImpl, { policyId: "pol-1" }).ensureRecoveryEmail("owner@example.com");
  assert.equal(result.ok, true);
  assert.equal(
    calls.find((call) => call.method === "PUT").pathname,
    `/client/v4/accounts/${ACCOUNT}/access/policies/pol-1`,
  );
});

test("fail-closed: decision no allow, regla abierta en include y correo inválido", async () => {
  const bypass = fakeCloudflare({ policies: [policy({ decision: "bypass" })] });
  assert.equal(
    (await clientFor(bypass.fetchImpl).ensureRecoveryEmail("owner@example.com")).reason,
    "policy_no_es_allow",
  );
  assert.equal(bypass.calls.some((call) => call.method === "PUT"), false);

  const abierta = fakeCloudflare({
    policies: [policy({ include: [{ everyone: {} }] })],
  });
  assert.equal(
    (await clientFor(abierta.fetchImpl).ensureRecoveryEmail("owner@example.com")).reason,
    "include_con_regla_abierta",
  );
  assert.equal(abierta.calls.some((call) => call.method === "PUT"), false);

  const sinCorreo = fakeCloudflare();
  assert.equal(
    (await clientFor(sinCorreo.fetchImpl).ensureRecoveryEmail("no-valido")).reason,
    "correo_invalido",
  );
  assert.equal(sinCorreo.calls.length, 0);
});

test("fail-closed: app o policy ambiguas no se modifican", async () => {
  const dosApps = fakeCloudflare({ apps: [APP, { ...APP, id: "app-2" }] });
  assert.equal(
    (await clientFor(dosApps.fetchImpl).ensureRecoveryEmail("owner@example.com")).reason,
    "app_no_encontrada_o_ambigua",
  );
  assert.equal(dosApps.calls.some((call) => call.method === "PUT"), false);

  const dosPolicies = fakeCloudflare({
    policies: [policy(), policy({ id: "pol-2" })],
  });
  assert.equal(
    (await clientFor(dosPolicies.fetchImpl).ensureRecoveryEmail("owner@example.com")).reason,
    "policy_no_encontrada_o_ambigua",
  );
  assert.equal(dosPolicies.calls.some((call) => call.method === "PUT"), false);
});

test("sync deduced up to date: deduplica correos y resume altas y fallos", async () => {
  const { fetchImpl } = fakeCloudflare();
  const client = clientFor(fetchImpl);
  const summary = await syncRecoveryAccessEmails(
    ["owner@example.com", "OWNER@example.com", "otro@example.com", "invalido"],
    { client },
  );
  assert.equal(summary.enabled, true);
  assert.equal(summary.attempted, 2);
  assert.equal(summary.added, 2);
  assert.equal(summary.unchanged, 0);
  assert.equal(summary.failed, 0);
});

test("syncBusinessAppPaths añade samjuro sin quitar negocio ni debilitar policies", async () => {
  const { fetchImpl, calls, apps } = fakeCloudflare({
    apps: [structuredClone(APP), structuredClone(PANEL)],
  });
  const summary = await syncBusinessAppPaths({ client: clientFor(fetchImpl) });
  assert.equal(summary.added, 2);
  assert.equal(summary.failed, 0);
  const puts = calls.filter((call) => call.method === "PUT" && /\/access\/apps\/[^/]+$/.test(call.pathname));
  assert.equal(puts.length, 2);
  assert.ok(puts.every((put) => put.body.created_at === undefined));
  assert.ok(puts.every((put) => put.body.policy_ids.length === 1));
  const uris = (app) => app.destinations.map((item) => item.uri);
  assert.deepEqual(uris(apps.find((app) => app.id === "app-1")), [
    "erp.fenloravisual.com/negocio/recuperar*",
    "erp.fenloravisual.com/samjuro/recuperar*",
  ]);
  assert.deepEqual(uris(apps.find((app) => app.id === "app-2")), [
    "erp.fenloravisual.com/negocio*",
    "erp.fenloravisual.com/samjuro*",
  ]);
});

test("syncBusinessAppPaths es idempotente", async () => {
  const { fetchImpl, calls } = fakeCloudflare({
    apps: [structuredClone(APP), structuredClone(PANEL)],
  });
  const client = clientFor(fetchImpl);
  assert.equal((await syncBusinessAppPaths({ client })).added, 2);
  const second = await syncBusinessAppPaths({ client });
  assert.equal(second.added, 0);
  assert.equal(second.unchanged, 2);
  assert.equal(calls.filter((call) => call.method === "PUT").length, 2);
});

test("syncBusinessAppPaths usa los destinations del listado si el detalle los omite", async () => {
  const base = fakeCloudflare({ apps: [structuredClone(APP), structuredClone(PANEL)] });
  const fetchImpl = async (url, options = {}) => {
    const response = await base.fetchImpl(url, options);
    const pathname = new URL(url).pathname;
    if (/\/access\/apps\/[^/]+$/.test(pathname) && (options.method || "GET") === "GET") {
      const json = await response.json();
      return {
        ...response,
        json: async () => ({ ...json, result: { ...json.result, destinations: [] } }),
      };
    }
    return response;
  };
  const summary = await syncBusinessAppPaths({ client: clientFor(fetchImpl) });
  assert.equal(summary.failed, 0);
  assert.equal(summary.added, 2);
  assert.ok(summary.results.every((result) => result.pathsSource === "listado"));
  assert.deepEqual(base.apps.find((app) => app.id === "app-2").destinations.map((item) => item.uri), [
    "erp.fenloravisual.com/negocio*",
    "erp.fenloravisual.com/samjuro*",
  ]);
});

test("fail-closed: app de panel ambigua no se modifica", async () => {
  const { fetchImpl, calls } = fakeCloudflare({
    apps: [structuredClone(APP), structuredClone(PANEL), { ...structuredClone(PANEL), id: "app-3" }],
  });
  const summary = await syncBusinessAppPaths({ client: clientFor(fetchImpl) });
  const panel = summary.results.find((result) => result.target === "panel");
  assert.equal(panel.reason, "app_no_encontrada_o_ambigua");
  assert.equal(calls.some((call) => call.method === "PUT" && call.pathname.endsWith("app-3")), false);
});
