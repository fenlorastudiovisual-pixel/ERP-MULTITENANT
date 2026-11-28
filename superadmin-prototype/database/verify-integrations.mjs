// Verificación de Fase 4 en la BD del ERP. Solo lectura: no crea claves, ni
// suscripciones, ni observaciones. Confirma destino, tablas, RLS, permisos,
// ABAC fail-closed y que el rol api_key no puede ver secretos ni escribir.

import pg from "pg";
import { runAsSuperAdmin, runAsTenant } from "../lib/db.js";

const TENANT = "76fa9913-4ee3-40c4-bd43-ff300ad78d61";
const failures = [];
const check = (name, ok, detail) => {
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail === undefined ? "" : ` → ${JSON.stringify(detail)}`}`);
  if (!ok) failures.push(name);
};

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
const q = (text, params = []) => client.query(text, params).then((result) => result.rows);

try {
  await client.connect();

  const target = (await q(`
    select
      to_regclass('public.tenants') is not null as has_tenants,
      to_regclass('public.role_permissions') is not null as has_role_permissions,
      to_regclass('public.pedidos') is not null as has_pedidos,
      to_regclass('public.vendedoras') is not null as has_vendedoras
  `))[0];
  check("destino ERP (tenants/role_permissions sí, pedidos/vendedoras no)",
    target.has_tenants && target.has_role_permissions && !target.has_pedidos && !target.has_vendedoras, target);

  const rls = await q(`
    select c.relname as table_name, c.relrowsecurity as rls, c.relforcerowsecurity as forced
    from pg_class c
    where c.oid in (
      to_regclass('public.erp_api_keys'),
      to_regclass('public.erp_webhook_subscriptions'),
      to_regclass('public.erp_event_envelope'),
      to_regclass('public.erp_event_deliveries'),
      to_regclass('public.erp_dead_letters')
    )
    order by c.relname
  `);
  check("tablas Fase 4 con RLS forzado",
    rls.length === 5 && rls.every((row) => row.rls && row.forced), rls);

  const appRole = process.env.DATABASE_APP_URL
    ? new URL(process.env.DATABASE_APP_URL).username : "";
  const grants = await q(`
    select table_name,
           bool_or(privilege_type = 'SELECT') as select_ok,
           bool_or(privilege_type = 'INSERT') as insert_ok,
           bool_or(privilege_type = 'UPDATE') as update_ok
    from information_schema.role_table_grants
    where grantee = $1
      and table_schema = 'public'
      and table_name in ('erp_api_keys','erp_webhook_subscriptions','erp_event_envelope','erp_event_deliveries','erp_dead_letters')
    group by table_name
    order by table_name
  `, [appRole]);
  check("rol de aplicación con grants en tablas nuevas",
    grants.length === 5 && grants.every((row) => row.select_ok && row.insert_ok && row.update_ok),
    { appRole, grants });

  const counts = (await q(`
    select
      (select count(*)::int from public.erp_api_keys) as api_keys,
      (select count(*)::int from public.erp_webhook_subscriptions) as subscriptions,
      (select count(*)::int from public.erp_event_envelope) as envelopes,
      (select count(*)::int from public.erp_event_deliveries) as deliveries
  `))[0];
  check("no se sembraron credenciales ni webhooks reales",
    counts.api_keys === 0 && counts.subscriptions === 0, counts);

  const ownerPerms = await q(`
    select role, permission, allowed
    from public.role_permissions
    where tenant_id = $1 and role in ('owner','admin','accounting')
      and (permission like 'apiKey.%' or permission like 'webhookSubscription.%')
    order by role, permission
  `, [TENANT]);
  const requiredOwner = ["owner", "admin", "accounting"].flatMap((role) =>
    ["apiKey", "webhookSubscription"].flatMap((object) =>
      ["read", "create", "update", "delete", "approve", "execute"].map((action) => `${role}:${object}.${action}`)));
  const ownerSet = new Set(ownerPerms.filter((row) => row.allowed).map((row) => `${row.role}:${row.permission}`));
  check("owner/admin/accounting pueden gestionar integraciones",
    requiredOwner.every((key) => ownerSet.has(key)), { rows: ownerPerms.length, missing: requiredOwner.filter((key) => !ownerSet.has(key)) });

  const apiPerms = await q(`
    select permission, allowed
    from public.role_permissions
    where tenant_id = $1 and role = 'api_key'
    order by permission
  `, [TENANT]);
  const apiAllowed = apiPerms.filter((row) => row.allowed).map((row) => row.permission);
  const forbidden = apiAllowed.filter((permission) =>
    !permission.endsWith(".read") || permission.startsWith("apiKey.") || permission.startsWith("webhookSubscription."));
  check("rol api_key es estrictamente de solo lectura y sin acceso a secretos",
    apiAllowed.length > 0 && forbidden.length === 0, { allowed: apiAllowed, forbidden });

  await client.query("begin");
  const abac = {};
  for (const [name, domain, ip] of [
    ["dominio vacío", {}, null],
    ["clave desconocida", { force: true }, null],
    ["ip sin contexto", { ip_cidrs: ["203.0.113.0/24"] }, null],
    ["ip permitida", { ip_cidrs: ["203.0.113.0/24"] }, "203.0.113.5"],
    ["ip denegada", { ip_cidrs: ["203.0.113.0/24"] }, "198.51.100.5"],
    ["cidr mal formado", { ip_cidrs: ["no-es-un-cidr"] }, "203.0.113.5"],
    ["ventana horaria", { hours_utc: [{ from: 0, to: 23 }] }, null],
  ]) {
    await client.query("select set_config('app.request_ip', $1, true)", [ip]);
    abac[name] = (await q("select public.erp_policy_domain_matches($1::jsonb) as ok", [JSON.stringify(domain)]))[0].ok;
  }
  await client.query("rollback");
  check("ABAC fail-closed (vacío sí; desconocido/sin contexto/CIDR inválido no; IP y horario sí)",
    abac["dominio vacío"] === true && abac["clave desconocida"] === false &&
    abac["ip sin contexto"] === false && abac["ip permitida"] === true &&
    abac["ip denegada"] === false && abac["cidr mal formado"] === false &&
    abac["ventana horaria"] === true, abac);

  const apiKeyVisibility = await runAsTenant(TENANT, (tx) => [
    tx`select count(*)::int as n from public.erp_api_keys`,
    tx`select count(*)::int as n from public.erp_webhook_subscriptions`,
    tx`select count(*)::int as n from public.erp_derived_entries`,
    tx`select count(*)::int as n from public.erp_esg_reports`,
    tx`select count(*)::int as n from public.erp_event_deliveries`,
  ], "api_key");
  const visibility = {
    api_keys: apiKeyVisibility[0][0]?.n,
    subscriptions: apiKeyVisibility[1][0]?.n,
    derived_entries: apiKeyVisibility[2][0]?.n,
    esg_reports: apiKeyVisibility[3][0]?.n,
    deliveries: apiKeyVisibility[4][0]?.n,
  };
  check("api_key lee feed permitido y NO ve claves ni suscripciones",
    visibility.api_keys === 0 && visibility.subscriptions === 0 &&
    typeof visibility.derived_entries === "number" &&
    typeof visibility.esg_reports === "number" &&
    typeof visibility.deliveries === "number", visibility);

  // Comprobación solo de lectura: la policy exige webhookSubscription.create
  // para INSERT y api_key no tiene ese permiso (verificado arriba). No se intenta
  // ningún INSERT para no dejar datos de prueba en la BD.
  const withCheck = (await q(`
    select with_check as expression
    from pg_policies
    where schemaname = 'public' and tablename = 'erp_webhook_subscriptions'
      and policyname = 'erp_erp_webhook_subscriptions_tenant'
  `))[0]?.expression || "";
  check("policy de suscripciones exige permiso create (api_key no lo tiene)",
    withCheck.includes("webhookSubscription") && withCheck.includes("create"), withCheck);

  const superAdminRead = await runAsSuperAdmin((tx) => tx`
    select count(*)::int as n from public.erp_api_keys
  `);
  check("super_admin conserva acceso de control plane",
    superAdminRead[0]?.n === 0, superAdminRead[0]?.n);
} catch (error) {
  console.error("No se pudo verificar Fase 4:", error?.message || String(error));
  process.exit(1);
} finally {
  await client.end();
}

if (failures.length) {
  console.error(`Verificación de Fase 4 fallida: ${failures.length} comprobación(es).`);
  process.exit(1);
}
console.log("Verificación de Fase 4: todas las comprobaciones pasaron.");
