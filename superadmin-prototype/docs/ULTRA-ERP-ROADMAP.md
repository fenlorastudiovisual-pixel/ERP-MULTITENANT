# Ultra ERP — roadmap de implementación

Este documento materializa la combinación decidida tras revisar ERPNext/Frappe, Huly, NocoBase e IDurar, contrastada con el benchmark 2026 de ERPs enterprise (SAP, Oracle Fusion, NetSuite, Dynamics 365, Workday, Infor, IFS).

**Estado actual: P0 + Fase 2 + Fase 3A (EPM) + Fase 3B (ESG) aplicados y verificados en la BD del ERP.** `npm test` → 80/80 pruebas en verde; `npm run build` → correcto (6 rutas `/negocio/api/ultra/*`). Se aplicaron `ultra-erp-core.sql` (100 sentencias en una transacción; 29 tablas base + 4 de EPM + 3 de ESG) y `seed-ultra-config.sql` (1 entidad, 2 libros, 4 reglas, 1 grupo, 1 miembro, 3 métricas `gov.*` y permisos RLS ampliados a los objetos EPM/ESG). Worker desplegado en la versión `ea61fcde-f2d8-4af0-957a-bd1273915c05`, con UI mínima del Ultra ERP incluida la pestaña ESG. La BD de **Samjuro no se tocó**.

## Principios arquitectónicos (ADR)

- **ADR-001 — Metadatos, pero con RLS real.** Como ERPNext, el dominio se describe en metadatos versionados; a diferencia de ERPNext, las reglas de tenant se compilan a **policies de Postgres**, no quedan solo en Python.
- **ADR-002 — Control plane + data plane.** Como Huly, existe un plano global de identidad/workspace (`erp_entities`) y un data plane por tenant. El routing es determinista por tenant/entidad.
- **ADR-003 — Workflows duraderos.** Como NocoBase v3, los procesos usan estados, guards, effects post-commit, idempotencia y outbox transaccional. No dependemos de su licencia ni de su designer visual.
- **ADR-004 — Ledger innegociable.** El núcleo financiero existe y es append-only; Samjuro ya demostró el patrón `COT → FV → cartera → asiento balanceado`.
- **ADR-005 — Rechazo explícito de IDurar.** No se adopta su modelo de permisos, ni su PDF público, ni su ausencia de tests.
- **ADR-006 — Libros paralelos derivados.** Una operación operativa nunca se reescribe para adaptarla a otro libro. Cada ledger (`operational`, `group`, `statutory`, `fiscal`, `budget`) obtiene su propia versión mediante reglas declarativas con FX histórico. Inspirado en SAP ACDOCA y Oracle Subledger Accounting.
- **ADR-007 — Auditoría append-only con hash-chain.** `erp_audit_events` encadena `hash_prev → hash` por tenant y rechaza `UPDATE`/`DELETE` por trigger. Es la condición no negociable para holdings.
- **ADR-008 — Agentes gobernados.** El agente propone; solo puede ejecutar si está en la allowlist y, cuando aplica, tras aprobación humana. Toda llamada queda trazada.
- **ADR-009 — ESG sin estimaciones.** Toda observación exige `source_ref` y `measured_at`; las derivadas citan `public.…`; todo factor de emisión exige `factor_source_ref`. Solo la dimensión ambiental se convierte a kgCO2e y las brechas se publican, nunca se rellenan.

## Qué se entrega en P0

