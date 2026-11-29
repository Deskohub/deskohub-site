import { afterEach, expect, spyOn, test } from "bun:test";
import {
  CacheInvalidationRequest,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Schema } from "effect";
import { deliverFrontendInvalidation } from "./frontend-invalidation-delivery";

const origin = "https://frontend.workspace.test";
const bypass = "synthetic-preview-bypass";
const identity = "synthetic-google-identity";
const payload = Schema.decodeUnknownSync(CacheInvalidationRequest)({
  tags: [workspaceCacheTags.tables],
});

afterEach(() => {
  spyOn(globalThis, "fetch").mockRestore();
});

test("mints for the exact frontend origin and posts tags with the preview bypass header", async () => {
  const fetchRequest = spyOn(globalThis, "fetch");
  fetchRequest.mockResolvedValueOnce(new Response(identity));
  fetchRequest.mockResolvedValueOnce(new Response(null, { status: 204 }));

  await Effect.runPromise(
    deliverFrontendInvalidation(payload, { origin, preview: true, bypass })
  );

  const [metadataCall, deliveryCall] = fetchRequest.mock.calls;
  const metadata = metadataCall && new Request(...metadataCall);
  const delivery = deliveryCall && new Request(...deliveryCall);
  expect(metadata?.headers.get("metadata-flavor")).toBe("Google");
  expect(metadata && new URL(metadata.url).searchParams.get("audience")).toBe(
    origin
  );
  expect(delivery?.url).toBe(`${origin}/api/internal/cache-invalidations`);
  expect(delivery?.headers.get("authorization")).toBe(`Bearer ${identity}`);
  expect(delivery?.headers.get("x-vercel-protection-bypass")).toBe(bypass);
  expect(await delivery?.json()).toEqual(payload);
});

test("handles a non-success frontend response as a delivery failure", async () => {
  const fetchRequest = spyOn(globalThis, "fetch");
  fetchRequest.mockResolvedValueOnce(new Response(identity));
  fetchRequest.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const result = await Effect.runPromise(
    deliverFrontendInvalidation(payload, {
      origin,
      preview: false,
      bypass,
    }).pipe(Effect.result)
  );
  expect(result._tag).toBe("Failure");
  expect(fetchRequest.mock.calls[1]?.[1]?.headers).not.toHaveProperty(
    "x-vercel-protection-bypass"
  );
});
