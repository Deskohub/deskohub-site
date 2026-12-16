// A first deploy can create the PR's accounts, its sole empty regional
// secret and its queues. Only two newly created parents can receive the
// specific grants in previewFoundationPolicy. There is no update or repair.
import { previewFoundationLogicalIds } from "@deskohub/workspace-cloud-run/preview-environment";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  type PreviewFoundationIdentity,
  previewFoundationIdentities,
} from "./preview-foundation-identities";
import { previewFoundationPolicy } from "./preview-foundation-policy";
import { previewFoundationQueues } from "./preview-foundation-queues";
import {
  decodeNotFound,
  jsonResponse,
  notFoundResponse,
  type PreviewProviderInput,
  previewProviderHttp,
} from "./preview-provider-http";

export interface FoundationRequest extends PreviewProviderInput {
  readonly authorize: (logicalId: string) => Promise<boolean>;
}

class FoundationRefused extends Data.TaggedError("FoundationRefused") {
  override readonly message = "Preview foundation request refused";
}
const refused = () => new FoundationRefused();
const refuse = Effect.fail(refused());

// Only identical resource reads may follow a create. A result cannot
// stand in for its readback when the installed provider makes one.
interface Resource {
  readonly descriptor: PreviewFoundationIdentity;
  readonly body: string;
  missing: number;
  identity?: string;
  verified: boolean;
}

const providerFor = (input: FoundationRequest) => {
  const { prNumber, authorize } = input;
  const http = previewProviderHttp(input, refused);
  if (
    !http ||
    !(authorize instanceof Function) ||
    !Number.isSafeInteger(prNumber) ||
    prNumber <= 0
  )
    return undefined;
  const { incoming, permission, exchange } = http;
  const policy = previewFoundationPolicy(prNumber);
  const resources: Resource[] = [
    ...previewFoundationIdentities(prNumber),
    ...previewFoundationQueues(prNumber),
  ].map((descriptor) => ({
    descriptor,
    body: JSON.stringify(descriptor.body),
    missing: 0,
    verified: false,
  }));
  const reads = new Map(resources.map((row) => [row.descriptor.readUrl, row]));
  const writes = new Set<string>();
  const pending = new Set<string>();
  let closed = false;
  const active = () => !closed;

  // Independent resources may be in flight together. An ambiguous outcome
  // closes the provider globally, including a sibling still in authorize.
  const exclusive = <A>(
    id: string,
    action: Effect.Effect<A, FoundationRefused>
  ) =>
    Effect.suspend(() => {
      if (closed || pending.has(id)) return refuse;
      pending.add(id);
      return action.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            pending.delete(id);
          })
        )
      );
    });
  const permit = Effect.fn("PreviewFoundation.authorize")(function* (
    id: string
  ) {
    if (closed || writes.has(id)) return yield* refuse;
    writes.add(id);
    yield* permission(() => authorize(id));
    if (!active()) return yield* refuse;
  });

  const resourceExchange = Effect.fn("PreviewFoundation.resource")(function* (
    row: Resource,
    create: boolean
  ) {
    const { descriptor } = row;
    if (create) {
      // Both the plan and the provider's own pre-create read must see
      // genuine absence. Never expose a 409 to Alchemy's adoption logic.
      if (row.identity !== undefined || row.missing !== 2) return yield* refuse;
      yield* permit(descriptor.logicalId);
    } else if (row.verified || (row.identity === undefined && row.missing >= 2))
      return yield* refuse;
    const answer = create
      ? yield* exchange("POST", descriptor.createUrl, row.body)
      : yield* exchange("GET", descriptor.readUrl);
    if (!active()) return yield* refuse;
    if (!create && row.identity === undefined) {
      if (answer.status !== 404 || Option.isNone(decodeNotFound(answer.text)))
        return yield* refuse;
      row.missing++;
      return notFoundResponse();
    }
    const identity =
      answer.status === 200 ? descriptor.identity(answer.text) : undefined;
    if (!identity || (row.identity !== undefined && row.identity !== identity))
      return yield* refuse;
    row.identity = identity;
    row.verified = !create || !descriptor.readAfterCreate;
    return jsonResponse(200, answer.text);
  });

  const grantExchange = Effect.fn("PreviewFoundation.grant")(function* (
    url: string,
    method: string,
    body: string
  ) {
    const step = policy.prepare({ url, method, body });
    if (
      !step ||
      (method !== "GET" && method !== "POST") ||
      !resources.some(
        (row) => row.descriptor.logicalId === step.parentId && row.verified
      )
    )
      return yield* refuse;
    if (step.logicalId !== undefined) yield* permit(step.logicalId);
    const answer = yield* exchange(method, url, step.body);
    if (!active() || answer.status !== 200 || !step.accept(answer.text))
      return yield* refuse;
    return jsonResponse(200, answer.text);
  });

  const handle = Effect.fn("PreviewFoundation.request")(function* (
    input: RequestInfo | URL,
    init?: RequestInit
  ) {
    const { url, method, body } = yield* incoming(input, init);
    if (closed) return yield* refuse;
    if (
      url.pathname.endsWith(":getIamPolicy") ||
      url.pathname.endsWith(":setIamPolicy")
    ) {
      return yield* exclusive("policy", grantExchange(url.href, method, body));
    }
    const reading = method === "GET" && body === "";
    // A create URL can be shared by sibling queues or accounts. Select
    // the exact descriptor using the provider's canonical request bytes.
    if (!reading && method !== "POST") return yield* refuse;
    const row = reading
      ? reads.get(url.href)
      : resources.find(
          (candidate) =>
            candidate.descriptor.createUrl === url.href &&
            candidate.body === body
        );
    if (!row) return yield* refuse;
    return yield* exclusive(
      row.descriptor.logicalId,
      resourceExchange(row, !reading)
    );
  });

  const fetch = async (resource: RequestInfo | URL, init?: RequestInit) => {
    if (closed) throw refused();
    try {
      const answer = await Effect.runPromise(handle(resource, init), {
        signal:
          init?.signal ??
          (resource instanceof Request ? resource.signal : undefined),
      });
      if (!active()) throw refused();
      return answer;
    } catch {
      closed = true;
      throw refused();
    }
  };

  return {
    fetch: Object.assign(fetch, { preconnect: () => undefined }),
    confirmed: () => {
      if (
        closed ||
        pending.size !== 0 ||
        writes.size !== previewFoundationLogicalIds.length ||
        !previewFoundationLogicalIds.every((id) => writes.has(id))
      )
        return undefined;
      const grants = policy.confirmed();
      if (!grants) return undefined;
      const identities: Record<string, string> = {};
      for (const row of resources) {
        if (!row.verified || !row.identity) return undefined;
        identities[row.descriptor.logicalId] = row.identity;
      }
      return Object.freeze({
        ...grants,
        identities: Object.freeze(identities),
      });
    },
  };
};

export const previewFoundationProvider = (input: FoundationRequest) => {
  try {
    return providerFor(input);
  } catch {
    return undefined;
  }
};
