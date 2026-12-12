import * as Effect from "effect/Effect";
import { HttpClientRequest, type HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { ImageDigest, WorkspaceStackConfig } from "../config/stack-config";
import {
  type GoogleApiNoAnswer,
  type GoogleApiRetryPolicy,
  makeGoogleApi,
} from "../google-api";
import {
  imageDigestOfPinTag,
  workspaceArtifactRepositoryId,
  workspaceImageName,
  workspaceImagePinTag,
  workspaceImagePinTagPrefix,
} from "../resources/workload-names";
import {
  ReleaseImageMissing,
  type ReleaseImagePin,
  ReleaseImagePins,
  ReleaseImagePinsUnavailable,
} from "./release-platform";

const artifactRegistryApiRoot = "https://artifactregistry.googleapis.com/v1";

/**
 * Retry ceiling for every pin request. Each is safe to replay: a pin's tag
 * id is its digest, so a replayed create meets its own tag (409) and a
 * replayed delete finds it gone (404), and both count as done.
 */
const artifactRegistryRetry = {
  attemptTimeout: "10 seconds",
  backoff: "250 millis",
  retries: 4,
} as const satisfies GoogleApiRetryPolicy;

/** The most tags one list page may return. */
const tagPageSize = 1000;

const ArtifactRegistryTag = Schema.Struct({
  name: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
});

const ArtifactRegistryTagPage = Schema.Struct({
  tags: Schema.optional(Schema.Array(ArtifactRegistryTag)),
  nextPageToken: Schema.optional(Schema.String),
});

const decodeTagPage = Schema.decodeEffect(
  Schema.fromJsonString(ArtifactRegistryTagPage)
);

const noAnswerReasons = {
  unreachable: "no response from Artifact Registry",
  "no-answer-in-time": "Artifact Registry timed out",
  "credentials-stalled": "credentials unavailable",
} satisfies Record<GoogleApiNoAnswer, string>;

type Unavailable = (
  status: number | null,
  reason: string
) => ReleaseImagePinsUnavailable;

/**
 * The live `ReleaseImagePins` over the Artifact Registry API v1 tags of
 * the Workspace image package. Only tags named `pinned-<digest hex>` are
 * pins; no other tag is read as one or deleted.
 */
const makeArtifactRegistryImagePins = Effect.fnUntraced(function* (
  config: WorkspaceStackConfig
) {
  const googleApi = yield* makeGoogleApi();
  const imagePackage = `projects/${config.projectId}/locations/${config.region}/repositories/${workspaceArtifactRepositoryId}/packages/${workspaceImageName}`;
  const tagsUrl = `${artifactRegistryApiRoot}/${imagePackage}/tags`;

  const call = <A, E>(
    operation: ReleaseImagePinsUnavailable["operation"],
    request: HttpClientRequest.HttpClientRequest,
    handle: (
      response: HttpClientResponse.HttpClientResponse,
      unavailable: Unavailable
    ) => Effect.Effect<A, E | ReleaseImagePinsUnavailable>
  ) => {
    const unavailable: Unavailable = (status, reason) =>
      new ReleaseImagePinsUnavailable({ operation, status, reason });
    return googleApi.call({
      request: request.pipe(HttpClientRequest.acceptJson),
      policy: artifactRegistryRetry,
      // One lookup per request: a stalled one fails it at its own deadline
      // instead of spending the retries.
      tokenLookup: "once",
      handle: (response) => handle(response, unavailable),
      // A body cut off mid-read has no status; the request is safe to replay.
      retryHandledFailure: (error) =>
        error instanceof ReleaseImagePinsUnavailable && error.status === null,
      transientStatus: (status) =>
        unavailable(status, `Artifact Registry answered HTTP ${status}`),
      noAnswer: (cause) => unavailable(null, noAnswerReasons[cause]),
      credentialsUnavailable: () =>
        unavailable(null, "credentials unavailable"),
    });
  };

  const firstTagPage = HttpClientRequest.get(tagsUrl).pipe(
    HttpClientRequest.setUrlParams({
      filter: `name="${imagePackage}/tags/${workspaceImagePinTagPrefix}*"`,
      pageSize: String(tagPageSize),
    })
  );

  const listPage = (pageToken: string | undefined) =>
    call(
      "list",
      pageToken === undefined
        ? firstTagPage
        : firstTagPage.pipe(
            HttpClientRequest.setUrlParam("pageToken", pageToken)
          ),
      (response, unavailable) => {
        // No image was ever pushed: the package, and every pin, is absent.
        if (response.status === 404) {
          return Effect.succeed(ArtifactRegistryTagPage.make({}));
        }
        if (response.status !== 200) {
          return Effect.fail(
            unavailable(
              response.status,
              `Artifact Registry answered HTTP ${response.status}`
            )
          );
        }
        return response.text.pipe(
          Effect.mapError(() =>
            unavailable(null, "Artifact Registry body interrupted")
          ),
          Effect.flatMap((body) =>
            decodeTagPage(body).pipe(
              Effect.mapError(() =>
                unavailable(200, "unreadable Artifact Registry tag list")
              )
            )
          )
        );
      }
    );

  const listTags = (
    pageToken?: string
  ): Effect.Effect<
    ReadonlyArray<typeof ArtifactRegistryTag.Type>,
    ReleaseImagePinsUnavailable
  > =>
    listPage(pageToken).pipe(
      Effect.flatMap(({ tags = [], nextPageToken }) =>
        nextPageToken === undefined || nextPageToken === ""
          ? Effect.succeed(tags)
          : Effect.map(listTags(nextPageToken), (rest) => [...tags, ...rest])
      )
    );

  return ReleaseImagePins.of({
    list: listTags().pipe(
      Effect.map((tags) => tags.flatMap(pinOfTag)),
      Effect.withSpan("ArtifactRegistryImagePins.list")
    ),
    pin: Effect.fn("ArtifactRegistryImagePins.pin")(function* (
      imageDigest: ImageDigest
    ) {
      const version = `${imagePackage}/versions/${imageDigest}`;
      const missing = new ReleaseImageMissing({ imageDigest });
      // Absence is read from the version itself: the API does not document
      // how a tag create for a missing version answers.
      yield* call(
        "pin",
        HttpClientRequest.get(`${artifactRegistryApiRoot}/${version}`),
        ({ status }, unavailable) => {
          if (status === 200) {
            return Effect.void;
          }
          return Effect.fail(
            status === 404
              ? missing
              : unavailable(status, `Artifact Registry answered HTTP ${status}`)
          );
        }
      );
      yield* call(
        "pin",
        HttpClientRequest.post(tagsUrl).pipe(
          HttpClientRequest.setUrlParam(
            "tagId",
            workspaceImagePinTag(imageDigest)
          ),
          HttpClientRequest.bodyText(
            JSON.stringify({ version }),
            "application/json"
          )
        ),
        ({ status }, unavailable) => {
          // 409: the pin exists, from an earlier run or a replayed create.
          if (status === 200 || status === 409) {
            return Effect.void;
          }
          // Cleanup deleted the image since it was read.
          return Effect.fail(
            status === 404
              ? missing
              : unavailable(status, `Artifact Registry answered HTTP ${status}`)
          );
        }
      );
    }),
    unpin: Effect.fn("ArtifactRegistryImagePins.unpin")(function* (
      imageDigest: ImageDigest
    ) {
      yield* call(
        "unpin",
        HttpClientRequest.delete(
          `${tagsUrl}/${workspaceImagePinTag(imageDigest)}`
        ),
        ({ status }, unavailable) =>
          status === 200 || status === 404
            ? Effect.void
            : Effect.fail(
                unavailable(status, `Artifact Registry answered HTTP ${status}`)
              )
      );
    }),
  });
});

/**
 * The pin a listed tag is, if any. It holds while the tag still tags the
 * image its name pins.
 */
const pinOfTag = ({
  name,
  version,
}: typeof ArtifactRegistryTag.Type): ReadonlyArray<ReleaseImagePin> => {
  const imageDigest = imageDigestOfPinTag(name?.split("/").at(-1) ?? "");
  if (imageDigest === null) {
    return [];
  }
  return [
    {
      imageDigest,
      holds: version?.endsWith(`/versions/${imageDigest}`) === true,
    },
  ];
};

/** The live rollback pins for one stack, on its project and region. */
export const artifactRegistryImagePinsLayer = (config: WorkspaceStackConfig) =>
  Layer.effect(ReleaseImagePins, makeArtifactRegistryImagePins(config));
