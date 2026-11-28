// Automatización opcional de Cloudflare Zero Trust Access para el correo de
// recuperación de cada negocio. INACTIVA por defecto: solo se activa si están
// CF_API_TOKEN y CF_ACCOUNT_ID. El token nunca se guarda en el repo ni se
// devuelve en respuestas; solo se lee de variables de entorno.
//
// Endpoints documentados por Cloudflare (API v4):
//   GET  /accounts/{account_id}/access/apps
//   GET  /accounts/{account_id}/access/apps/{app_id}/policies       (políticas legacy de la app)
//   PUT  /accounts/{account_id}/access/apps/{app_id}/policies/{id}  (solo legacy)
//   GET  /accounts/{account_id}/access/policies                     (políticas reutilizables)
//   PUT  /accounts/{account_id}/access/policies/{id}                (solo reutilizables)
// Una política reutilizable aparece también en el listado de la app, pero Cloudflare
// rechaza actualizarla por el endpoint de app: hay que usar el endpoint de cuenta.
// Permiso mínimo del token: "Access: Apps and Policies Write" (o Zero Trust Write).
//
// Regla de seguridad: el correo se AÑADE a `include`; nunca se quita nada, nunca
// se cambia `decision` y se rechaza modificar una policy que ya tenga una regla
// abierta (`everyone`, `login_method` o `auth_method`) en `include`.

const DEFAULT_BASE_URL = "https://api.cloudflare.com/client/v4";
const DEFAULT_APP_NAME = "ERP Multitenant - Recuperacion";
const DEFAULT_POLICY_NAME = "Acceso negocio";
const PANEL_APP_NAME = "ERP Multitenant - Panel negocio";
const BUSINESS_SLUG = "samjuro";
const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const POLICY_FIELDS = [
  "name", "decision", "include", "exclude", "require", "precedence",
  "session_duration", "approval_required", "approval_groups",
  "isolation_required", "purpose_justification_required",
  "purpose_justification_prompt", "mfa_config", "connection_rules",
];

// Campos editables de una Access application. Se toman del GET completo y se
// reenvían tal cual; nunca se inventan ni se reenvían id/fechas/policies.
const APP_FIELDS = [
  "name", "type", "domain", "paths", "destinations", "session_duration", "allowed_idps",
  "auto_redirect_to_identity", "enable_binding_cookie", "http_only_cookie_attribute",
  "same_site_cookie_attribute", "skip_interstitial", "app_launcher_visible",
  "service_auth_401_redirect", "logo_url", "custom_deny_message", "custom_deny_url",
  "cors_headers", "options_preflight_bypass", "tags", "min_auth_age",
  "additional_domains", "mfa_config", "purpose_justification_required",
  "purpose_justification_prompt", "isolation_required", "connection_rules",
  "policy_ids",
];

const norm = (value) => String(value ?? "").trim().toLowerCase();
const normAppName = (value) => norm(value).replace(/[—–−]/g, "-").replace(/\s+/g, " ");

// La API actual de Access reemplazó `paths` por `destinations[].uri`, que
// incluye dominio y ruta (por ejemplo `erp.fenloravisual.com/samjuro*`).
function normalizeHost(value) {
  return String(value ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

function normalizeAppDestinations(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item : item?.uri || item?.domain || item?.path || ""))
    .filter(Boolean)
    .map(normalizeHost);
}

function appendDestinations(app, wantedUris) {
  const items = Array.isArray(app?.destinations) ? [...app.destinations] : [];
  const existing = normalizeAppDestinations(items);
  const added = [];
  for (const uri of wantedUris) {
    if (existing.some((item) => norm(item) === norm(uri))) continue;
    items.push({ type: "public", uri });
    existing.push(uri);
    added.push(uri);
  }
  return { items, existing, added };
}

export function normalizeEmail(value) {
  const email = norm(value);
  return EMAIL_PATTERN.test(email) ? email : null;
}

export function cloudflareAccessEnabled(env = process.env) {
  return Boolean(String(env.CF_API_TOKEN || "").trim() && String(env.CF_ACCOUNT_ID || "").trim());
}

/**
 * Cliente de Access. `fetchImpl` es inyectable para pruebas; en producción usa
 * el fetch global. Todas las llamadas son fail-closed.
 */
