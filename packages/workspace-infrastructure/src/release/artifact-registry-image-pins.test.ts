import { describe, expect, test } from "bun:test";
import { Credentials } from "@alchemy.run/gcp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { ImageDigest } from "../config/stack-config";
import { sandboxConfig } from "../config/stack-config.test-utils";
import { artifactRegistryImagePinsLayer } from "./artifact-registry-image-pins";
import { ReleaseImagePins } from "./release-platform";

const accessToken = "fake-artifact-registry-token";
const hexA = "1".repeat(64);
const hexB = "2".repeat(64);
const hexC = "3".repeat(64);
const digestA = ImageDigest.make(`sha256:${hexA}`);
const digestB = ImageDigest.make(`sha256:${hexB}`);
const digestC = ImageDigest.make(`sha256:${hexC}`);

const imagePackage = `projects/${sandboxConfig.projectId}/locations/${sandboxConfig.region}/repositories/workspace/packages/workspace`;
const tagsPath = `/v1/${imagePackage}/tags`;
const versionPath = (hex: string) =>
  `/v1/${imagePackage}/versions/sha256:${hex}`;
const tag = (tagId: string, versionHex: string) => ({
  name: `${imagePackage}/tags/${tagId}`,
  version: `${imagePackage}/versions/sha256:${versionHex}`,
});

interface Answer {
  readonly status: number;
  readonly body?: unknown;
  readonly text?: string;
}

/**
 * An in-memory Artifact Registry API. Each `METHOD path` answers its listed
 * responses in order and repeats the last; anything else answers 404.
 */
const fakeArtifactRegistry = (
  routes: Record<string, Answer | ReadonlyArray<Answer>>
) => {
  const queues = new Map(
    Object.entries(routes).map(([route, answers]) => [
      route,
      Array.isArray(answers) ? [...answers] : [answers],
    ])
  );
  const requests: Array<{
    readonly route: string;
    readonly params: Record<string, string>;
    readonly authorization: string | undefined;
    readonly body: string;
  }> = [];
  const client = HttpClient.make((request, url) => {
    const route = `${request.method} ${decodeURIComponent(url.pathname)}`;
    requests.push({
      route,
      params: Object.fromEntries(url.searchParams),
      authorization: request.headers.authorization,
      body:
        request.body._tag === "Uint8Array"
          ? new TextDecoder().decode(request.body.body)
          : "",
    });
    const queue = queues.get(route);
    const answer: Answer = (queue && queue.length > 1
      ? queue.shift()
      : queue?.[0]) ?? { status: 404, body: { error: { code: 404 } } };
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(answer.text ?? JSON.stringify(answer.body ?? {}), {
          status: answer.status,
          headers: { "content-type": "application/json" },
        })
      )
    );
  });
  return { client, requests };
};

/** Run one pin operation against the fake, skipping every backoff. */
const againstRegistry = <A, E>(
  fake: ReturnType<typeof fakeArtifactRegistry>,
  use: (pins: typeof ReleaseImagePins.Service) => Effect.Effect<A, E>
) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.gen(function* () {
          return yield* use(yield* ReleaseImagePins);
        })
      );
      yield* TestClock.adjust("10 minutes");
      return yield* Fiber.join(fiber);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          artifactRegistryImagePinsLayer(sandboxConfig).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(HttpClient.HttpClient, fake.client),
                Layer.succeed(
                  Credentials,
                  Effect.succeed({ accessToken: Redacted.make(accessToken) })
                )
              )
            )
          ),
          TestClock.layer()
        )
      )
    )
  );

const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) {
    throw new Error("expected a failure");
  }
  const reason = exit.cause.reasons[0];
  return reason?._tag === "Fail" ? reason.error : reason;
};

