import test from "node:test";
import assert from "node:assert/strict";
import { resolveApiKey } from "./api-key-auth.js";

const KEY = "erp_live_" + "a".repeat(32);
const requestWith = (header) => ({ headers: { get: (name) => (name === "authorization" ? header : null) } });

test("sin Bearer con formato de API key la petición se deniega", async () => {
  for (const header of ["", "Basic abc", "Bearer sk_live_123", `Bearer ${KEY} extra`]) {
    const result = await resolveApiKey(requestWith(header), "finance.read");
    assert.equal(result.error.status, 401);
    assert.equal(result.error.message, "API key ausente o inválida.");
  }
});

test("una API key válida devuelve tenant, scopes y rol de solo lectura", async () => {
  let seen = null;
  const identity = { tenantId: "t-1", keyId: "k-1", scopes: ["esg.read"], role: "api_key", actorId: "api_key:k-1" };
  const result = await resolveApiKey(requestWith(`Bearer ${KEY}`), "esg.read", {
    serviceFactory: () => ({
      lookupApiKey: async (key, scope) => { seen = { key, scope }; return identity; },
    }),
  });
  assert.deepEqual(result, identity);
  assert.deepEqual(seen, { key: KEY, scope: "esg.read" });
});

test("un error de la key se devuelve genérico y sin el valor de la clave", async () => {
  const error = new Error(`API key ${KEY} no válida`);
  error.status = 401;
  error.publicMessage = "API key no válida";
  const result = await resolveApiKey(requestWith(`Bearer ${KEY}`), "finance.read", {
    serviceFactory: () => ({ lookupApiKey: async () => { throw error; } }),
  });
  assert.deepEqual(result, { error: { status: 401, message: "API key no válida" } });
  assert.equal(JSON.stringify(result).includes(KEY), false);
});
