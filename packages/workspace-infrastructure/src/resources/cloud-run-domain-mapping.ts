import type { Providers } from "@alchemy.run/gcp";
import { Unowned } from "alchemy/AdoptPolicy";
import type { Input } from "alchemy/Input";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClientRequest, type HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import {
  type GoogleApiNoAnswer,
  type GoogleApiRetryPolicy,
  makeGoogleApi,
} from "../google-api";

/**
 * A custom domain served by a Cloud Run service, through the Cloud Run Admin
 * API v1 `namespaces.domainmappings` collection, which `@alchemy.run/gcp`
 * does not model.
 *
 * Reference: https://cloud.google.com/run/docs/reference/rest/v1/namespaces.domainmappings
 * (methods create, get, delete and list; DomainMapping, DomainMappingSpec,
 * DomainMappingStatus and ResourceRecord types linked from it).
 *
 * - The mapping is named by its domain and lives in one region's collection
 *   (`https://<region>-run.googleapis.com/apis/domains.cloudrun.com/v1/namespaces/<project>/domainmappings`).
 *   The method pages show the global `run.googleapis.com` host, but the REST
 *   overview (https://cloud.google.com/run/docs/reference/rest) says "For v1,
 *   locational endpoints are required."
 * - The API has no update or replace method for domain mappings: a changed
 *   `routeName` deletes this stack's mapping and creates it again for the
 *   new route, and a changed domain, project or region replaces the
 *   resource. `spec.forceOverride` is never set.
 * - Cloud Run "deletes in the background" (delete method page), so a delete
 *   waits until reads stop finding the mapping before its domain is reused.
 * - A missing mapping answers 404 and an existing one answers a create with
 *   409, following https://google.aip.dev/193; the Cloud Run pages do not
 *   state either status.
 * - A mapping that already exists for the same route is adopted; one that
 *   maps another route is never overwritten. A mapping is deleted or moved
 *   only when its live route, recorded route and declared route agree, so
 *   an adopted or drifted record never removes someone else's mapping. A
 *   route move deletes the mapping whatever its removal policy says, and the
 *   domain is unavailable until Cloud Run serves the new mapping.
 * - A mapping with `metadata.deletionTimestamp` is being deleted: reads
 *   treat it as absent, and creates wait until it is gone.
 * - Certificate provisioning is not awaited. Each read and reconcile logs
 *   the DNS records the domain's owner must create once Cloud Run publishes
 *   them, and any readiness condition that is not yet true.
 */

export interface CloudRunDomainMappingProps {
  /** The Google Cloud project that owns the Cloud Run service. */
  readonly project: string;
  /** The Cloud Run region, such as `europe-west1`. */
  readonly region: string;
  /** The custom domain, such as `webhooks.example.com`. */
  readonly domain: string;
  /** The Cloud Run service the domain routes to. */
  readonly routeName: string;
}

/** A DNS record the domain's owner must create for the mapping. */
export interface DomainMappingDnsRecord {
  /** The record name relative to the verified domain; empty for its apex. */
  readonly name: string;
  /** The record type: `A`, `AAAA` or `CNAME`. */
  readonly type: string;
  readonly rrdata: string;
}

export interface CloudRunDomainMappingAttributes {
  readonly project: string;
  readonly region: string;
  readonly domain: string;
  readonly routeName: string;
  /** Empty until Cloud Run publishes the records, shortly after creation. */
  readonly resourceRecords: ReadonlyArray<DomainMappingDnsRecord>;
}

export type CloudRunDomainMapping = Resource<
  "DeskohubWorkspace.CloudRunDomainMapping",
  CloudRunDomainMappingProps,
  CloudRunDomainMappingAttributes,
  never,
  // Declarations need only what every GCP resource needs; the provider is
  // registered next to the GCP providers in alchemy.run.ts and found by type.
  Providers
>;

export const CloudRunDomainMapping = Resource<CloudRunDomainMapping>(
  "DeskohubWorkspace.CloudRunDomainMapping"
);

