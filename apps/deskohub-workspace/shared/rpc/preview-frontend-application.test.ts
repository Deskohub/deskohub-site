import { expect, test } from "bun:test";
import { previewFrontendOrigin } from "@deskohub/workspace-cloud-run/preview-generation";
import { discoveryTools } from "@deskohub/workspace-ports";
import {
  CampaignUnsubscribeRejected,
  CampaignUnsubscribeToken,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { installedPair } from "./preview-frontend-application.test-utils";
import { previewFrontendBootstrap } from "./preview-frontend-bootstrap";
import { bootWorld, recordsFor } from "./preview-frontend-bootstrap.test-utils";
import { previewFrontendSession } from "./preview-frontend-session";
import { previewCaller } from "./preview-frontend-startup.test-utils";
import { createPreviewMcpFetch } from "./preview-mcp-client.test-utils";
import { previewPublicDiscovery } from "./preview-public-discovery.test-utils";
import { PreviewBackendUnavailable } from "./workspace-backend-preview.server";

const { publishedRecordVersion } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/install-preview-binding.test-utils.mjs",
    import.meta.url
  ).href
);
const { migrationFixture } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/verify-preview-migration.test-utils.mjs",
    import.meta.url
  ).href
);
const { publishedApplication } = await import(
  new URL(
    "../../../deskohub-workspace-api/src/preview-application.test-utils.mjs",
    import.meta.url
  ).href
);

const { taskWorker, signTasks } = await import(
  new URL(
    "../../../deskohub-workspace-api/src/preview-task-worker.test-utils.mjs",
    import.meta.url
  ).href
);

async function separateContainerPair() {
  const { start, mock } = migrationFixture();
  const first = await start(1);
  const second = await start(2);
  const before = mock.writes.length;
  const firstVersion = await publishedRecordVersion(first.options);
  const secondVersion = await publishedRecordVersion(second.options);
  return {
    mock,
    before,
    first,
    second,
    firstVersion,
    secondVersion,
    records: recordsFor(firstVersion.bytes, secondVersion.bytes),
    versions: [firstVersion.name, secondVersion.name],
    bindings: [firstVersion.bytes, secondVersion.bytes],
  };
}

