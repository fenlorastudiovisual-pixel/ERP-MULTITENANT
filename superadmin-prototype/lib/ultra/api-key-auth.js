// Autenticación entrante por API key. No sustituye a la sesión del panel: solo
// habilita el feed de solo lectura y siempre ejecuta con el rol RLS `api_key`.

import { createIntegrationsService } from "./integrations-service.js";
import { accountingError } from "./accounting-service.js";

const BEARER_RE = /^Bearer\s+(erp_(?:live|test)_[A-Za-z0-9_-]{32,})$/;

/**
 * Devuelve `{ tenantId, keyId, scopes, role, actorId }` o
 * `{ error: { status, message } }`. Nunca filtra el motivo exacto del fallo.
 */
export async function resolveApiKey(request, requiredScope = "finance.read", options = {}) {
  const header = String(request?.headers?.get?.("authorization") || "");
  const match = BEARER_RE.exec(header);
  if (!match) return { error: { status: 401, message: "API key ausente o inválida." } };
  try {
    const service = options.serviceFactory
      ? options.serviceFactory()
      : createIntegrationsService();
    return await service.lookupApiKey(match[1], requiredScope);
  } catch (error) {
    const safe = accountingError(error);
    return { error: { status: safe.status, message: safe.publicMessage } };
  }
}