/** A Cloud Run domain mapping request failed or was refused. */
export class CloudRunDomainMappingRequestFailed extends Data.TaggedError(
  "CloudRunDomainMappingRequestFailed"
)<{
  readonly domain: string;
  readonly operation: string;
  readonly status: number | null;
  readonly reason: string;
}> {
  override get message() {
    return `Domain mapping ${this.domain}: ${this.operation} failed (${this.status ?? "no answer"}): ${this.reason}`;
  }
}

/** The domain is already mapped to another Cloud Run service. */
export class CloudRunDomainMappingConflict extends Data.TaggedError(
  "CloudRunDomainMappingConflict"
)<{
  readonly domain: string;
  readonly routeName: string;
  readonly mappedRouteName: string;
}> {
  override get message() {
    return `Domain mapping ${this.domain} routes to "${this.mappedRouteName}", not "${this.routeName}"; it is left untouched. Delete that mapping or choose another domain.`;
  }
}

/** A domain, project or region change reached reconcile instead of a replacement. */
export class CloudRunDomainMappingIdentityChanged extends Data.TaggedError(
  "CloudRunDomainMappingIdentityChanged"
)<{ readonly from: string; readonly to: string }> {
  override get message() {
    return `Domain mapping ${this.from} cannot become ${this.to} in place; deploy again once the route resolves so the change plans a replacement`;
  }
}

type CreateAnswer =
  | { readonly created: LiveDomainMapping }
  | { readonly exists: string };

type MappingLocation = Pick<
  CloudRunDomainMappingProps,
  "project" | "region" | "domain"
>;

const domainMappingRetry: GoogleApiRetryPolicy = {
  attemptTimeout: "30 seconds",
  backoff: "1 second",
  retries: 4,
};

/** How long a delete may take to disappear from reads. */
const deletionBudget = Duration.minutes(5);
const deletionInterval = Duration.seconds(2);

const noAnswerReasons = {
  unreachable: "Cloud Run API unreachable",
  "no-answer-in-time": "Cloud Run API did not answer in time",
  "credentials-stalled": "credentials lookup stalled",
} satisfies Record<GoogleApiNoAnswer, string>;

const LiveDomainMapping = Schema.Struct({
  metadata: Schema.optional(
    Schema.Struct({ deletionTimestamp: Schema.optional(Schema.String) })
  ),
  spec: Schema.optional(
    Schema.Struct({ routeName: Schema.optional(Schema.String) })
  ),
  status: Schema.optional(
    Schema.Struct({
      resourceRecords: Schema.optional(
        Schema.Array(
          Schema.Struct({
            name: Schema.optional(Schema.String),
            type: Schema.optional(Schema.String),
            rrdata: Schema.optional(Schema.String),
          })
        )
      ),
      conditions: Schema.optional(
        Schema.Array(
          Schema.Struct({
            type: Schema.optional(Schema.String),
            status: Schema.optional(Schema.String),
            reason: Schema.optional(Schema.String),
            message: Schema.optional(Schema.String),
          })
        )
      ),
    })
  ),
});
type LiveDomainMapping = typeof LiveDomainMapping.Type;

const decodeErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({ message: Schema.String }),
    })
  )
);

const errorReason = (body: string) =>
  decodeErrorBody(body).pipe(
    Option.match({
      onNone: () => "request refused",
      onSome: ({ error }) => error.message,
    })
  );

const collectionUrl = ({ project, region }: MappingLocation) =>
  `https://${region}-run.googleapis.com/apis/domains.cloudrun.com/v1/namespaces/${encodeURIComponent(project)}/domainmappings`;

const mappingUrl = (location: MappingLocation) =>
  `${collectionUrl(location)}/${encodeURIComponent(location.domain)}`;

const describeLocation = ({ project, region, domain }: MappingLocation) =>
  `${domain} (${project}/${region})`;

const sameLocation = (left: MappingLocation, right: MappingLocation) =>
  left.project === right.project &&
  left.region === right.region &&
  left.domain === right.domain;

const mappedRouteName = (live: LiveDomainMapping) => live.spec?.routeName ?? "";

/** Cloud Run deletes in the background; a terminating mapping is going away. */
const isTerminating = (live: LiveDomainMapping) =>
  live.metadata?.deletionTimestamp !== undefined;

