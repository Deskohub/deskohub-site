// The Cloud Run update contract of one service of one PR's environment,
// from the head it serves to the PR's next approved head: one PATCH of
// exactly its labels, traffic and template, guarded by the etag of the
// live service the caller pinned, and checks of Google's answers before
// and after. Pure and offline: nothing here sends a request or grants
// authority; a protected transport decides whether a request may go out.
//
// Both heads are described by the same draining declaration as a first
// rollout, in a fresh in-memory copy of the PR's own stack, so the update
// writes the canonical props and Alchemy's ownership labels a create of
// the next head would. The update only moves the head: the PR, branch,
// database pin, service and runtime account stay; the head, revision tag
// and approved deployment change.

import { isDeepStrictEqual } from "node:util";
import type { PreviewRole } from "@deskohub/workspace-cloud-run/preview-generation";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  initialDatabaseVersion,
  type PreviewServiceBindings,
} from "./preview-environment-target";
import {
  etag,
  exactly,
  type PreviewServiceDeclaration,
  type PreviewServiceOperation,
  previewServiceDeclarations,
  readyServiceSchema,
  serviceOperation,
  serviceReadUrl,
  serviceTemplate,
  timestamp,
  uuid,
} from "./preview-initial-services";
import { changesOnlyItsHead } from "./preview-service-change";

/** The fields the update replaces, as Cloud Run's comma-separated mask. */
const updateMask = "labels,traffic,template";

const generation = Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,17}$/));

const ServicePin = Schema.Struct({
  uid: Schema.String.check(Schema.isPattern(uuid)),
  createTime: timestamp,
  generation,
  etag: Schema.String.check(Schema.isPattern(etag)),
});

/** One stored state of a live Cloud Run service, as Cloud Run reported it. */
export type PreviewServicePin = typeof ServicePin.Type;

/** The service the update PATCHes, in Cloud Run's field order. */
export interface PreviewServiceUpdateBody {
  /** The service's full resource name. */
  readonly name: string;
  /** The pinned etag: Cloud Run refuses the update if the service moved. */
  readonly etag: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly traffic: PreviewServiceDeclaration["props"]["traffic"];
  readonly template: PreviewServiceDeclaration["props"]["template"];
}

/** The update contract of one of the PR's Cloud Run services. */
export interface PreviewServiceChangePolicy {
  /** The service's top-level logical ID in the PR's environment stack. */
  readonly logicalId: string;
  readonly role: PreviewRole;
  /** The GET that reads the service, before and after. */
  readonly readUrl: string;
  /** The PATCH that updates the service. */
  readonly updateUrl: string;
  /** The exact JSON body of that PATCH. */
  readonly body: PreviewServiceUpdateBody;
  /**
   * Whether `text` is a 200 GET answer for exactly the pinned service,
   * ready on the previous head with all traffic and nothing else changed.
   */
  readonly original: (text: string) => boolean;
  /**
   * The pin of the updated service when `text` is a 200 GET answer for the
   * same service at the next generation, ready on the next head with all
   * traffic, under a new etag; otherwise `undefined`.
   */
  readonly updated: (text: string) => PreviewServicePin | undefined;
  /**
   * The operation in a 200 PATCH answer or operation poll: Cloud Run's
   * operation on exactly this service, not failed, and only the `pinned`
   * one when given. `undefined` otherwise.
   */
  readonly operation: (
    text: string,
    pinned?: string
  ) => PreviewServiceOperation | undefined;
}

/** The two heads, the role and the live service pin of one update. */
export interface PreviewServiceChangeInput {
  readonly previous: PreviewServiceBindings;
  readonly next: PreviewServiceBindings;
  readonly role: PreviewRole;
  readonly service: PreviewServicePin;
}

class ServiceChangeRefused extends Data.TaggedError(
  "PreviewServiceChangeRefused"
) {
  override readonly message = "Invalid preview service change";
}

const refuse = () => {
  throw new Error("The preview service change is unexpected");
};

