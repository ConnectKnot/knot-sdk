import assert from "node:assert/strict";
import { test } from "node:test";
import { KnotError, registerDynamicClient } from "./index.js";

test("registerDynamicClient posts client metadata to the registration endpoint", async () => {
  let url = "";
  let body: unknown;
  const result = await registerDynamicClient({
    name: "Demo",
    redirectUris: ["http://localhost:3000/callback"],
    baseUrl: "https://example.test/api/",
    fetch: async (input, init) => {
      url = String(input);
      body = JSON.parse(String(init?.body));
      return Response.json({ client_id: "client_1" }, { status: 201 });
    },
  });
  assert.equal(url, "https://example.test/api/oauth/register");
  assert.deepEqual(body, { client_name: "Demo", redirect_uris: ["http://localhost:3000/callback"] });
  assert.equal(result.client_id, "client_1");
});

test("registerDynamicClient throws KnotError when registration is rejected", async () => {
  await assert.rejects(
    registerDynamicClient({
      name: "Demo",
      redirectUris: ["bad"],
      fetch: async () => Response.json({ error: "invalid_redirect_uri" }, { status: 400 }),
    }),
    (err: unknown) => err instanceof KnotError && err.status === 400 && err.code === "invalid_redirect_uri",
  );
});