const identityKeys = ["project", "region", "domain"] as const;

/** A planned identity prop, or undefined while it is still an unresolved input. */
const resolvedIdentity = (
  news: Input<CloudRunDomainMappingProps>,
  key: (typeof identityKeys)[number]
) => {
  if (!Predicate.hasProperty(news, key)) {
    return undefined;
  }
  const value = news[key];
  return Predicate.isString(value) ? value : undefined;
};

const attributesOf = (
  location: MappingLocation,
  live: LiveDomainMapping
): CloudRunDomainMappingAttributes => ({
  project: location.project,
  region: location.region,
  domain: location.domain,
  routeName: mappedRouteName(live),
  resourceRecords: (live.status?.resourceRecords ?? []).map((record) => ({
    name: record.name ?? "",
    type: record.type ?? "",
    rrdata: record.rrdata ?? "",
  })),
});

/** Logs the DNS records to create and the readiness Cloud Run reports. */
const reportMapping = Effect.fnUntraced(function* (
  attributes: CloudRunDomainMappingAttributes,
  live: LiveDomainMapping
) {
  const records = attributes.resourceRecords;
  yield* Effect.log(
    records.length === 0
      ? `Domain mapping ${attributes.domain}: Cloud Run has not published its DNS records yet; a later deploy reports them`
      : `Domain mapping ${attributes.domain}: create these DNS records at the domain's DNS host: ${records
          .map(
            (record) =>
              `${record.name === "" ? "@" : record.name} ${record.type} ${record.rrdata}`
          )
          .join("; ")}`
  );
  const pending = (live.status?.conditions ?? []).filter(
    (condition) => condition.status !== "True"
  );
  for (const condition of pending) {
    yield* Effect.log(
      `Domain mapping ${attributes.domain}: ${condition.type ?? "condition"} is ${condition.status ?? "Unknown"}${
        condition.reason ? ` (${condition.reason})` : ""
      }${condition.message ? `: ${condition.message}` : ""}`
    );
  }
});

