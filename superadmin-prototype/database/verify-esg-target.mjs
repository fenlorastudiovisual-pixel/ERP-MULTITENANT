// Verificación de seguridad antes de aplicar Fase 3B. Solo lectura.
// Nunca imprime la connection string ni secretos.

import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL no configurada.");
  process.exit(2);
}

const client = new pg.Client({ connectionString: url });
try {
  await client.connect();
  const { rows } = await client.query(`
    select
      to_regclass('public.tenants') is not null as has_tenants,
      to_regclass('public.role_permissions') is not null as has_role_permissions,
      to_regclass('public.pedidos') is not null as has_pedidos,
      to_regclass('public.vendedoras') is not null as has_vendedoras,
      to_regclass('public.erp_esg_metrics') is not null as has_esg_metrics,
      to_regclass('public.erp_esg_observations') is not null as has_esg_observations,
      to_regclass('public.erp_esg_reports') is not null as has_esg_reports
  `);
  const target = rows[0];
  console.log("Destino leído:", JSON.stringify(target));
  if (!target.has_tenants || !target.has_role_permissions || target.has_pedidos || target.has_vendedoras) {
    console.error("Destino no verificado: se esperaba la BD del ERP, no la de Samjuro.");
    process.exit(1);
  }
} catch (error) {
  console.error("No se pudo verificar el destino:", error?.message || String(error));
  process.exit(1);
} finally {
  await client.end();
}