| Archivo | Qué hace |
|---|---|
| `lib/ultra/metadata.js` | Registro de objetos estilo DocType: tabla, campos, permisos, unicidad, auditoría. Incluye los objetos nuevos de ledger, consolidación, IC, eventos y agentes. |
| `lib/ultra/policies.js` | Compila metadatos a SQL de RLS (`ENABLE/FORCE`, `DROP/CREATE POLICY`) usando `app.tenant_id` y `app.user_role`. |
| `lib/ultra/entities.js` | Jerarquía holding → compañía → sucursal → departamento → centro de costo, con detección de ciclos. |
| `lib/ultra/money.js` | Dinero en unidades menores, IVA incluido y validación de asientos balanceados. |
| `lib/ultra/workflow.js` | Motor duradero puro: estados, guards, effects, idempotencia, reintentos y outbox. |
| `lib/ultra/workflow-store.js` | Adaptador a Postgres sobre `runAsTenant`: agrupa operaciones en una transacción, prohíbe mezclar tenants y no ejecuta DDL. El cliente `db.js` se importa de forma diferida. |
| `lib/ultra/ledger.js` | Libros paralelos, reglas de contabilización, tasas vigentes por fecha y derivación balanceada sin mutar la operación. |
| `lib/ultra/consolidation.js` | Grupos con vigencia, participación no controladora, CTA PVA/VAL y agregación con eliminaciones. |
| `lib/ultra/intercompany.js` | Matching determinista por par/moneda/clave con tolerancia en unidades menores y asientos de eliminación balanceados. |
| `lib/ultra/tax.js` | Reglas fiscales por jurisdicción y vigencia; IVA incluido (Samjuro) y exclusivo; validación de payload de factura electrónica sin credenciales. |
| `lib/ultra/observability.js` | `trace_id`/`span_id`, redacción de secretos en contexto y evaluación de SLO. |
| `lib/ultra/agents.js` | Definición de agente, allowlist de herramientas, gate humano, ejecución y traza. |
| `lib/ultra/esg.js` | Motor puro ESG: métricas, observaciones trazables, reporte con brechas y comparación sin mezclar unidades. |
| `lib/ultra/esg-service.js` | Persistencia ESG, gobernanza derivada de tablas reales y reportes idempotentes. `runner` inyectable e importación diferida de `db.js`. |
| `lib/ultra/index.js` | Barrel único de los módulos anteriores. |
| `database/ultra-erp-core.sql` | Migración aditiva aplicada: control plane, libros, FX, consolidación, intercompany, event envelope, feature flags, agentes, hash-chain, tablas EPM y ESG. |
| `lib/ultra/*.test.mjs` | 80 pruebas unitarias sin bases de datos ni dependencias nuevas. |

## Brechas cerradas frente al benchmark

| Brecha detectada | Respuesta en P0 |
|---|---|
| Un solo libro para todas las entidades | `erp_ledgers` + `erp_posting_rules` + `erp_derived_entries` |
| Sin moneda funcional por entidad ni FX histórico | `erp_currency_rates` con `spot/closing/average/historical` |
| Sin consolidación de holding | `erp_consolidation_groups`, `erp_consolidation_members`, NCI y CTA |
| Sin eliminaciones intercompañía | `erp_intercompany_pairs`, `erp_ic_transactions`, `erp_elimination_entries` |
| Fiscalidad hardcodeada al 19 % | `erp_tax_rules` por jurisdicción/vigencia; Samjuro sigue en modo inclusivo |
| Eventos sin contrato | `erp_event_envelope`, `erp_event_deliveries`, `erp_dead_letters` |
| Auditoría editable | triggers de hash-chain e inmutabilidad en `erp_audit_events` |
| IA sin gobernanza | `erp_agent_definitions`, `erp_tool_allowlists`, `erp_approval_gates`, `erp_agent_traces` |
| Logs con secretos | redacción obligatoria antes de emitir cualquier envelope |
| ESG sin fuente verificable | `erp_esg_observations` exige `source_ref`/`measured_at`; derivadas citan `public.…`; factores exigen `factor_source_ref` y las brechas se publican |

## Convención de contexto

`lib/db.js` ya fija dentro de la misma transacción:

- `app.tenant_id`
- `app.user_role`
- `app.actor_id`

Las policies nuevas usan las funciones existentes `public.current_tenant_id()` y `public.is_superadmin()`. `createPgWorkflowStore` recibe el `runner` inyectable; en pruebas se sustituye sin abrir conexión.

## Migración

La migración SQL **ya se aplicó en la BD del ERP** (verificada: 29 tablas `erp_*`, sin tablas de Samjuro). Se ejecutó desde `superadmin-prototype`, con el entorno cargado desde `.env.local`:

```powershell
.\node_modules\.bin\dotenvx.cmd run -f .env.local -- node database/migrate-ultra-core.mjs --confirm=ULTRA-CORE
.\node_modules\.bin\dotenvx.cmd run -f .env.local -- node database/apply-ultra-seed.mjs --confirm=ULTRA-SEED
.\node_modules\.bin\dotenvx.cmd run -f .env.local -- node database/verify-esg-target.mjs
.\node_modules\.bin\dotenvx.cmd run -f .env.local -- node database/verify-esg.mjs
```