const makeDomainMappingApi = Effect.fnUntraced(function* () {
  const googleApi = yield* makeGoogleApi();

  const send = <A>(
    location: MappingLocation,
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
    handle: (
      response: HttpClientResponse.HttpClientResponse
    ) => Effect.Effect<A, CloudRunDomainMappingRequestFailed> | undefined
  ) => {
    const failed = (status: number | null, reason: string) =>
      new CloudRunDomainMappingRequestFailed({
        domain: location.domain,
        operation,
        status,
        reason,
      });
    return googleApi.call({
      request: request.pipe(HttpClientRequest.acceptJson),
      policy: domainMappingRetry,
      handle: (response) =>
        handle(response) ??
        response.text.pipe(
          Effect.orElseSucceed(() => ""),
          Effect.flatMap((body) =>
            Effect.fail(
              failed(
                response.status,
                response.status === 403
                  ? `${errorReason(body)}; the deployer must be a verified owner of the domain and may map domains in the project`
                  : errorReason(body)
              )
            )
          )
        ),
      transientStatus: (status) =>
        failed(status, `Cloud Run answered HTTP ${status}`),
      noAnswer: (cause) => failed(null, noAnswerReasons[cause]),
      credentialsUnavailable: () => failed(null, "credentials unavailable"),
    });
  };

  const decodeMapping =
    (location: MappingLocation, operation: string) =>
    (response: HttpClientResponse.HttpClientResponse) =>
      response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(LiveDomainMapping)),
        Effect.mapError(
          () =>
            new CloudRunDomainMappingRequestFailed({
              domain: location.domain,
              operation,
              status: response.status,
              reason: "unreadable Cloud Run answer",
            })
        )
      );

  const get = (location: MappingLocation) =>
    send<LiveDomainMapping | undefined>(
      location,
      "get",
      HttpClientRequest.get(mappingUrl(location)),
      (response) => {
        if (response.status === 404) {
          return Effect.undefined;
        }
        return response.status === 200
          ? decodeMapping(location, "get")(response)
          : undefined;
      }
    );

  // A retried create whose first attempt landed answers 409, which the
  // caller settles by reading the mapping back.
  const create = (location: MappingLocation, routeName: string) =>
    send<CreateAnswer>(
      location,
      "create",
      HttpClientRequest.post(collectionUrl(location)).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          apiVersion: "domains.cloudrun.com/v1",
          kind: "DomainMapping",
          metadata: { name: location.domain, namespace: location.project },
          spec: { routeName, certificateMode: "AUTOMATIC" },
        })
      ),
      (response) => {
        if (response.status === 409) {
          return response.text.pipe(
            Effect.orElseSucceed(() => ""),
            Effect.map((body) => ({ exists: errorReason(body) }))
          );
        }
        return response.status === 200 || response.status === 201
          ? decodeMapping(
              location,
              "create"
            )(response).pipe(Effect.map((created) => ({ created })))
          : undefined;
      }
    );

  /** Starts a background delete; `gone` when the mapping was already absent. */
  const remove = (location: MappingLocation) =>
    send<"deleting" | "gone">(
      location,
      "delete",
      HttpClientRequest.delete(mappingUrl(location)),
      (response) => {
        if (response.status === 404) {
          return Effect.succeed("gone" as const);
        }
        return response.status >= 200 && response.status < 300
          ? Effect.succeed("deleting" as const)
          : undefined;
      }
    );

  /**
   * Waits until the mapping that routes to `routeName` stops answering
   * reads. It also stops when a live mapping for another route holds the
   * domain, which the caller then judges; it never waits on someone else's
   * mapping.
   */
  const awaitGone = <E>(
    location: MappingLocation,
    routeName: string,
    onTimeout: (message: string) => E
  ) =>
    get(location).pipe(
      Effect.repeat({
        until: (live) =>
          live === undefined ||
          (!isTerminating(live) && mappedRouteName(live) !== routeName),
        schedule: Schedule.spaced(deletionInterval),
      }),
      Effect.asVoid,
      Effect.timeoutOrElse({
        duration: deletionBudget,
        orElse: () =>
          Effect.fail(
            onTimeout(
              `Domain mapping ${describeLocation(location)} was still present ${Duration.format(deletionBudget)} after its delete`
            )
          ),
      })
    );

  return { get, create, remove, awaitGone } as const;
});