/** The same PR, branch and database pin, at a different approved head. */
const movesOnlyTheHead = (
  previous: PreviewServiceBindings,
  next: PreviewServiceBindings
) => {
  const before = previous.approval;
  const after = next.approval;
  return (
    changesOnlyItsHead(previous, next) &&
    previous.database.version === initialDatabaseVersion &&
    isDeepStrictEqual(previous.database, next.database) &&
    before.head_sha !== after.head_sha &&
    before.vercel_deployment_id !== after.vercel_deployment_id
  );
};

/** The same service and runtime account under a different revision tag. */
const sameService = (
  before: PreviewServiceDeclaration,
  after: PreviewServiceDeclaration
) => {
  const [route] = before.props.traffic;
  const [nextRoute] = after.props.traffic;
  return (
    before.logicalId === after.logicalId &&
    before.name === after.name &&
    before.origin === after.origin &&
    before.props.template.serviceAccount ===
      after.props.template.serviceAccount &&
    route !== undefined &&
    nextRoute !== undefined &&
    route.tag !== nextRoute.tag
  );
};

const declarationOf = (
  declarations: ReadonlyArray<PreviewServiceDeclaration>,
  role: PreviewRole
) => declarations.find((declaration) => declaration.role === role) ?? refuse();

/** The readback of one declared service at exactly one stored state. */
const pinnedService = (
  declaration: PreviewServiceDeclaration,
  pin: Omit<PreviewServicePin, "etag">,
  etagSchema: Schema.Codec<string>
) =>
  Schema.decodeUnknownOption(
    Schema.fromJsonString(
      readyServiceSchema(declaration, {
        uid: Schema.Literal(pin.uid),
        createTime: Schema.Literal(pin.createTime),
        generation: Schema.Literal(pin.generation),
        observedGeneration: Schema.Literal(pin.generation),
        etag: etagSchema,
      })
    )
  );

const serviceChange = (
  before: PreviewServiceDeclaration,
  after: PreviewServiceDeclaration,
  service: PreviewServicePin
): PreviewServiceChangePolicy => {
  const next = {
    uid: service.uid,
    createTime: service.createTime,
    generation: String(BigInt(service.generation) + 1n),
  };
  const readOriginal = pinnedService(
    before,
    service,
    Schema.Literal(service.etag)
  );
  const readUpdated = pinnedService(
    after,
    next,
    Schema.String.check(Schema.isPattern(etag))
  );
  const body: PreviewServiceUpdateBody = {
    name: after.name,
    etag: service.etag,
    labels: after.labels,
    traffic: after.props.traffic,
    template: serviceTemplate(after),
  };
  const readUrl = serviceReadUrl(after);
  return Object.freeze({
    logicalId: after.logicalId,
    role: after.role,
    readUrl,
    updateUrl: `${readUrl}?updateMask=${updateMask}`,
    body: Object.freeze(body),
    original: (text: string) => Option.isSome(readOriginal(text, exactly)),
    updated: (text: string) =>
      readUpdated(text, exactly).pipe(
        Option.filter((updated) => updated.etag !== service.etag),
        Option.map((updated) => Object.freeze({ ...next, etag: updated.etag })),
        Option.getOrUndefined
      ),
    operation: serviceOperation(after, next),
  });
};

/**
 * The update contract of the `role` service of one PR from the `previous`
 * head it serves, pinned as `service`, to the PR's `next` approved head, or
 * a failure unless both bindings are valid targets of the same PR, branch,
 * Neon project and database secret version 1 at two different heads and
 * approved deployments, and the pin is a well-formed live service state.
 * Structural agreement only; it grants no authority.
 */
export const previewServiceChangePolicy = Effect.fn(
  "PreviewServiceChangePolicy"
)(
  function* ({ previous, next, role, service }: PreviewServiceChangeInput) {
    const pin = yield* Schema.decodeEffect(ServicePin)(service, exactly);
    if (!movesOnlyTheHead(previous, next)) return refuse();
    const before = declarationOf(
      yield* previewServiceDeclarations(previous),
      role
    );
    const after = declarationOf(yield* previewServiceDeclarations(next), role);
    if (!sameService(before, after)) return refuse();
    return serviceChange(before, after, pin);
  },
  Effect.catchCause(() => Effect.fail(new ServiceChangeRefused()))
);