for (const [source, prepare] of [
  ["separate containers", separateContainerPair],
  ["the installed records", installedPair],
] as const) {
  test(`the approved frontend uses its own application and receives its worker's callback using ${source}`, async () => {
    const {
      mock,
      before,
      first,
      second,
      firstVersion,
      secondVersion,
      records,
      versions,
      bindings,
    } = await prepare();
    const one = await publishedApplication(mock, first.options, firstVersion);
    const two = await publishedApplication(mock, second.options, secondVersion);
    try {
      const oneOrigin = previewFrontendOrigin(one.frontend.env.VERCEL_URL);
      const twoOrigin = previewFrontendOrigin(two.frontend.env.VERCEL_URL);
      if (!oneOrigin || !twoOrigin) {
        throw new Error("Missing preview frontend origins");
      }
      expect(one.expected.commitSha).toBe(two.expected.commitSha);
      expect(one.expected.deploymentId).not.toBe(two.expected.deploymentId);
      expect(oneOrigin).not.toBe(twoOrigin);
      expect(one.frontend.binding).toEqual(bindings[0]);
      expect(two.frontend.binding).toEqual(bindings[1]);
      const signer = await signTasks();
      for (const [active, other, origin, sample, installation] of [
        [one, two, oneOrigin, first, firstVersion],
        [two, one, twoOrigin, second, secondVersion],
      ] as const) {
        const world = bootWorld(
          active.expected,
          records,
          active.expected.deploymentId,
          active.frontend
        );
        try {
          const send = (request: Request) => active.handler(request);
          world.provider.answer = send;
          const replay = await Effect.runPromise(
            Effect.scoped(
              Effect.gen(function* () {
                const session = yield* previewFrontendBootstrap(world.input, {
                  ...world.dependencies,
                  googleIdentityKeys: signer.keys,
                });
                const result = session
                  .withClient(previewCaller, (client) =>
                    client.unsubscribeOneClick({
                      token: CampaignUnsubscribeToken.make(
                        "unsigned-local-preview"
                      ),
                    })
                  )
                  .pipe(Effect.flip);
                expect(yield* result).toEqual(
                  new CampaignUnsubscribeRejected()
                );
                expect(world.stages).toEqual([
                  "subject",
                  "exchange",
                  "subject",
                  "exchange",
                  "identity",
                  "probe",
                  "rpc",
                ]);
                const swapped = yield* Effect.flip(
                  previewFrontendSession(
                    { ...active.frontend, binding: other.frontend.binding },
                    world.dependencies
                  )
                );
                expect(swapped).toBeInstanceOf(PreviewBackendUnavailable);
                world.provider.answer = async (request) =>
                  request.method === "POST"
                    ? other.handler(request)
                    : send(request);
                expect(yield* result).toEqual(
                  new PreviewBackendUnavailable({
                    reason: "http-status",
                    status: 503,
                  })
                );
                world.provider.answer = async (request) =>
                  other.handler(request);
                expect(yield* result).toBeInstanceOf(PreviewBackendUnavailable);
                expect(world.stages).toEqual([
                  "subject",
                  "exchange",
                  "subject",
                  "exchange",
                  "identity",
                  "probe",
                  "rpc",
                  "probe",
                  "rpc",
                  "probe",
                ]);
                world.provider.answer = send;
                const beforeDiscovery = world.stages.length;
                const discovery = yield* previewPublicDiscovery(
                  session,
                  origin
                ).inspect();
                const discoveryStages = world.stages.slice(beforeDiscovery);
                expect(discoveryStages[0]).toBe("probe");
                expect(discoveryStages.length).toBeGreaterThan(1);
                expect(
                  discoveryStages.slice(1).every((stage) => stage === "rpc")
                ).toBe(true);
                expect(discovery.serverVersion?.name).toBe("dh-workspace");
                expect(discovery.serverVersion?.websiteUrl).toBe(origin);
                expect(
                  discovery.tools.some((tool) => tool.name.startsWith("admin_"))
                ).toBe(false);
                for (const name of Object.values(discoveryTools)) {
                  const tool = discovery.tools.find(
                    (item) => item.name === name
                  );
                  expect(tool?.description).toBeTruthy();
                  expect(tool?.inputSchema.type).toBe("object");
                  expect(tool?.inputSchema.properties).toHaveProperty("locale");
                  if (name !== discoveryTools.offerings) {
                    expect(tool?.inputSchema.properties).toHaveProperty(
                      "family"
                    );
                    expect(tool?.inputSchema.properties).toHaveProperty("date");
                    expect(tool?.inputSchema.required).toEqual(
                      expect.arrayContaining(["family", "date"])
                    );
                  }
                  if (name === discoveryTools.quote) {
                    expect(tool?.inputSchema.properties).not.toHaveProperty(
                      "pass_id"
                    );
                  }
                }
                // Better Auth's database-backed rate limiter runs before
                // `.well-known` metadata hooks, so verify the per-deployment
                // resource metadata URL through the database-free MCP challenge.
                expect(discovery.challengeResponse.status).toBe(401);
                const challenge = discovery.challengeResponse.headers.find(
                  ([name]) => name.toLowerCase() === "www-authenticate"
                )?.[1];
                expect(challenge).toContain(
                  `resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp"`
                );
                // This same session must receive the signed callback without
                // another API request or a second deployment bootstrap.
                const beforeDelivery = world.stages.slice();
                const callback = yield* Effect.promise(async () => {
                  const worker = await taskWorker(
                    mock,
                    sample.options,
                    signer,
                    () => session,
                    installation
                  );
                  try {
                    const task = await worker.publish("tasks-worker");
                    expect(await worker.deliver(task)).toBe(204);
                    return worker.lastCallback();
                  } finally {
                    await worker.dispose();
                  }
                });
                expect(world.stages).toEqual(beforeDelivery);
                return () => session.receive(callback);
              })
            )
          );
          expect((await Effect.runPromise(replay())).status).toBe(503);
          expect(world.expiry.calls).toEqual([
            "tag:workspace-availability-tables",
            "path:/en-US/faq",
          ]);
        } finally {
          await world.dispose();
        }
      }
      expect(records.reads).toEqual(versions);
      expect(mock.writes).toHaveLength(before);
    } finally {
      await Promise.all([one.dispose(), two.dispose()]);
    }
  }, 120000);
}

test("preview MCP transport enforces the per-deployment URL and refuses credentials", async () => {
  const origin = "https://pr-42.preview.example.test";
  let forwarded = 0;
  const fetchMcp = createPreviewMcpFetch(origin, () => {
    forwarded += 1;
    throw new Error("Should not forward rejected MCP request");
  });

  await expect(
    fetchMcp("https://pr-99.preview.example.test/api/mcp", { method: "POST" })
  ).rejects.toThrow("Unexpected MCP request URL");
  await expect(
    fetchMcp(`${origin}/api/auth/get-session`, { method: "GET" })
  ).rejects.toThrow("Unexpected MCP request URL");
  await expect(
    fetchMcp(`${origin}/api/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer synthetic-token" },
    })
  ).rejects.toThrow("Preview MCP transport refuses ambient credentials");
  await expect(
    fetchMcp(`${origin}/api/mcp`, {
      method: "POST",
      headers: { cookie: "better-auth.session_token=synthetic" },
    })
  ).rejects.toThrow("Preview MCP transport refuses ambient credentials");
  expect(forwarded).toBe(0);
});