/** Registers the domain mapping provider; merge it next to the GCP providers. */
export const cloudRunDomainMappingProviders = Provider.effect(
  CloudRunDomainMapping,
  Effect.gen(function* () {
    const api = yield* makeDomainMappingApi();

    const refuse = (
      news: CloudRunDomainMappingProps,
      live: LiveDomainMapping
    ) =>
      new CloudRunDomainMappingConflict({
        domain: news.domain,
        routeName: news.routeName,
        mappedRouteName: mappedRouteName(live),
      });

    const stillDeleting = (domain: string) => (message: string) =>
      new CloudRunDomainMappingRequestFailed({
        domain,
        operation: "delete",
        status: null,
        reason: message,
      });

    /** Creates the mapping, adopting one that already routes to our service. */
    const claim = Effect.fnUntraced(function* (
      news: CloudRunDomainMappingProps
    ) {
      const answer = yield* api.create(news, news.routeName);
      if ("created" in answer) {
        return answer.created;
      }
      const existing = yield* api.get(news);
      if (existing === undefined || isTerminating(existing)) {
        return yield* new CloudRunDomainMappingRequestFailed({
          domain: news.domain,
          operation: "create",
          status: 409,
          reason: `${answer.exists}; the existing mapping is ${existing === undefined ? "not found by reads" : "being deleted"}, so deploy again`,
        });
      }
      if (mappedRouteName(existing) !== news.routeName) {
        return yield* refuse(news, existing);
      }
      return existing;
    });

    /**
     * Brings the live mapping to the desired route: create it when absent,
     * keep it when it already routes there, recreate this stack's own
     * mapping for its previous route, and refuse any other route.
     */
    const settle = Effect.fnUntraced(function* (
      news: CloudRunDomainMappingProps,
      olds: CloudRunDomainMappingProps | undefined,
      output: CloudRunDomainMappingAttributes | undefined,
      live: LiveDomainMapping | undefined
    ) {
      if (live === undefined) {
        return yield* claim(news);
      }
      const liveRoute = mappedRouteName(live);
      if (isTerminating(live)) {
        // A mapping on its way out frees the domain once it is gone.
        yield* api.awaitGone(news, liveRoute, stillDeleting(news.domain));
        return yield* claim(news);
      }
      if (liveRoute === news.routeName) {
        return live;
      }
      // Only a mapping this stack declared and recorded for the live route
      // is ours to move; an adopted or drifted record never is.
      if (
        olds !== undefined &&
        output !== undefined &&
        olds.routeName === liveRoute &&
        output.routeName === liveRoute
      ) {
        // The API cannot move a mapping: free the domain and map it again.
        // This deletes the mapping whatever its removal policy says.
        yield* Effect.logWarning(
          `Domain mapping ${news.domain}: moving from "${liveRoute}" to "${news.routeName}" deletes and recreates it; the domain is unavailable until Cloud Run serves the new mapping and certificate`
        );
        if ((yield* api.remove(news)) === "deleting") {
          yield* api.awaitGone(news, liveRoute, stillDeleting(news.domain));
        }
        return yield* claim(news);
      }
      return yield* refuse(news, live);
    });

    return {
      stables: ["project", "region", "domain"],

      diff: ({ news, olds, output }) =>
        Effect.sync(() => {
          const previous = output ?? olds;
          if (previous === undefined) {
            return undefined;
          }
          // Identity props are compared one by one, so a route still
          // unresolved (a replaced service) does not hide a moved domain.
          // A route change alone is an update that reconcile carries out.
          const moved = identityKeys.some((key) => {
            const next = resolvedIdentity(news, key);
            return next !== undefined && next !== previous[key];
          });
          if (!moved) {
            return undefined;
          }
          // Cloud Run allows one mapping per domain, so a replacement that
          // keeps its domain (or may keep it) must free it first.
          const nextDomain = resolvedIdentity(news, "domain");
          return {
            action: "replace" as const,
            deleteFirst:
              nextDomain === undefined || nextDomain === previous.domain,
          };
        }),

      read: Effect.fn(function* ({ olds, output }) {
        const expected = output ?? olds;
        if (expected === undefined) {
          return undefined;
        }
        const live = yield* api.get(expected);
        if (live === undefined || isTerminating(live)) {
          return undefined;
        }
        const attributes = attributesOf(expected, live);
        if (attributes.routeName !== expected.routeName) {
          return Unowned(attributes);
        }
        yield* reportMapping(attributes, live);
        return attributes;
      }),

      reconcile: Effect.fn(function* ({ news, olds, output }) {
        if (output !== undefined && !sameLocation(output, news)) {
          return yield* new CloudRunDomainMappingIdentityChanged({
            from: describeLocation(output),
            to: describeLocation(news),
          });
        }
        const mapping = yield* settle(news, olds, output, yield* api.get(news));
        const attributes = attributesOf(news, mapping);
        yield* reportMapping(attributes, mapping);
        return attributes;
      }),

      delete: Effect.fn(function* ({ olds, output }) {
        const live = yield* api.get(output);
        if (live === undefined) {
          return;
        }
        const liveRoute = mappedRouteName(live);
        // Delete only the mapping this stack declared and recorded, never
        // one adopted, drifted or recreated for another route.
        if (
          olds.routeName !== output.routeName ||
          liveRoute !== output.routeName
        ) {
          yield* Effect.logWarning(
            `Domain mapping ${output.domain} routes to "${liveRoute}" but this stack declared "${olds.routeName}" and recorded "${output.routeName}"; left in place`
          );
          return;
        }
        const deleted = isTerminating(live)
          ? "deleting"
          : yield* api.remove(output);
        if (deleted === "deleting") {
          yield* api.awaitGone(
            output,
            liveRoute,
            (message) => new Provider.DeleteInProgress({ message })
          );
        }
      }),
    };
  })
);
