// Servidor únicamente. Persiste API keys y suscripciones de webhook, publica
// eventos allowlisted y entrega firmas HMAC con reintentos acotados.
// No ejecuta DDL, no toma el tenant del body y nunca guarda secretos en texto.

import { randomUUID } from "node:crypto";
import { uuidOrNull } from "./workflow-store.js";
import {
  API_KEY_SCOPES,
  WEBHOOK_EVENT_TYPES,
  generateApiKey,
  hashApiKey,
  isApiKeyUsable,
  parseAllowedHosts,
  signWebhookPayload,
  validateEndpoint,
  validateEventTypes,
  validateScopes,
  validateSecretRef,
} from "./integrations.js";

async function defaultRunner(tenantId, build, role, actorId) {
  const { runAsTenant } = await import("../db.js");
  return runAsTenant(tenantId, build, role, actorId);
}

async function defaultAdminRunner(build) {
  const { runAsSuperAdmin } = await import("../db.js");
  return runAsSuperAdmin(build);
}

const json = (value) => JSON.stringify(value ?? []);
const MAX_LIMIT = 500;

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  error.publicMessage = message;
  return error;
}

function clampLimit(value, fallback = 100) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.floor(parsed), MAX_LIMIT) : fallback;
}

function parseScopes(row) {
  if (Array.isArray(row?.scopes)) return row.scopes;
  try { return JSON.parse(String(row?.scopes || "[]")); } catch { return []; }
}

function safeError(error, secret) {
  let text = String(error?.message || error || "error desconocido");
  if (secret) text = text.split(secret).join("[redactado]");
  const safe = text.replace(/erp_(?:live|test)_[A-Za-z0-9_-]+/g, "[api-key-redactada]");
  return safe.slice(0, 300);
}

async function defaultSender(endpoint, body, headers) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  return { ok: response.ok, status: response.status };
}

