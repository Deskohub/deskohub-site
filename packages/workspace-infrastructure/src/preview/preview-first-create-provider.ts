// One transport for each first Alchemy apply. A permission belongs to
// exactly one logical ID. Never let a provider recover from a refusal by
// reading, retrying or adopting the resource.
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { PreviewDirectGrantPolicy } from "./preview-direct-grant-policy";
import {
  jsonResponse,
  type PreviewProviderInput,
  previewProviderFields,
  previewProviderHttp,
} from "./preview-provider-http";

export interface FirstCreateRequest extends PreviewProviderInput {
  readonly authorize: (logicalId: string) => Promise<boolean>;
}

export const deploymentProviderFields = {
  ...previewProviderFields,
  deploymentId: Schema.String,
  authorize: Schema.declare(
    (u): u is FirstCreateRequest["authorize"] => u instanceof Function
  ),
};

class CreationRefused extends Data.TaggedError("CreationRefused")<{
  readonly message: string;
}> {}

interface ResourceRequest {
  readonly url: URL;
  readonly method: string;
  readonly body: string;
}

interface Deployment<A> {
  readonly resource: (
    request: ResourceRequest
  ) => Effect.Effect<Response, CreationRefused>;
  readonly policy: Pick<PreviewDirectGrantPolicy, "prepare">;
  readonly verified: (parentId: string) => boolean;
  readonly confirmed: () => A | undefined;
}

const policyEndpoint = (url: URL) =>
  url.pathname.endsWith(":getIamPolicy") ||
  url.pathname.endsWith(":setIamPolicy");

export const firstCreateTransport = (
  input: FirstCreateRequest,
  ids: ReadonlyArray<string>,
  phase: "foundation" | "services" | "publishing" | "record"
) => {
  const refused = () =>
    new CreationRefused({ message: `Preview ${phase} request refused` });
  const refuse = Effect.fail(refused());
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
  const writes = new Set<string>();
  const pending = new Set<string>();
  let closed = false;
  const active = () => !closed;
  // Service roles share one installed record. Finish checking the reply to
  // each create or grant before allowing another role to recheck that
  // record and send a write. Operation polling can continue concurrently.
  const serviceWrite = Semaphore.makeUnsafe(1);
  const close = Effect.sync(() => {
    closed = true;
  });

  // Independent resources may be in flight together. An ambiguous outcome
  // closes the provider globally, including a sibling still in authorize.
  const exclusive = <A>(
    id: string,
    action: Effect.Effect<A, CreationRefused>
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
  const permit = Effect.fn("PreviewFirstCreate.authorize")(function* (
    id: string
  ) {
    if (closed || !ids.includes(id) || writes.has(id)) return yield* refuse;
    writes.add(id);
    yield* permission(() => authorize(id));
    if (!active()) return yield* refuse;
  });

  const serve = <A>({
    resource,
    policy,
    verified,
    confirmed,
  }: Deployment<A>) => {
    const grantExchange = Effect.fn("PreviewFirstCreate.grant")(function* (
      url: string,
      method: string,
      body: string
    ) {
      const step = policy.prepare({ url, method, body });
      if (
        !step ||
        (method !== "GET" && method !== "POST") ||
        !verified(step.parentId)
      )
        return yield* refuse;
      if (step.logicalId !== undefined) yield* permit(step.logicalId);
      const answer = yield* exchange(method, url, step.body);
      if (!active() || answer.status !== 200 || !step.accept(answer.text))
        return yield* refuse;
      return jsonResponse(200, answer.text);
    });

    const handle = Effect.fn("PreviewFirstCreate.request")(function* (
      input: RequestInfo | URL,
      init?: RequestInit
    ) {
      const { url, method, body } = yield* incoming(input, init);
      if (closed) return yield* refuse;
      // IAM reads can also use POST. Reject overlapping policy requests
      // before waiting for a service write, including while a grant is pending.
      const policyRequest = policyEndpoint(url);
      const action = policyRequest
        ? grantExchange(url.href, method, body)
        : resource({ url, method, body });
      const writing =
        phase === "services" &&
        method === "POST" &&
        !url.pathname.endsWith(":getIamPolicy");
      const operation = writing
        ? action.pipe(
            Effect.onError(() => close),
            serviceWrite.withPermits(1)
          )
        : action;
      return yield* policyRequest ? exclusive("policy", operation) : operation;
    });

    const fetch = async (source: RequestInfo | URL, init?: RequestInit) => {
      if (closed) throw refused();
      try {
        const answer = await Effect.runPromise(handle(source, init), {
          signal:
            init?.signal ??
            (source instanceof Request ? source.signal : undefined),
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
          writes.size !== ids.length ||
          !ids.every((id) => writes.has(id))
        )
          return undefined;
        return confirmed();
      },
    };
  };
  return { serve, permit, exchange, exclusive, active, refuse };
};