Node no carga `.env.local` automáticamente; por eso se usa `dotenvx`. El migrador usa el protocolo Postgres completo (`pg`) porque el endpoint HTTP de Neon no persiste DDL multi-sentencia; `database/split-sql.mjs` separa las 100 sentencias respetando comentarios, comillas y bloques `$$`. Todo se ejecuta en una sola transacción. El SQL no contiene `DELETE`, `TRUNCATE` ni `DROP TABLE`: solo `CREATE IF NOT EXISTS`, `ALTER ... ADD COLUMN`, `DROP/CREATE POLICY`, `DROP/CREATE TRIGGER`, constraints condicionales y el trigger de hash-chain de auditoría.

## Verificación de P0

```powershell
npm test       # 48 tests, 48 pass, 0 fail (antes de Fase 2)
npm run build  # compile + typecheck + 6 páginas estáticas OK
```

## Qué se entrega en Fase 2 (API de contabilidad derivada)

| Archivo | Qué hace |
|---|---|
| `lib/ultra/accounting-service.js` | Servidor únicamente. Lee configuración, deriva asientos por libro, persiste con `ON CONFLICT DO NOTHING` y consolida. `runner` inyectable e importación diferida de `db.js`. |
| `lib/ultra/workflow-definitions.js` | Registro allowlisted: un solo workflow (`ultra.close`), eventos `submit/approve/reject` y guardas por rol `owner/admin/accounting`. La API no acepta definiciones del body. |
| `lib/ultra/ledger.js` | Añade `rounding_account`; la diferencia de redondeo FX se cierra en `rounding_difference`, nunca se reparte entre cuentas reales. |
| `lib/ultra/workflow.js` | `posted` es estado terminal, para que el cierre contable complete el workflow. |
| `lib/ultra/metadata.js` | Registro actualizado con `rounding_account` y `entity_id`. |
| `app/negocio/api/ultra/ledgers/route.js` | `GET`: libros, reglas, tasas, grupos y miembros. Requiere `finance.view`. |
| `app/negocio/api/ultra/postings/route.js` | `GET`: asientos derivados. `POST`: deriva desde un asiento operativo publicado; `dryRun` calcula sin escribir. Requiere `finance.view` / `journal.post`. |
| `app/negocio/api/ultra/consolidations/route.js` | `GET`: grupos/miembros. `POST`: consolidación con vigencia, FX, eliminaciones y NCI. Solo lectura. Requiere `finance.view`. |
| `app/negocio/api/ultra/workflows/route.js` | `GET`: ejecuciones debidas y definiciones. `POST`: `start/advance/resume/run_due` sobre el registro permitido. Requiere `journal.post`. |
| `database/seed-ultra-config.sql` | Configuración mínima aplicada: entidad `Samjuro`, libros `local`/`group` en COP, 4 reglas y grupo `SAMJURO`. Sin tasas ni importes inventados. |
| `lib/ultra/accounting-service.test.mjs` y `workflow-definitions.test.mjs` | 7 pruebas nuevas sin base de datos. |

### Endpoints

| Método y ruta | Body | Resultado |
|---|---|---|
| `GET /negocio/api/ultra/ledgers` | — | Configuración del tenant. |
| `GET /negocio/api/ultra/postings?limit=60` | — | Últimos asientos derivados. |
| `POST /negocio/api/ultra/postings` | `{ "sourceId": "<uuid asiento publicado>", "dryRun": true, "ledgerCodes": ["local","group"], "rateType": "closing" }` | `dryRun` devuelve el plan; sin `dryRun` inserta de forma idempotente y audita. |
| `GET /negocio/api/ultra/consolidations` | — | Grupos y miembros vigentes. |
| `POST /negocio/api/ultra/consolidations` | `{ "groupCode": "SAMJURO", "date": "2026-11-30", "rateType": "closing" }` | Balance consolidado con NCI y eliminaciones. |
| `GET /negocio/api/ultra/workflows` | — | Definiciones permitidas y ejecuciones debidas. |
| `POST /negocio/api/ultra/workflows` | `{ "action": "start", "entityType": "closing", "entityId": "<uuid>", "context": { "date": "2026-11-30" } }` | Inicia o reanuda el cierre gobernado. `advance` acepta solo `submit/approve/reject`. |

Si la migración aún no está aplicada, estas rutas responden `503` con un mensaje seguro («La migración Ultra ERP no está aplicada en esta base de datos…»). No se filtran cadenas de conexión ni detalles de Postgres.

### Orden manual para activar Fase 2