export function createCloudflareAccessClient({
  token = "",
  accountId = "",
  appName = DEFAULT_APP_NAME,
  policyName = DEFAULT_POLICY_NAME,
  appId = null,
  policyId = null,
  baseUrl = DEFAULT_BASE_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  const enabled = Boolean(String(token).trim() && String(accountId).trim());

  async function request(path, { method = "GET", body } = {}) {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = await response.json().catch(() => ({}));
    if (!response.ok || json.success === false) {
      const details = Array.isArray(json.errors)
        ? json.errors.map((error) => error?.message || error?.code).filter(Boolean).join("; ")
        : "";
      throw new Error(`Cloudflare API ${response.status}${details ? `: ${details}` : ""}`);
    }
    return json.result;
  }

  async function paged(path) {
    const rows = [];
    for (let page = 1; page <= 20; page += 1) {
      const separator = path.includes("?") ? "&" : "?";
      const result = await request(`${path}${separator}per_page=100&page=${page}`);
      const batch = Array.isArray(result) ? result : [];
      rows.push(...batch);
      if (batch.length < 100) break;
    }
    return rows;
  }

  async function findRecoveryApp() {
    if (appId) return request(`/accounts/${accountId}/access/apps/${appId}`);
    const apps = await paged(`/accounts/${accountId}/access/apps`);
    const wanted = norm(appName);
    const matches = apps.filter((app) =>
      norm(app?.name) === wanted || /negocio\/recuperar/i.test(JSON.stringify(app || {}))
    );
    return matches.length === 1 ? matches[0] : null;
  }

  async function findRecoveryPolicy(targetAppId) {
    // Las políticas reutilizables se listan en la cuenta y también aparecen
    // adjuntas a la app; se unifican por id para no tratarlas como ambiguas.
    const reusable = await paged(`/accounts/${accountId}/access/policies`);

    if (policyId) {
      const reutilizable = reusable.find((policy) => policy?.id === policyId);
      if (reutilizable) return { ...reutilizable, scope: "reusable" };
      const legacy = await request(
        `/accounts/${accountId}/access/apps/${targetAppId}/policies/${policyId}`
      ).catch(() => null);
      return legacy ? { ...legacy, scope: "app" } : null;
    }

    const wanted = norm(policyName);
    const byId = new Map();
    const attached = await paged(`/accounts/${accountId}/access/apps/${targetAppId}/policies`);
    for (const policy of attached.filter((item) => norm(item?.name) === wanted)) {
      byId.set(policy.id, { ...policy, scope: "app" });
    }
    for (const policy of reusable.filter((item) => norm(item?.name) === wanted)) {
      byId.set(policy.id, { ...policy, scope: "reusable" });
    }
    const matches = [...byId.values()];
    return matches.length === 1 ? matches[0] : null;
  }

  function policyBody(policy) {
    const body = {};
    for (const field of POLICY_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(policy, field)) body[field] = policy[field];
    }
    return body;
  }

  function appBody(app, finalDestinations = null) {
    if (!app?.name || !app?.domain || !app?.type) {
      throw new Error("Access application incompleta; no se actualiza");
    }
    const body = {};
    for (const field of APP_FIELDS) {
      if (field === "destinations") continue;
      if (Object.prototype.hasOwnProperty.call(app, field)) body[field] = app[field];
    }
    const destinations = finalDestinations === null
      ? app.destinations
      : finalDestinations;
    if (normalizeAppDestinations(destinations).length === 0) {
      throw new Error("Access application sin destinations; no se actualiza");
    }
    body.destinations = destinations;
    const policyIds = Array.isArray(app.policy_ids)
      ? app.policy_ids
      : Array.isArray(app.policies)
        ? app.policies.map((item) => item?.id).filter(Boolean)
        : null;
    if (policyIds) body.policy_ids = policyIds;
    return body;
  }

  async function findAppByName(names, cachedApps = null) {
    const apps = cachedApps || await paged(`/accounts/${accountId}/access/apps`);
    const wanted = names.map(normAppName);
    const matches = apps.filter((app) => wanted.includes(normAppName(app?.name)));
    return matches.length === 1 ? matches[0] : null;
  }

  return {
    enabled,

    /** Añade un correo a la policy de recuperación. Nunca elimina ni debilita reglas. */
    async ensureRecoveryEmail(value) {
      const email = normalizeEmail(value);
      if (!email) return { ok: false, reason: "correo_invalido" };
      if (!enabled) return { ok: false, skipped: true, reason: "cloudflare_access_no_configurado" };

      try {
        const app = await findRecoveryApp();
        if (!app?.id) return { ok: false, reason: "app_no_encontrada_o_ambigua" };
        const policy = await findRecoveryPolicy(app.id);
        if (!policy?.id) return { ok: false, reason: "policy_no_encontrada_o_ambigua" };
        if (policy.decision !== "allow") return { ok: false, reason: "policy_no_es_allow" };

        const include = Array.isArray(policy.include) ? policy.include : [];
        const abierta = include.some((rule) =>
          rule && (rule.everyone || rule.login_method || rule.auth_method)
        );
        if (abierta) return { ok: false, reason: "include_con_regla_abierta" };

        if (include.some((rule) => norm(rule?.email?.email) === email)) {
          return { ok: true, changed: false, reason: "ya_presente", email };
        }

        const body = policyBody(policy);
        body.include = [...include, { email: { email } }];
        const path = policy.scope === "reusable"
          ? `/accounts/${accountId}/access/policies/${policy.id}`
          : `/accounts/${accountId}/access/apps/${app.id}/policies/${policy.id}`;
        await request(path, { method: "PUT", body });
        return { ok: true, changed: true, email };
      } catch (error) {
        return { ok: false, reason: "error_api", detail: String(error?.message || error) };
      }
    },

    /**
     * Añade destinations a una Access application existente. Nunca quita las
     * actuales y falla cerrado si la app no es única o el body es incompleto.
     */
    async ensureAppPaths({ names, paths }) {
      if (!enabled) return { ok: false, skipped: true, reason: "cloudflare_access_no_configurado" };
      const wanted = (Array.isArray(paths) ? paths : []).map(String).filter(Boolean);
      if (wanted.length === 0) return { ok: false, reason: "sin_paths" };
      try {
        const apps = await paged(`/accounts/${accountId}/access/apps`);
        let found = null;
        // Los nombres son alias del mismo destino: se prueba el primero que
        // identifique una única app. Un nombre ambiguo nunca se actualiza.
        for (const name of names) {
          found = await findAppByName([name], apps);
          if (found) break;
        }
        if (!found?.id) return { ok: false, reason: "app_no_encontrada_o_ambigua" };
        const detail = await request(`/accounts/${accountId}/access/apps/${found.id}`);
        const detailDests = normalizeAppDestinations(detail?.destinations);
        const listDests = normalizeAppDestinations(found?.destinations);
        const source = detailDests.length > 0 ? detail : found;
        if (detailDests.length === 0 && listDests.length === 0) {
          return {
            ok: false, reason: "sin_destinations_en_app",
            detail: "ni el detalle ni el listado devuelven destinations; no se modifica la app",
            pathsObserved: { detail: detail?.destinations ?? null, list: found?.destinations ?? null },
          };
        }
        const known = detailDests.length > 0 ? detailDests : listDests;
        const hostFromDests = known.map((uri) => uri.split("/")[0]).find(Boolean);
        const domain = normalizeHost(hostFromDests || detail?.domain || found?.domain);
        if (!domain) return { ok: false, reason: "sin_dominio_en_app" };
        const wantedUris = wanted.map((path) => `${domain}/${String(path).replace(/^\/+/, "")}`);
        const { items, existing, added } = appendDestinations(source, wantedUris);
        if (added.length === 0) {
          return {
            ok: true, changed: false, reason: "ya_presente", paths: existing,
            pathsSource: detailDests.length > 0 ? "detalle" : "listado",
          };
        }
        const body = appBody({ ...detail, destinations: items }, items);
        await request(`/accounts/${accountId}/access/apps/${found.id}`, { method: "PUT", body });
        return {
          ok: true, changed: true, paths: existing, added,
          pathsSource: detailDests.length > 0 ? "detalle" : "listado",
        };
      } catch (error) {
        return { ok: false, reason: "error_api", detail: String(error?.message || error) };
      }
    },
  };
}

