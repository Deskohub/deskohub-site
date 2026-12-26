// A first deploy can create the PR's accounts, its empty regional database and
// settings secrets and its queues. Only those three newly created parents
// (both secrets and the tasks invoker) can receive the specific grants in
// previewFoundationPolicy. There is no update or repair.
import { previewFoundationLogicalIds } from "@deskohub/workspace-cloud-run/preview-environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  type FirstCreateRequest,
  firstCreateTransport,
} from "./preview-first-create-provider";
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
} from "./preview-provider-http";

export type FoundationRequest = FirstCreateRequest;

// Only identical resource reads may follow a create. A result cannot
// stand in for its readback when the installed provider makes one.
interface Resource {
  readonly descriptor: PreviewFoundationIdentity;
  readonly body: string;
  missing: number;
  identity?: string;
  verified: boolean;
}

const mayRead = (row: Resource) =>
  !row.verified && (row.identity !== undefined || row.missing < 2);

const providerFor = (input: FoundationRequest) => {
  const { prNumber } = input;
  const transport = firstCreateTransport(
    input,
    previewFoundationLogicalIds,
    "foundation"
  );
  if (!transport) return undefined;
  const { serve, permit, exchange, exclusive, active, refuse } = transport;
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
  const createResource = Effect.fn("PreviewFoundation.create")(function* (
    row: Resource
  ) {
    // Refuse the conflict before the provider's adoption logic can see it.
    if (row.identity !== undefined || row.missing !== 2) return yield* refuse;
    const { descriptor } = row;
    yield* permit(descriptor.logicalId);
    const answer = yield* exchange("POST", descriptor.createUrl, row.body);
    if (!active() || answer.status !== 200) return yield* refuse;
    const identity = descriptor.identity(answer.text);
    if (!identity) return yield* refuse;
    row.identity = identity;
    row.verified = !descriptor.readAfterCreate;
    return jsonResponse(200, answer.text);
  });

  // The plan and the pre-create read must both return genuine absence.
  // After creation only an identical readback may verify the resource.
  const readResource = Effect.fn("PreviewFoundation.read")(function* (
    row: Resource
  ) {
    if (!mayRead(row)) return yield* refuse;
    const answer = yield* exchange("GET", row.descriptor.readUrl);
    if (!active()) return yield* refuse;
    if (!row.identity) {
      if (answer.status !== 404 || Option.isNone(decodeNotFound(answer.text)))
        return yield* refuse;
      row.missing++;
      return notFoundResponse();
    }
    if (
      answer.status !== 200 ||
      row.descriptor.identity(answer.text) !== row.identity
    )
      return yield* refuse;
    row.verified = true;
    return jsonResponse(200, answer.text);
  });

  return serve({
    policy,
    verified: (parentId) =>
      resources.some(
        (row) => row.descriptor.logicalId === parentId && row.verified
      ),
    resource: ({ url, method, body }) => {
      const reading = method === "GET" && body === "";
      // A create URL can be shared by sibling queues or accounts. Select
      // the exact descriptor using the provider's canonical request bytes.
      if (!reading && method !== "POST") return refuse;
      const row = reading
        ? reads.get(url.href)
        : resources.find(
            (candidate) =>
              candidate.descriptor.createUrl === url.href &&
              candidate.body === body
          );
      if (!row) return refuse;
      return exclusive(
        row.descriptor.logicalId,
        reading ? readResource(row) : createResource(row)
      );
    },
    confirmed: () => {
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
  });
};

export const previewFoundationProvider = (input: FoundationRequest) => {
  try {
    return providerFor(input);
  } catch {
    return undefined;
  }
};