1. Aplicar `database/ultra-erp-core.sql` en una base de **pruebas**, con `node database/migrate-ultra-core.mjs --confirm=ULTRA-CORE`.
2. Revisar y aplicar `database/seed-ultra-config.sql` en el mismo entorno (solo `INSERT ... ON CONFLICT DO NOTHING`).
3. Verificar `GET /negocio/api/ultra/ledgers`: deben aparecer 2 libros, 4 reglas, 1 grupo y 1 miembro.
4. Tomar un `id` real de `public.journal_entries` con `status='posted'` y llamar a `POST /negocio/api/ultra/postings` con `dryRun:true`.
5. Revisar que cada asiento derivado esté balanceado; solo entonces repetir sin `dryRun`.
6. Probar `POST /negocio/api/ultra/consolidations` con `groupCode: "SAMJURO"` y una fecha válida.
7. Probar el cierre con `POST /negocio/api/ultra/workflows` (`start` → `submit` → `approve`) con un rol `owner`/`accounting`.
8. Recién después de esa validación, desplegar el Worker y avisar al usuario.

### Verificación de Fase 2

```powershell
npm test       # 58 tests, 58 pass, 0 fail
npm run build  # compile + typecheck + 4 rutas /ultra/* en el manifiesto
```

### Validación en BD real (ya ejecutada)

- Configuración leída con RLS real: libros `local`/`group` en COP, 4 reglas, grupo `SAMJURO`.
- Asiento operativo real `20bd9f33-…` (`invoice`, 2026-11-28, 3 líneas, `$ 1.744.108`).
- `dryRun`: 2 asientos derivados, ambos balanceados. Persistencia: `inserted: 2`, reintento `0` (idempotente).
- Consolidación corregida para usar **solo el libro `group`**: `$ 1.744.108`, sin duplicar el libro local.
- Workflow `ultra.close`: `draft → review → posted`; el guard bloquea al rol `sales` y aprueba `accounting`.

Durante la validación se corrigieron tres defectos reales: el migrador multi-sentencia con Neon HTTP, la falta de unicidad `(tenant_id, id)` en `erp_workflow_instances` y el formato del resultado de idempotencia devuelto por el store Postgres.

## Fase 3A — EPM y tesorería (aplicada)

| Archivo | Qué hace |
|---|---|
| `lib/ultra/epm.js` | Motores puros: presupuestos por dimensión, comparación en unidades menores, posición de caja y previsión (`budget` / `recent_average`). Rechaza comparar monedas distintas sin tasas reales. |
| `lib/ultra/epm-service.js` | Persistencia en `erp_budgets`, `erp_budget_lines`, `erp_cash_positions` y `erp_forecasts`. Lee los reales solo del libro `group`. `runner` inyectable e importación diferida de `db.js`. |
| `app/negocio/api/ultra/epm/route.js` | `GET` con `finance.view` y `POST` con `journal.post` para `budget`, `cash` y `forecast`. El tenant siempre viene de la sesión. |
| `lib/ultra/metadata.js` y `database/ultra-erp-core.sql` | Cuatro objetos nuevos con RLS forzado, trigger `touch_updated_at` y reglas en `erp_policies`. |
| `lib/ultra/epm.test.mjs` y `lib/ultra/epm-service.test.mjs` | 11 pruebas nuevas sin base de datos. |

### Endpoints EPM

| Método y ruta | Resultado |
|---|---|
| `GET /negocio/api/ultra/epm?view=budgets` | Presupuestos con sus líneas hidratadas desde unidades menores. |
| `GET /negocio/api/ultra/epm?view=comparison&budgetId=<uuid>&dimensions=<json>` | Presupuesto vs. asientos derivados del libro `group` en el periodo; filtra por dimensión. |
| `GET /negocio/api/ultra/epm?view=cash` / `?view=forecast` | Posiciones de caja y previsiones guardadas. |
| `POST /negocio/api/ultra/epm` | `{ "action": "budget", ... }`, `{ "action": "cash", ... }` o `{ "action": "forecast", ... }`. Requiere `journal.post` y audita la escritura. |

### Reglas de dinero

- Importes persistidos **siempre en unidades menores**; COP/CLP sin decimales.
- `defineBudget` guarda unidades mayores ya normalizadas y `compareBudget` convierte una sola vez: USD no duplica escala.
- **No se inventa FX**: comparar un presupuesto en moneda distinta a la de reporte falla con un mensaje explícito.
- La comparación usa únicamente el libro `group`, nunca el libro local, para no duplicar importes.
- Re-guardar un presupuesto usa el `id` real devuelto por `ON CONFLICT` antes de insertar las líneas: evita violación de FK y conserva la idempotencia.

### Validación en BD real (ya ejecutada)

