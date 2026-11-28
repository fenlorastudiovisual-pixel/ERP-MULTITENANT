// Persistencia del estado del Super Admin en Postgres (Neon).
// GET  -> lee el estado guardado; 503 si no hay DATABASE_URL (la app usa localStorage).
// PUT  -> guarda el estado completo.
// DELETE -> restablece el estado vacío.

import { NextResponse } from "next/server";
import { dbEnabled, runAsSuperAdmin } from "../../../lib/db";
import { getSessionUser } from "../../../lib/auth";
import { buildSyncQueries } from "../../../lib/state-sync";
import { syncRecoveryAccessEmails, syncBusinessAppPaths } from "../../../lib/cloudflare-access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function unauthorized() {
  return NextResponse.json(
    { mode: "neon", error: "No autorizado. Inicia sesión como Super Admin." },
    { status: 401 },
  );
}

function sameOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try { return new URL(origin).host === new URL(request.url).host; } catch { return false; }
}

function forbidden() {
  return NextResponse.json({ mode: "neon", error: "Origen no permitido" }, { status: 403 });
}

function serverError(error) {
  return NextResponse.json(
    { mode: "neon", error: error?.message || String(error) },
    { status: 500 },
  );
}

export async function GET(request) {
  if (!dbEnabled) return NextResponse.json({ mode: "local", state: null }, { status: 503 });
  if (!(await getSessionUser(request))) return unauthorized();
  try {
    const rows = await runAsSuperAdmin((tx) => tx`select payload from public.app_state where id = 'main'`);
    return NextResponse.json({ mode: "neon", state: rows[0]?.payload ?? null });
  } catch (error) {
    return serverError(error);
  }
}

export async function PUT(request) {
  if (!dbEnabled) return NextResponse.json({ mode: "local", error: "Sin base de datos" }, { status: 503 });
  if (!sameOrigin(request)) return forbidden();
  if (!(await getSessionUser(request))) return unauthorized();
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ mode: "neon", error: "JSON inválido" }, { status: 400 });
  }
  const payload = body?.state;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return NextResponse.json({ mode: "neon", error: "Falta el objeto state" }, { status: 400 });
  }
  try {
    const results = await runAsSuperAdmin((tx) => [
      tx`
        insert into public.app_state (id, payload)
        values ('main', ${JSON.stringify(payload)}::jsonb)
        on conflict (id) do update
          set payload = excluded.payload, updated_at = now()
        returning updated_at
      `,
      // Doble escritura atómica: el JSONB sigue siendo la fuente de la UI y
      // las tablas operativas quedan sincronizadas en la misma transacción.
      ...buildSyncQueries(tx, payload),
    ]);
    // Access: los correos de los negocios se añaden a la policy de recuperación
    // solo si hay token real. Un fallo de Access nunca impide guardar el ERP.
    let access = { enabled: false, attempted: 0, added: 0, unchanged: 0, failed: 0 };
    try {
      const [summary, paths] = await Promise.all([
        syncRecoveryAccessEmails(
          (Array.isArray(payload.tenants) ? payload.tenants : []).map((tenant) => tenant?.email)
        ),
        syncBusinessAppPaths(),
      ]);
      access = {
        enabled: summary.enabled,
        attempted: summary.attempted + paths.attempted,
        added: summary.added + paths.added,
        unchanged: summary.unchanged + paths.unchanged,
        failed: summary.failed + paths.failed,
        errors: [
          ...summary.results
            .filter((result) => result.ok === false)
            .map((result) => ({
              email: result.email || null, reason: result.reason, detail: result.detail || null,
            })),
          ...paths.results
            .filter((result) => result.ok === false)
            .map((result) => ({
              target: result.target, reason: result.reason, detail: result.detail || null,
            })),
        ],
        paths: paths.results.map((result) => ({
          target: result.target, ok: result.ok, changed: result.changed === true,
          reason: result.reason, paths: result.paths || null,
          pathsSource: result.pathsSource || null,
          pathsObserved: result.pathsObserved || null,
        })),
      };
    } catch {
      // fail-safe: se reporta desactivado, pero el estado ya quedó guardado.
    }
    return NextResponse.json({
      ok: true, mode: "neon", updatedAt: results[0]?.[0]?.updated_at, access,
    });
  } catch (error) {
    return serverError(error);
  }
}

export async function DELETE(request) {
  if (!dbEnabled) return NextResponse.json({ mode: "local", error: "Sin base de datos" }, { status: 503 });
  if (!sameOrigin(request)) return forbidden();
  if (!(await getSessionUser(request))) return unauthorized();
  try {
    await runAsSuperAdmin((tx) => tx`update public.app_state set payload = '{}'::jsonb, updated_at = now() where id = 'main'`);
    return NextResponse.json({ ok: true, mode: "neon" });
  } catch (error) {
    return serverError(error);
  }
}
