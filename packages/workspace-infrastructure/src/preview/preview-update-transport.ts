// Admit one provider's request sequence for one update. Never create a
// missing service, retry a PATCH, or pass arbitrary requests through.
import { isDeepStrictEqual } from "node:util";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  previewAccountIdPattern,
  previewFoundationIdentities,
} from "./preview-foundation-identities";
import type {
  PreviewInitialService,
  PreviewServiceOperation,
} from "./preview-initial-services";
import {
  jsonResponse,
  type PreviewProviderInput,
  previewProviderHttp,
} from "./preview-provider-http";
import type {
  PreviewServiceChangePolicy,
  PreviewServicePin,
} from "./preview-service-change-policy";
import type { PreviewServiceChangeChecks } from "./preview-service-change-state";

const denied = () => new Error("Preview service update refused");
const refusal = Effect.fail(denied());
const maxPolls = 120;
type Authorize = (owned: () => Promise<boolean>) => Promise<boolean>;

const matchingPatch = (
  contract: PreviewInitialService,
  policy: PreviewServiceChangePolicy,
  url: URL,
  body: string
) => {
  const oneMask = policy.updateUrl.replaceAll(",", "%2C");
  if (url.href !== policy.updateUrl && url.href !== oneMask) return false;
  const parsed: unknown = JSON.parse(body);
  return isDeepStrictEqual(parsed, {
    name: policy.body.name,
    ...contract.body,
  });
};

export function serviceUpdateTransport(
  provider: PreviewProviderInput,
  policy: PreviewServiceChangePolicy,
  contract: PreviewInitialService,
  uniqueId: string,
  state: PreviewServiceChangeChecks,
  authorize: Authorize,
  recheck: Authorize
) {
  const account = previewFoundationIdentities(provider.prNumber).find(
    (item) => item.logicalId === contract.runtimeAccount.logicalId
  );
  const http = previewProviderHttp(provider, denied);
  if (
    !account ||
    !http ||
    !(authorize instanceof Function) ||
    !(recheck instanceof Function) ||
    !Schema.is(Schema.String.check(Schema.isPattern(previewAccountIdPattern)))(
      uniqueId
    )
  )
    return;
  let closed = false;
  let busy = false;
  let ready = false;
  let original = false;
  let attempted = false;
  let job: PreviewServiceOperation | undefined;
  let pinned: PreviewServicePin | undefined;
  let polls = 0;
  const { exchange, incoming, permission } = http;

  const read = Effect.fn("PreviewUpdate.get")(function* (url: string) {
    const answer = yield* exchange("GET", url);
    if (closed || answer.status !== 200) return yield* refusal;
    return answer.text;
  });
  const verifyAccount = Effect.fn("PreviewUpdate.runtime")(function* () {
    const text = yield* read(contract.runtimeAccount.readUrl);
    if (account.identity(text) !== uniqueId) return yield* refusal;
    return text;
  });
  const result = Effect.fn("PreviewUpdate.result")(function* (url: string) {
    if (!job) return yield* refusal;
    if (!job.done && url === job.url) {
      if (++polls > maxPolls) return yield* refusal;
      const text = yield* read(job.url);
      job = policy.operation(text, job.name);

      return text;
    }
    if (!job.done || url !== policy.readUrl) return yield* refusal;
    const text = yield* read(policy.readUrl);
    pinned = policy.updated(text);
    if (!pinned) return yield* refusal;
    return text;
  });
  const get = Effect.fn("PreviewUpdate.read")(function* (url: string) {
    if (!ready && url === contract.runtimeAccount.readUrl) {
      const text = yield* verifyAccount();
      ready = true;
      return text;
    }
    if (!ready || pinned) return yield* refusal;
    if (!original && url === policy.readUrl) {
      const text = yield* read(policy.readUrl);
      if (!policy.original(text)) return yield* refusal;
      original = true;
      return text;
    }
    return yield* result(url);
  });
  const decide = Effect.fn("PreviewUpdate.decide")(function* (
    decision: Authorize
  ) {
    const context = yield* Effect.context<never>();
    let active = true;
    const owned = async () => {
      if (!active || closed) return false;
      const owns = await Effect.runPromiseWith(context)(state.ownsChange());
      return owns && active && !closed;
    };
    yield* permission(() => decision(owned)).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          active = false;
        })
      )
    );
  });
  const revalidate = Effect.fn("PreviewUpdate.revalidate")(function* () {
    yield* verifyAccount();
    if (!policy.original(yield* read(policy.readUrl))) return yield* refusal;
    yield* decide(recheck);
    if (!(yield* state.ownsChange().pipe(Effect.orDie)) || closed)
      return yield* refusal;
  });
  const patch = Effect.fn("PreviewUpdate.patch")(function* (
    url: URL,
    body: string
  ) {
    if (!original || attempted || !matchingPatch(contract, policy, url, body))
      return yield* refusal;
    attempted = true;
    yield* decide(authorize);
    yield* revalidate();
    const answer = yield* exchange(
      "PATCH",
      policy.updateUrl,
      JSON.stringify(policy.body)
    );
    if (closed || answer.status !== 200) return yield* refusal;
    job = policy.operation(answer.text);
    if (!job) return yield* refusal;
    return answer.text;
  });
  const handle = Effect.fn("PreviewUpdate.exchange")(function* (
    source: RequestInfo | URL,
    init?: RequestInit
  ) {
    const { url, method, body } = yield* incoming(source, init);
    if (closed) return yield* refusal;
    if (method === "PATCH") return jsonResponse(200, yield* patch(url, body));
    if (method !== "GET" || body !== "") return yield* refusal;
    return jsonResponse(200, yield* get(url.href));
  });
  const fetch = async (source: RequestInfo | URL, init?: RequestInit) => {
    if (closed || busy) {
      closed = true;
      throw denied();
    }
    busy = true;
    try {
      const answer = await Effect.runPromise(handle(source, init), {
        signal:
          init?.signal ??
          (source instanceof Request ? source.signal : undefined),
      });
      if (closed) throw denied();
      return answer;
    } catch {
      closed = true;
      throw denied();
    } finally {
      busy = false;
    }
  };
  return {
    fetch: Object.assign(fetch, { preconnect: () => undefined }),
    confirmed: () => (closed || busy || !attempted ? undefined : pinned),
  };
}