- Reales de noviembre del asiento derivado: 3 líneas, débito/crédito `$ 1.744.108`.
- Presupuesto `PT-2026-11-SAMJURO`, creado con esas cuentas y dimensiones reales: comparación con **3 filas y desviación 0**; re-guardado idempotente con el mismo id.
- Caja al 2026-11-30: entradas `$ 1.744.108`, salidas `$ 1.744.108`, cierre `0`. Reintento sin duplicados.
- Previsión: método `recent_average`, periodos `2026-12` y `2027-01`, 2 filas. Reintento sin duplicados.
- RLS real: el rol `sales` ve **0** presupuestos; `owner` ve los permitidos.
- El presupuesto de debug `PT-DEBUG` se eliminó al terminar; quedó solo el presupuesto derivado de datos reales.

Durante la validación se corrigieron seis defectos: expectativa de desviación mal calculada en un test, doble conversión de escala en USD, importación de `fromMinor` desde el módulo equivocado, FK rota al re-guardar presupuestos, `budget.id=null` sobrescribiendo el id devuelto por la BD y `method=null` al guardar previsiones.

## Fase 3B — ESG trazable (aplicada)

| Archivo | Qué hace |
|---|---|
| `lib/ultra/esg.js` | Motor puro: define métricas, valida observaciones, agrega reportes, calcula brechas y compara periodos sin mezclar unidades. |
| `lib/ultra/esg-service.js` | Persiste definiciones/observaciones/reportes y deriva gobernanza de `erp_audit_events`, `erp_derived_entries` y `erp_workflow_instances`. `runner` inyectable e importación diferida de `db.js`. |
| `app/negocio/api/ultra/esg/route.js` | `GET` con `finance.view` y `POST` con `journal.post`. El tenant siempre surge de la sesión. |
| `database/ultra-erp-core.sql` y `lib/ultra/metadata.js` | Tres objetos ESG con RLS forzado, unicidad por tenant, `CHECK` de fuente y triggers `touch_updated_at`. |
| `database/seed-ultra-config.sql` | Solo las definiciones `gov.audit_events`, `gov.balanced_entries` y `gov.posted_closures`. Sin observaciones ni factores inventados. |
| `lib/ultra/esg.test.mjs` y `lib/ultra/esg-service.test.mjs` | 11 pruebas nuevas sin base de datos. |
| `database/verify-esg-target.mjs` y `database/verify-esg.mjs` | Comprobación de destino (solo lectura) y verificación real de gobernanza, reporte y RLS. |

### Endpoints ESG

| Método y ruta | Resultado |
|---|---|
| `GET /negocio/api/ultra/esg?view=metrics` | Definiciones de métricas del tenant. |
| `GET /negocio/api/ultra/esg?view=observations&period=YYYY-MM` | Observaciones con `source_ref` y `measured_at`. |
| `GET /negocio/api/ultra/esg?view=report&period=YYYY-MM` | Reporte calculado, sin persistir. |
| `GET /negocio/api/ultra/esg?view=reports` | Reportes guardados, idempotentes por tenant/periodo. |
| `GET /negocio/api/ultra/esg?view=comparison&from=YYYY-MM&to=YYYY-MM` | Comparación del mismo código y unidad entre periodos. |
| `POST /negocio/api/ultra/esg` | `{ "action": "metric" | "observation" | "report" | "derive", ... }`. Requiere `journal.post` y audita cada escritura. |

### Reglas de trazabilidad

- Toda observación exige `source_ref` no vacío y `measured_at` en formato `YYYY-MM-DD`; el `CHECK` de Postgres y el motor lo verifican por duplicado.
- Una observación `derived` solo puede citar una tabla pública (`public.…`). No se acepta texto libre como fuente derivada.
- Un factor de emisión solo se aplica si trae `factor_source_ref`; sin él, la brecha se publica y no se convierte a kgCO2e.
- Solo la dimensión `environmental` se convierte a kgCO2e: los recuentos de gobernanza nunca se transforman en emisiones.
- La cobertura `3/3` observada en producción significa **solo gobernanza**: no hay definiciones ambientales/sociales hasta que exista una fuente verificable. No es una declaración de neutralidad climática.

### Validación en BD real (ya ejecutada)