describe("Artifact Registry rollback pins", () => {
  test("lists the package's pins across pages and tells which still hold", async () => {
    const fake = fakeArtifactRegistry({
      [`GET ${tagsPath}`]: [
        {
          status: 200,
          body: {
            tags: [
              tag(`pinned-${hexA}`, hexA),
              tag(`pinned-${hexB}`, hexC),
              tag("pinned-by-hand", hexA),
            ],
            nextPageToken: "page-2",
          },
        },
        { status: 200, body: { tags: [tag(`pinned-${hexC}`, hexC)] } },
      ],
    });
    const exit = await againstRegistry(fake, (pins) => pins.list);
    expect(exit).toEqual(
      Exit.succeed([
        { imageDigest: digestA, holds: true },
        { imageDigest: digestB, holds: false },
        { imageDigest: digestC, holds: true },
      ])
    );
    const filter = `name="${imagePackage}/tags/pinned-*"`;
    expect(fake.requests).toEqual([
      {
        route: `GET ${tagsPath}`,
        params: { filter, pageSize: "1000" },
        authorization: `Bearer ${accessToken}`,
        body: "",
      },
      {
        route: `GET ${tagsPath}`,
        params: { filter, pageSize: "1000", pageToken: "page-2" },
        authorization: `Bearer ${accessToken}`,
        body: "",
      },
    ]);
  });

  test("reads a package that was never pushed as holding no pins", async () => {
    const exit = await againstRegistry(
      fakeArtifactRegistry({}),
      (pins) => pins.list
    );
    expect(exit).toEqual(Exit.succeed([]));
  });

  test("fails an unreadable tag list as unavailable", async () => {
    const fake = fakeArtifactRegistry({
      [`GET ${tagsPath}`]: { status: 200, text: "not json" },
    });
    const exit = await againstRegistry(fake, (pins) => pins.list);
    expect(failureOf(exit)).toMatchObject({
      _tag: "ReleaseImagePinsUnavailable",
      operation: "list",
      status: 200,
    });
  });

  test("pins an image with a tag named by its digest", async () => {
    const fake = fakeArtifactRegistry({
      [`GET ${versionPath(hexA)}`]: { status: 200 },
      [`POST ${tagsPath}`]: { status: 200 },
    });
    const exit = await againstRegistry(fake, (pins) => pins.pin(digestA));
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(fake.requests.map(({ route }) => route)).toEqual([
      `GET ${versionPath(hexA)}`,
      `POST ${tagsPath}`,
    ]);
    expect(fake.requests[1]?.params).toEqual({ tagId: `pinned-${hexA}` });
    expect(JSON.parse(fake.requests[1]?.body ?? "")).toEqual({
      version: `${imagePackage}/versions/${digestA}`,
    });
  });

  test("counts an existing pin as made", async () => {
    const fake = fakeArtifactRegistry({
      [`GET ${versionPath(hexA)}`]: { status: 200 },
      [`POST ${tagsPath}`]: { status: 409 },
    });
    const exit = await againstRegistry(fake, (pins) => pins.pin(digestA));
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  test("reports a missing image without creating a tag", async () => {
    const fake = fakeArtifactRegistry({
      [`POST ${tagsPath}`]: { status: 200 },
    });
    const exit = await againstRegistry(fake, (pins) => pins.pin(digestA));
    expect(failureOf(exit)).toMatchObject({
      _tag: "ReleaseImageMissing",
      imageDigest: digestA,
    });
    expect(fake.requests.map(({ route }) => route)).toEqual([
      `GET ${versionPath(hexA)}`,
    ]);
  });

  test("reports an image deleted between its read and the pin as missing", async () => {
    const fake = fakeArtifactRegistry({
      [`GET ${versionPath(hexA)}`]: { status: 200 },
      [`POST ${tagsPath}`]: { status: 404 },
    });
    const exit = await againstRegistry(fake, (pins) => pins.pin(digestA));
    expect(failureOf(exit)).toMatchObject({ _tag: "ReleaseImageMissing" });
  });

  test("retries a transient answer, then fails as unavailable", async () => {
    const fake = fakeArtifactRegistry({
      [`GET ${versionPath(hexA)}`]: { status: 200 },
      [`POST ${tagsPath}`]: { status: 503 },
    });
    const exit = await againstRegistry(fake, (pins) => pins.pin(digestA));
    const failure = failureOf(exit);
    expect(failure).toMatchObject({
      _tag: "ReleaseImagePinsUnavailable",
      operation: "pin",
      status: 503,
    });
    expect(JSON.stringify(failure)).not.toContain(accessToken);
    // The first attempt and four retries.
    expect(
      fake.requests.filter(({ route }) => route === `POST ${tagsPath}`)
    ).toHaveLength(5);
  });

  test("fails a refused pin at once", async () => {
    const fake = fakeArtifactRegistry({
      [`GET ${versionPath(hexA)}`]: { status: 403 },
    });
    const exit = await againstRegistry(fake, (pins) => pins.pin(digestA));
    expect(failureOf(exit)).toMatchObject({
      _tag: "ReleaseImagePinsUnavailable",
      operation: "pin",
      status: 403,
    });
    expect(fake.requests).toHaveLength(1);
  });

  test("unpins by deleting only the pin tag, and counts a missing pin as gone", async () => {
    const pinTagPath = `${tagsPath}/pinned-${hexA}`;
    const fake = fakeArtifactRegistry({
      [`DELETE ${pinTagPath}`]: [{ status: 200 }, { status: 404 }],
    });
    const exit = await againstRegistry(fake, (pins) =>
      pins.unpin(digestA).pipe(Effect.andThen(pins.unpin(digestA)))
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(fake.requests.map(({ route }) => route)).toEqual([
      `DELETE ${pinTagPath}`,
      `DELETE ${pinTagPath}`,
    ]);
  });

  test("fails an unpin the registry refuses", async () => {
    const fake = fakeArtifactRegistry({
      [`DELETE ${tagsPath}/pinned-${hexA}`]: { status: 403 },
    });
    const exit = await againstRegistry(fake, (pins) => pins.unpin(digestA));
    expect(failureOf(exit)).toMatchObject({
      _tag: "ReleaseImagePinsUnavailable",
      operation: "unpin",
      status: 403,
    });
  });
});
