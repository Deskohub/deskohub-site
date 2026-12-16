// A service create is asynchronous. Keep each operation bound to its
// service, and verify the service itself before its first invoker grant.
// The frontend grant must be last, after all invokers have read back.
import {
  previewAccountLogicalIds,
  previewFrontendGrantLogicalId,
  previewInitialServiceLogicalIds,
  previewServiceInvokerLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { PreviewServiceBindings } from "./preview-environment-target";
import { firstCreateTransport } from "./preview-first-create-provider";
import { previewFoundationIdentities } from "./preview-foundation-identities";
import { previewInitialServicePolicy } from "./preview-initial-service-policy";
import {
  type PreviewInitialService,
  type PreviewServiceOperation,
  previewInitialServices,
} from "./preview-initial-services";
import {
  decodeNotFound,
  jsonResponse,
  notFoundResponse,
  type PreviewProviderInput,
} from "./preview-provider-http";

type Identities = Readonly<Record<string, string>>;

export interface ServiceEvidence {
  readonly identities: Identities;
  readonly grants: Identities;
}

export type ServicePermission = (
  logicalId: string,
  beforeFrontend?: ServiceEvidence
) => Promise<boolean>;

interface ServiceRequest extends PreviewProviderInput {
  readonly authorize: ServicePermission;
  readonly bindings: PreviewServiceBindings;
  readonly foundation: Identities;
}

interface Service {
  readonly descriptor: PreviewInitialService;
  missing: number;
  operation?: PreviewServiceOperation;
  polls: number;
  uid?: string;
}

const maxPolls = 120;

const makeRows = (services: ReadonlyArray<PreviewInitialService>) =>
  services.map((descriptor): Service => ({ descriptor, missing: 0, polls: 0 }));

// Both workers use the same runtime. Account for each successful reread
// once, on exactly one service's second absence check.
const runtimeAccounts = (
  input: ServiceRequest,
  services: ReadonlyArray<Service>
) => {
  const identities = previewFoundationIdentities(input.prNumber);
  return services.map(({ descriptor }) => {
    const { logicalId, readUrl } = descriptor.runtimeAccount;
    const account = identities.find(
      (candidate) => candidate.logicalId === logicalId
    );
    const expected = input.foundation[logicalId];
    if (!account || !expected)
      throw new Error("Missing preview runtime identity");
    return {
      readUrl,
      expected,
      identity: account.identity,
      verified: false,
      busy: false,
      used: false,
    };
  });
};

export const previewInitialServiceProvider = Effect.fn(
  "PreviewInitialServiceProvider"
)(
  function* (input: ServiceRequest) {
    const { prNumber, bindings, authorize } = input;
    if (
      !(authorize instanceof Function) ||
      String(prNumber) !== String(bindings.approval.pr_number)
    )
      return;
    const services = makeRows(yield* previewInitialServices(bindings));
    const accounts = runtimeAccounts(input, services);
    const policy = previewInitialServicePolicy({
      prNumber,
      deploymentId: bindings.approval.vercel_deployment_id,
    });
    const identities = () => {
      const current: Record<string, string> = {};
      for (const { descriptor, uid } of services) {
        if (!uid) return;
        current[descriptor.logicalId] = uid;
      }
      return Object.freeze(current);
    };
    const beforeFrontend = () => {
      const ids = identities();
      if (!ids) return;
      const grants: Record<string, string> = {};
      for (const { descriptor } of services) {
        const etag = policy.invokerEtag(descriptor.logicalId);
        if (!etag) return;
        grants[previewServiceInvokerLogicalIds[descriptor.role]] = etag;
      }
      return Object.freeze({ identities: ids, grants: Object.freeze(grants) });
    };
    const transport = firstCreateTransport(
      {
        ...input,
        authorize: async (id) => {
          if (id !== previewFrontendGrantLogicalId) return authorize(id);
          const evidence = beforeFrontend();
          return evidence !== undefined && (await authorize(id, evidence));
        },
      },
      previewInitialServiceLogicalIds,
      "services"
    );
    if (!transport) return;
    const { exchange, permit, exclusive, active, serve, refuse } = transport;
    const operations = new Map<string, Service>();

    const runtime = Effect.fn("PreviewServices.runtime")(function* (
      account: (typeof accounts)[number]
    ) {
      // The provider asks by email using projects/-. Validate the answer
      // against the project-specific account confirmed in the foundation.
      const response = yield* exchange("GET", account.readUrl);
      if (
        !active() ||
        response.status !== 200 ||
        account.identity(response.text) !== account.expected
      )
        return yield* refuse;
      account.verified = true;
      return jsonResponse(200, response.text);
    });
    const absent = Effect.fn("PreviewServices.absent")(function* (
      row: Service
    ) {
      if (row.missing >= 2) return yield* refuse;
      if (row.missing === 1) {
        const account = accounts.find(
          (entry) =>
            entry.readUrl === row.descriptor.runtimeAccount.readUrl &&
            entry.verified &&
            !entry.used
        );
        if (!account) return yield* refuse;
        account.used = true;
      }
      const result = yield* exchange("GET", row.descriptor.readUrl);
      if (
        !active() ||
        result.status !== 404 ||
        Option.isNone(decodeNotFound(result.text))
      )
        return yield* refuse;
      row.missing++;
      return notFoundResponse();
    });
    const read = Effect.fn("PreviewServices.read")(function* (row: Service) {
      if (!row.operation) return yield* absent(row);
      if (!row.operation.done || row.uid) return yield* refuse;
      const result = yield* exchange("GET", row.descriptor.readUrl);
      if (!active() || result.status !== 200) return yield* refuse;
      const uid = row.descriptor.identity(result.text);
      if (!uid || services.some((entry) => entry.uid === uid))
        return yield* refuse;
      row.uid = uid;
      return jsonResponse(200, result.text);
    });
    const create = Effect.fn("PreviewServices.create")(function* (
      row: Service,
      body: string
    ) {
      const { descriptor } = row;
      if (
        row.operation ||
        row.missing !== 2 ||
        JSON.stringify(descriptor.body) !== body
      )
        return yield* refuse;
      yield* permit(descriptor.logicalId);
      const result = yield* exchange("POST", descriptor.createUrl, body);
      if (!active() || result.status !== 200) return yield* refuse;
      const operation = descriptor.operation(result.text);
      if (!operation || operations.has(operation.url)) return yield* refuse;
      row.operation = operation;
      operations.set(operation.url, row);
      return jsonResponse(200, result.text);
    });
    const poll = Effect.fn("PreviewServices.operation")(function* (
      row: Service
    ) {
      const operation = row.operation;
      if (!operation || operation.done || ++row.polls > maxPolls)
        return yield* refuse;
      const result = yield* exchange("GET", operation.url);
      if (!active() || result.status !== 200) return yield* refuse;
      const current = row.descriptor.operation(result.text);
      if (!current || current.name !== operation.name) return yield* refuse;
      row.operation = current;
      return jsonResponse(200, result.text);
    });

    return serve({
      policy,
      verified: (id) =>
        id === previewAccountLogicalIds["frontend-invoker"]
          ? beforeFrontend() !== undefined
          : services.some(
              (row) => row.descriptor.logicalId === id && row.uid !== undefined
            ),
      resource: ({ url, method, body }) => {
        const path = url.href;
        if (method === "POST") {
          const row = services.find(
            ({ descriptor }) => descriptor.createUrl === path
          );
          return row
            ? exclusive(row.descriptor.logicalId, create(row, body))
            : refuse;
        }
        if (method !== "GET" || body !== "") return refuse;
        const job = operations.get(path);
        if (job) return exclusive(job.descriptor.logicalId, poll(job));
        const row = services.find(
          ({ descriptor }) => descriptor.readUrl === path
        );
        if (row) return exclusive(row.descriptor.logicalId, read(row));
        // Independent worker providers can issue overlapping reads of
        // their shared account, each of which needs a separate answer.
        const account = accounts.find(
          (entry) => entry.readUrl === path && !entry.verified && !entry.busy
        );
        if (!account) return refuse;
        account.busy = true;
        return exclusive(
          `runtime-${accounts.indexOf(account)}`,
          runtime(account)
        );
      },
      confirmed: () => {
        const ids = identities();
        const grants = policy.confirmed();
        return ids && grants
          ? Object.freeze({ identities: ids, grants })
          : undefined;
      },
    });
  },
  Effect.catchCause(() => Effect.succeed(undefined))
);