- Destino verificado antes del DDL: ERP (`tenants`/`role_permissions` sí; `pedidos`/`vendedoras` no). Samjuro intacto.
- Migración aditiva: 100 sentencias en una sola transacción; `erp_esg_metrics`, `erp_esg_observations` y `erp_esg_reports` con RLS `true` y `FORCE true`.
- Seed: 3 métricas `gov.*` y permisos RLS para `owner`/`admin`/`accounting`.
- Gobernanza derivada para `2026-11`: eventos de auditoría `0` (ninguna fila real en `erp_audit_events`), asientos balanceados `2`, cierres posteados `1`. Cero significa ausencia real, no estimación.
- Reporte guardado con cobertura `3/3`, `co2e_total = 0` y `gaps = []`; las brechas existen como mecanismo y se muestran cuando una métrica no tiene observación o factor con fuente.
- RLS real: el rol `sales` ve **0** métricas ESG.
- Sin sesión, `/negocio/api/ultra/esg?view=metrics` responde `401` en ambos dominios; `/negocio` responde `200`.

Durante la validación se corrigieron tres defectos del primer borrador: `scope` se enviaba como UUID a una columna de texto, la gobernanza derivada no resolvía la métrica por `metric_code` y los contadores de `runAsTenant` se leían como filas en vez de resultados.

### Qué sigue y qué falta en Fase 3B

- **Sigue:** Fase 4 (integraciones con webhooks firmados, SSO y API keys con rotación) y recorrer la UI ESG con una sesión real de `owner`.
- **Falta:** fuentes verificables para métricas ambientales y sociales, factores de emisión con referencia y entidades FX reales para extender ESG/consolidación al holding. No se inventan.

## Fases siguientes

1. ~~**Fase 1 — Seed de metadatos.**~~ Aplicado en BD.
2. ~~**Fase 2 — API de contabilidad derivada.**~~ Aplicada y verificada en BD real.
3. ~~**Fase 3A — EPM y tesorería.**~~ Aplicada y verificada en BD real.
4. ~~**Fase 3B — ESG trazable.**~~ Aplicada y verificada en BD real.
5. **Fase 4 — Integraciones.** Webhooks firmados, OAuth2/OIDC/SAML, conectores y API keys con rotación.
6. ~~**Fase 5 — UI mínima del Ultra ERP.**~~ Pestaña `Ultra ERP` desplegada con seis subsecciones. **Falta** PWA/offline, vistas guardadas en URL y comandos contextuales avanzados.

## UI mínima del Ultra ERP

La pestaña **Ultra ERP** de `app/negocio/page.js` consume las seis APIs con la sesión del panel y usa los mismos componentes (`Panel`, `Stat`, `Table`, `Field`, `Tabs`) que el resto del ERP:

| Subsección | Qué permite |
|---|---|
| Libros y reglas | Ver libros paralelos, moneda, libro base, reglas de derivación, grupos y miembros. |
| Asientos derivados | Simular un plan (`dryRun`) y contabilizarlo; listar asientos por libro con débito/crédito. |
| Consolidación | Elegir grupo y fecha de corte, calcular y ver líneas que deben cuadrar. |
| Workflows | Ver definiciones allowlisted, iniciar un cierre idempotente y avanzar con eventos permitidos. |
| EPM y caja | Guardar presupuestos, comparar contra el libro `group`, registrar caja y calcular previsiones. |
| ESG | Derivar gobernanza real, definir observaciones con fuente obligatoria, generar reportes con brechas y comparar periodos. |

`npm test` → 80/80; `npm run build` → correcto; Worker en versión `ea61fcde-f2d8-4af0-957a-bd1273915c05`.

## Lo que NO se hizo todavía

- No se modificó `SAMJURO`: la verificación previa confirmó que `DATABASE_URL` apunta al ERP (`tenants`/`role_permissions` sí; `pedidos`/`vendedoras` no).
- Sí se aplicó DDL aditivo a la BD del ERP, con confirmación explícita y en una transacción.
- No se tocó `pedidos`, `pedido_items`, `vendedoras`, `panel_acceso`, `auth.users` ni secretos.
- Worker desplegado después de la validación EPM, la UI y ESG: versión `ea61fcde-f2d8-4af0-957a-bd1273915c05` (anteriores: `c798a156-…`, `16577602-…`, `f06ee300-…`). Las seis rutas `/negocio/api/ultra/*` existen en producción y responden `401` sin sesión en ambos dominios; `/negocio` responde `200`.
- La UI solo muestra y escribe dentro del tenant de la sesión: no hay selector de tenant del Ultra ERP ni formularios de tasas FX.
- No se probó consolidación multi-entidad ni FX real: faltan entidades y fuente de tasas; no se inventan.
- No se sembraron observaciones ambientales, sociales ni factores de emisión: no hay fuente verificable en el piloto.