export function createDefaultCloudflareAccessClient(env = process.env) {
  return createCloudflareAccessClient({
    token: env.CF_API_TOKEN,
    accountId: env.CF_ACCOUNT_ID,
    appName: env.CF_ACCESS_RECOVERY_APP_NAME,
    policyName: env.CF_ACCESS_RECOVERY_POLICY_NAME,
    appId: env.CF_ACCESS_RECOVERY_APP_ID,
    policyId: env.CF_ACCESS_RECOVERY_POLICY_ID,
  });
}

/**
 * Sincroniza los correos de los negocios con la policy de recuperación.
 * Nunca lanza: un fallo de Access no debe impedir guardar el estado del ERP.
 */
export async function syncRecoveryAccessEmails(emails, { client = createDefaultCloudflareAccessClient() } = {}) {
  const unique = [...new Set((Array.isArray(emails) ? emails : []).map(normalizeEmail).filter(Boolean))];
  const results = [];
  for (const email of unique) results.push(await client.ensureRecoveryEmail(email));
  return {
    enabled: Boolean(client.enabled),
    attempted: unique.length,
    added: results.filter((result) => result.changed === true).length,
    unchanged: results.filter((result) => result.reason === "ya_presente").length,
    failed: results.filter((result) => result.ok === false).length,
    results,
  };
}

/**
 * Añade las rutas del nombre visible del negocio a las aplicaciones de Access.
 * Conserva `negocio*` para no romper enlaces antiguos y nunca quita paths.
 */
export async function syncBusinessAppPaths({
  client = createDefaultCloudflareAccessClient(),
  slug = BUSINESS_SLUG,
} = {}) {
  const safeSlug = String(slug || "").trim().replace(/[^a-z0-9-]/gi, "").toLowerCase();
  if (!safeSlug) return { enabled: Boolean(client.enabled), attempted: 0, added: 0, unchanged: 0, failed: 1, results: [] };
  const targets = [
    { target: "panel", names: [PANEL_APP_NAME], paths: [`${safeSlug}*`] },
    { target: "recuperacion", names: [DEFAULT_APP_NAME, "ERP Multitenant — Negocio"], paths: [`${safeSlug}/recuperar*`] },
  ];
  const results = [];
  for (const item of targets) {
    results.push({ target: item.target, ...(await client.ensureAppPaths(item)) });
  }
  return {
    enabled: Boolean(client.enabled),
    attempted: results.length,
    added: results.filter((result) => result.changed === true).length,
    unchanged: results.filter((result) => result.reason === "ya_presente").length,
    failed: results.filter((result) => result.ok === false).length,
    results,
  };
}