export function createIntegrationsService(options = {}) {
  const {
    runner = defaultRunner,
    adminRunner = defaultAdminRunner,
    role = "owner",
    actorId = "",
    secret = process.env.SUPERADMIN_KEY,
    secrets = process.env,
    allowedHosts = parseAllowedHosts(process.env.INTEGRATION_ALLOWED_HOSTS),
    sender = defaultSender,
    now = () => new Date(),
    random = () => crypto.getRandomValues(new Uint8Array(24)),
  } = options;

  const query = (tenantId, build) => runner(tenantId, build, role, actorId);
  const nowMs = () => now().getTime();

  async function listApiKeys(tenantId, limit) {
    return query(tenantId, (tx) => tx`
      select id::text as id, name, key_env, key_prefix, key_hint, scopes, status,
             rotated_from::text as rotated_from,
             expires_at::text as expires_at, last_used_at::text as last_used_at,
             created_at::text as created_at
      from public.erp_api_keys
      where tenant_id = ${tenantId}::uuid
      order by created_at desc
      limit ${clampLimit(limit)}
    `);
  }

  async function createApiKey(tenantId, input = {}) {
    const name = String(input.name || "").trim();
    if (!name || name.length > 120) throw fail(422, "name debe tener entre 1 y 120 caracteres");
    const env = input.env === "test" ? "test" : "live";
    const scopes = validateScopes(input.scopes);
    const generated = generateApiKey({ env, random: random(24) });
    const keyHash = await hashApiKey(generated.key, secret);
    const expiresAt = input.expires_at ? new Date(String(input.expires_at)) : null;
    if (expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= nowMs())) {
      throw fail(422, "expires_at debe ser una fecha futura válida");
    }
    if (expiresAt && expiresAt.getTime() - nowMs() > 365 * 24 * 3600 * 1000) {
      throw fail(422, "expires_at no puede superar un año");
    }

    const [row] = await query(tenantId, (tx) => tx`
      insert into public.erp_api_keys
        (tenant_id, name, key_env, key_prefix, key_hint, key_hash, scopes, expires_at, created_by)
      values
        (${tenantId}::uuid, ${name}, ${generated.env}, ${generated.prefix}, ${generated.hint},
         ${keyHash}, ${json(scopes)}::jsonb, ${expiresAt ? expiresAt.toISOString() : null}::timestamptz, ${actorId})
      returning id::text as id, name, key_env, key_prefix, key_hint, scopes, status,
                expires_at::text as expires_at, created_at::text as created_at
    `);
    // La clave en claro se devuelve SOLO aquí. Nunca se registra ni se guarda.
    return { apiKey: row, secret: generated.key };
  }

  async function rotateApiKey(tenantId, id, input = {}) {
    const keyId = uuidOrNull(id);
    if (!keyId) throw fail(422, "id de API key no válido");
    const overlapHours = Number(input.overlapHours ?? 24);
    if (!Number.isFinite(overlapHours) || overlapHours < 1 || overlapHours > 168) {
      throw fail(422, "overlapHours debe estar entre 1 y 168");
    }

    const [current] = await query(tenantId, (tx) => tx`
      select id::text as id, key_env, scopes, status, key_prefix
      from public.erp_api_keys
      where tenant_id = ${tenantId}::uuid and id = ${keyId}::uuid and status = 'active'
    `);
    if (!current) throw fail(404, "API key activa no encontrada");

    const generated = generateApiKey({ env: current.key_env, random: random(24) });
    const keyHash = await hashApiKey(generated.key, secret);
    const overlap = new Date(nowMs() + overlapHours * 3600 * 1000).toISOString();
    const results = await query(tenantId, (tx) => [
      tx`
        update public.erp_api_keys
        set status = 'rotated', expires_at = ${overlap}::timestamptz, updated_at = now()
        where tenant_id = ${tenantId}::uuid and id = ${keyId}::uuid and status = 'active'
        returning id::text as id
      `,
      tx`
        insert into public.erp_api_keys
          (tenant_id, name, key_env, key_prefix, key_hint, key_hash, scopes, rotated_from, created_by)
        values
          (${tenantId}::uuid, ${`rotación de ${current.key_prefix}`}, ${generated.env},
           ${generated.prefix}, ${generated.hint}, ${keyHash}, ${json(parseScopes(current))}::jsonb,
           ${keyId}::uuid, ${actorId})
        returning id::text as id, name, key_env, key_prefix, key_hint, scopes, status,
                  expires_at::text as expires_at, created_at::text as created_at
      `,
    ]);
    if (!results[0]?.length || !results[1]?.length) throw fail(409, "La rotación no se pudo completar");
    return {
      apiKey: results[1][0],
      previous: { id: keyId, expires_at: overlap },
      secret: generated.key,
    };
  }

  async function revokeApiKey(tenantId, id) {
    const keyId = uuidOrNull(id);
    if (!keyId) throw fail(422, "id de API key no válido");
    const [row] = await query(tenantId, (tx) => tx`
      update public.erp_api_keys
      set status = 'revoked', expires_at = now(), updated_at = now()
      where tenant_id = ${tenantId}::uuid and id = ${keyId}::uuid and status <> 'revoked'
      returning id::text as id, status
    `);
    if (!row) throw fail(404, "API key no encontrada o ya revocada");
    return row;
  }

  /** Solo para autenticar una petición entrante: búsqueda global por hash. */
  async function lookupApiKey(key, requiredScope) {
    if (!API_KEY_SCOPES.includes(requiredScope)) throw fail(422, "Scope solicitado no permitido");
    const keyHash = await hashApiKey(key, secret);
    const rows = await adminRunner((tx) => tx`
      select id::text as id, tenant_id::text as tenant_id, scopes, status, expires_at::text as expires_at
      from public.erp_api_keys
      where key_hash = ${keyHash}
    `);
    // Más de una coincidencia es imposible por diseño; si ocurre, se deniega.
    if (rows.length !== 1) throw fail(401, "API key no válida");
    const row = rows[0];
    if (!isApiKeyUsable({ ...row, scopes: parseScopes(row) }, requiredScope, nowMs())) {
      throw fail(401, "API key no válida");
    }
    await query(row.tenant_id, (tx) => tx`
      update public.erp_api_keys set last_used_at = now() where id = ${row.id}::uuid
    `);
    return {
      tenantId: row.tenant_id,
      keyId: row.id,
      scopes: parseScopes(row),
      actorId: `api_key:${row.id}`,
      role: "api_key",
    };
  }

  async function listSubscriptions(tenantId, limit) {
    return query(tenantId, (tx) => tx`
      select id::text as id, code, endpoint, event_types, secret_ref, status,
             max_attempts, created_at::text as created_at
      from public.erp_webhook_subscriptions
      where tenant_id = ${tenantId}::uuid
      order by created_at desc
      limit ${clampLimit(limit)}
    `);
  }

  async function createSubscription(tenantId, input = {}) {
    const code = String(input.code || "").trim();
    if (!code || code.length > 80) throw fail(422, "code debe tener entre 1 y 80 caracteres");
    const endpoint = validateEndpoint(input.endpoint, allowedHosts);
    const eventTypes = validateEventTypes(input.event_types);
    const secretRef = validateSecretRef(input.secret_ref);
    const maxAttempts = Number(input.max_attempts ?? 3);
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
      throw fail(422, "max_attempts debe estar entre 1 y 10");
    }

    const [row] = await query(tenantId, (tx) => tx`
      insert into public.erp_webhook_subscriptions
        (tenant_id, code, endpoint, event_types, secret_ref, max_attempts, created_by)
      values
        (${tenantId}::uuid, ${code}, ${endpoint}, ${json(eventTypes)}::jsonb,
         ${secretRef}, ${maxAttempts}, ${actorId})
      returning id::text as id, code, endpoint, event_types, secret_ref, status,
                max_attempts, created_at::text as created_at
    `);
    return row;
  }

  async function disableSubscription(tenantId, id) {
    const subscriptionId = uuidOrNull(id);
    if (!subscriptionId) throw fail(422, "id de suscripción no válido");
    const [row] = await query(tenantId, (tx) => tx`
      update public.erp_webhook_subscriptions
      set status = 'disabled', updated_at = now()
      where tenant_id = ${tenantId}::uuid and id = ${subscriptionId}::uuid
      returning id::text as id, code, status
    `);
    if (!row) throw fail(404, "Suscripción no encontrada");
    return row;
  }

  async function publishEvent(tenantId, input = {}) {
    const eventType = String(input.event_type || "");
    if (!WEBHOOK_EVENT_TYPES.includes(eventType)) throw fail(422, "Tipo de evento no permitido");
    const eventId = uuidOrNull(input.event_id) || randomUUID();
    const payload = input.payload && typeof input.payload === "object" ? input.payload : {};
    const [inserted] = await query(tenantId, (tx) => tx`
      insert into public.erp_event_envelope
        (tenant_id, event_id, event_type, aggregate_type, aggregate_id, correlation_id, schema_version, payload)
      values
        (${tenantId}::uuid, ${eventId}, ${eventType},
         ${input.aggregate_type || null}, ${input.aggregate_id || null}, ${input.correlation_id || null},
         1, ${JSON.stringify(payload)}::jsonb)
      on conflict (tenant_id, event_id) do nothing
      returning id::text as id
    `);
    let envelopeId = inserted?.id;
    if (!envelopeId) {
      const [existing] = await query(tenantId, (tx) => tx`
        select id::text as id from public.erp_event_envelope
        where tenant_id = ${tenantId}::uuid and event_id = ${eventId}
      `);
      envelopeId = existing?.id;
    }
    if (!envelopeId) throw fail(409, "No se pudo publicar el evento");

    const subscriptions = await query(tenantId, (tx) => tx`
      select id::text as id
      from public.erp_webhook_subscriptions
      where tenant_id = ${tenantId}::uuid and status = 'active'
        and ${eventType} = any (array(select jsonb_array_elements_text(event_types)))
    `);
    const deliveries = [];
    for (const subscription of subscriptions) {
      const [delivery] = await query(tenantId, (tx) => tx`
        insert into public.erp_event_deliveries (tenant_id, envelope_id, subscription_id, endpoint)
        select ${tenantId}::uuid, ${envelopeId}::uuid, ${subscription.id},
               endpoint from public.erp_webhook_subscriptions
        where tenant_id = ${tenantId}::uuid and id = ${subscription.id}::uuid
        on conflict (tenant_id, envelope_id, subscription_id) do nothing
        returning id::text as id, endpoint, status
      `);
      if (delivery) deliveries.push(delivery);
    }
    return { event_id: eventId, envelope_id: envelopeId, deliveries };
  }

  async function listDeliveries(tenantId, limit) {
    return query(tenantId, (tx) => tx`
      select d.id::text as id, d.subscription_id, d.endpoint, d.status, d.attempts,
             d.last_error, d.next_attempt_at::text as next_attempt_at,
             d.delivered_at::text as delivered_at,
             e.event_id, e.event_type, e.occurred_at::text as occurred_at
      from public.erp_event_deliveries d
      join public.erp_event_envelope e on e.id = d.envelope_id and e.tenant_id = d.tenant_id
      where d.tenant_id = ${tenantId}::uuid
      order by d.created_at desc
      limit ${clampLimit(limit)}
    `);
  }

  async function deliverPending(tenantId, input = {}) {
    const limit = clampLimit(input.limit, 20);
    const due = await query(tenantId, (tx) => tx`
      select d.id::text as id, d.subscription_id, d.endpoint, d.attempts,
             s.secret_ref, s.max_attempts, s.status as subscription_status,
             e.event_id, e.event_type, e.payload, e.occurred_at::text as occurred_at
      from public.erp_event_deliveries d
      join public.erp_webhook_subscriptions s on s.id::text = d.subscription_id and s.tenant_id = d.tenant_id
      join public.erp_event_envelope e on e.id = d.envelope_id and e.tenant_id = d.tenant_id
      where d.tenant_id = ${tenantId}::uuid and d.status = 'pending'
        and d.next_attempt_at <= now()
        and s.status = 'active'
      order by d.next_attempt_at
      limit ${limit}
    `);

    const updates = [];
    let delivered = 0;
    let failed = 0;
    let deadLettered = 0;

    for (const item of due) {
      const deliveryId = uuidOrNull(item.id);
      let secretValue = null;
      let outcome = null;
      let errorText = null;
      try {
        // Segunda validación: la configuración pudo cambiar desde la suscripción.
        validateEndpoint(item.endpoint, allowedHosts);
        secretValue = secrets?.[item.secret_ref];
        if (!secretValue) throw fail(503, "Secreto de webhook no configurado en el servidor");
        const timestamp = Math.floor(nowMs() / 1000);
        const body = JSON.stringify({
          schema_version: 1,
          event_id: item.event_id,
          event_type: item.event_type,
          occurred_at: item.occurred_at,
          payload: item.payload,
        });
        const signature = await signWebhookPayload(secretValue, { timestamp, body });
        outcome = await sender(item.endpoint, body, {
          "content-type": "application/json",
          "x-erp-signature": signature,
          "user-agent": "Samjuro-ERP/1.0",
        });
      } catch (error) {
        errorText = safeError(error, secretValue);
      }

      const attempts = Number(item.attempts || 0) + 1;
      if (outcome?.ok) {
        delivered += 1;
        updates.push((tx) => tx`
          update public.erp_event_deliveries
          set status = 'delivered', attempts = ${attempts}, delivered_at = now(),
              last_error = null, next_attempt_at = now()
          where tenant_id = ${tenantId}::uuid and id = ${deliveryId}::uuid
        `);
      } else {
        failed += 1;
        const exhausted = attempts >= Number(item.max_attempts || 3);
        const backoffSeconds = Math.min(60, 2 ** attempts);
        errorText = safeError(
          errorText || `HTTP ${outcome?.status ?? "sin respuesta"}`, secretValue,
        );
        updates.push((tx) => tx`
          update public.erp_event_deliveries
          set status = ${exhausted ? "failed" : "pending"},
              attempts = ${attempts},
              last_error = ${errorText},
              next_attempt_at = now() + (${backoffSeconds} * interval '1 second')
          where tenant_id = ${tenantId}::uuid and id = ${deliveryId}::uuid
        `);
        if (exhausted) {
          deadLettered += 1;
          updates.push((tx) => tx`
            insert into public.erp_dead_letters
              (tenant_id, delivery_id, envelope_id, reason, payload)
            select ${tenantId}::uuid, ${deliveryId}::uuid, e.id, ${errorText}, e.payload
            from public.erp_event_envelope e
            where e.tenant_id = ${tenantId}::uuid and e.event_id = ${item.event_id}
            on conflict (tenant_id, delivery_id) do nothing
          `);
        }
      }
    }

    if (updates.length) await query(tenantId, (tx) => updates.map((build) => build(tx)));
    return { processed: due.length, delivered, failed, deadLettered };
  }

  return {
    listApiKeys,
    createApiKey,
    rotateApiKey,
    revokeApiKey,
    lookupApiKey,
    listSubscriptions,
    createSubscription,
    disableSubscription,
    publishEvent,
    listDeliveries,
    deliverPending,
  };
}
