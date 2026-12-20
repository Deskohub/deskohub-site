import { expect, test } from "bun:test";
import {
  CampaignUnsubscribeRejected,
  CampaignUnsubscribeToken,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { previewFrontendBootstrap } from "./preview-frontend-bootstrap";
import { bootWorld, recordsFor } from "./preview-frontend-bootstrap.test-utils";
import { previewFrontendSession } from "./preview-frontend-session";

import { previewCaller } from "./preview-frontend-startup.test-utils";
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

test("only the approved frontend can reach its published application handler before any database call", async () => {
  const { start, mock } = migrationFixture();
  const first = await start(1);
  const second = await start(2);
  const before = mock.writes.length;
  const firstVersion = await publishedRecordVersion(first.options);
  const secondVersion = await publishedRecordVersion(second.options);
  const one = await publishedApplication(mock, first.options, firstVersion);
  const two = await publishedApplication(mock, second.options, secondVersion);
  try {
    expect(one.expected.commitSha).toBe(two.expected.commitSha);
    expect(one.expected.deploymentId).not.toBe(two.expected.deploymentId);
    expect(firstVersion.bytes).toEqual(one.frontend.binding);
    expect(secondVersion.bytes).toEqual(two.frontend.binding);
    const records = recordsFor(firstVersion.bytes, secondVersion.bytes);
    expect([...records.versions.keys()]).toEqual([
      firstVersion.name,
      secondVersion.name,
    ]);
    for (const [active, other] of [
      [one, two],
      [two, one],
    ]) {
      const world = bootWorld(
        active.expected,
        records,
        active.expected.deploymentId,
        active.frontend
      );
      try {
        const send = (request: Request) => active.handler(request);
        world.provider.answer = send;
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const session = yield* previewFrontendBootstrap(
                world.input,
                world.dependencies
              );
              const result = session
                .withClient(previewCaller, (client) =>
                  client.unsubscribeOneClick({
                    token: CampaignUnsubscribeToken.make(
                      "unsigned-local-preview"
                    ),
                  })
                )
                .pipe(Effect.flip);
              expect(yield* result).toEqual(new CampaignUnsubscribeRejected());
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
              world.provider.answer = async (request) => other.handler(request);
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
            })
          )
        );
      } finally {
        await world.dispose();
      }
    }
    expect(records.reads).toEqual([...records.versions.keys()]);
    expect(mock.writes).toHaveLength(before);
  } finally {
    await Promise.all([one.dispose(), two.dispose()]);
  }
}, 120000);
