import { testEmailAddress } from "@deskohub/test-email";
import { CustomerAuthentication as CustomerAuthenticationCapability } from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";
import "@/shared/testing/workspace-test-env";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { PostHogFeatureFlagEvaluationError } from "@deskohub/analytics-posthog/feature-flags/node";
import { CloudinaryConfigError } from "@deskohub/cloudinary";
import { CurrentCustomerAccount } from "@deskohub/workspace-backend/features/account/backend/current-customer-account";
import { CustomerAvatarService as CustomerAvatarCapability } from "@deskohub/workspace-backend/features/account/backend/customer-avatar.service";
import {
  AvatarUnavailable,
  CallerUnauthenticated,
} from "@deskohub/workspace-rpc";
import { Context, Effect, Layer } from "effect";
import { WorkspaceFeatureFlagServiceMock } from "@/features/feature-flags/backend/workspace-feature-flag.service.mock";
import { m } from "@/features/i18n";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";
import { AccountAvatarReleaseGate } from "./backend/account-release-gates";
import {
  CustomerAvatarProviderError,
  type CustomerAvatarService,
} from "./backend/customer-avatar.service";
import {
  CustomerAvatarRejectedError,
  type CustomerAvatarRejectionReason,
} from "./backend/customer-avatar-normalization";

const revalidatePath = mock(
  (_path: string, _type?: "layout" | "page") => undefined
);
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  revalidatePath,
  revalidateTag: () => undefined,
  updateTag: () => undefined,
}));

await mockWorkspaceActionRequest();

// The backend as the RPC transport reaches it; only rpc mode calls it.
const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type AvatarClient = Pick<
  Effect.Success<
    ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
  >,
  "prepareAvatarUpload" | "commitAvatarUpload" | "removeAvatar"
>;
const ticket = {
  token: "0b6c3f7e-2a59-4c1e-9d6b-1f0a4e3c2b10",
  url: "https://api.cloudinary.invalid/v1_1/demo/image/upload",
  fields: { signature: "synthetic-signature" },
};
let remoteFailure: AvatarUnavailable | CallerUnauthenticated | undefined;
type AvatarPayload =
  | Parameters<AvatarClient["commitAvatarUpload"]>[0]
  | Parameters<AvatarClient["removeAvatar"]>[0];
const remoteCalls: Array<readonly [string, AvatarPayload]> = [];
const answer = <A>(name: string, payload: AvatarPayload, value: A) =>
  Effect.suspend(() => {
    remoteCalls.push([name, payload]);
    return remoteFailure === undefined
      ? Effect.succeed(value)
      : Effect.fail(remoteFailure);
  });
const avatarClient: AvatarClient = {
  prepareAvatarUpload: (payload) => answer("prepare", payload, ticket),
  commitAvatarUpload: (payload) =>
    answer("commit", payload, {
      result: {
        status: "uploaded",
        avatar: { url: "https://res.cloudinary.test/v7/a", version: 7 },
      },
      invalidated: [],
    } as const),
  removeAvatar: (payload) =>
    answer("remove", payload, {
      result: { status: "removed" },
      invalidated: [],
    } as const),
};
// The transport each test selects, as WORKSPACE_AVATAR_TRANSPORT would.
let avatarTransport: "local" | "rpc" = "local";
const backendModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...backendModule,
  avatarBackend: Effect.sync(() => ({
    transport: avatarTransport,
    preview: undefined,
  })),
}));
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: <A, E>(
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: AvatarClient) => Effect.Effect<A, E>
  ) => run(avatarClient),
}));

// The avatar release gate over a fake flag evaluation.
let avatarFlag: Effect.Effect<boolean, PostHogFeatureFlagEvaluationError> =
  Effect.succeed(true);
const readAvatarFlag = mock(() => avatarFlag);
Object.assign(AccountAvatarReleaseGate, {
  Live: AccountAvatarReleaseGate.Default.pipe(
    Layer.provide(
      WorkspaceFeatureFlagServiceMock({
        isEnabled: () => Effect.suspend(readAvatarFlag),
      })
    )
  ),
});

let currentUser: Effect.Effect<
  {
    readonly accountId: "@test/account-id";
    readonly email: string;
    readonly deletionRequested: boolean;
  } | null,
  unknown
>;
const Authentication = Context.Service<
  Authentication,
  {
    readonly currentUser: Effect.Effect<
      {
        readonly accountId: "@test/account-id";
        readonly email: string;
        readonly deletionRequested: boolean;
      } | null,
      unknown
    >;
  }
>()(CustomerAuthenticationCapability.key);
Object.assign(Authentication, {
  Default: Layer.effect(
    Authentication,
    Effect.succeed({
      get currentUser() {
        return currentUser;
      },
    })
  ),
});
mock.module(
  "@/features/account/backend/customer-authentication.service",
  () => ({ CustomerAuthentication: Authentication })
);

type Standing =
  | { readonly kind: "signed-out" }
  | {
      readonly kind: "linked";
      readonly account: {
        readonly accountId: "@test/account-id";
        readonly dotyposCustomerId: string;
      };
    }
  | { readonly kind: "deletion-pending" };

let resolve: Effect.Effect<Standing>;
let resolverCalls = 0;
const Standing = Context.Service<
  Standing,
  { readonly resolve: typeof resolve }
>()(CurrentCustomerAccount.key);
Object.assign(Standing, {
  // The standing over the authentication the action provides.
  ForProvidedAuthentication: Layer.effect(
    Standing,
    Effect.map(Authentication, () => ({
      get resolve() {
        resolverCalls += 1;
        return resolve;
      },
    }))
  ),
});
mock.module("@/features/account/backend/current-customer-account", () => ({
  CurrentCustomerAccount: Standing,
}));

type AvatarOperations = Pick<
  CustomerAvatarService["Service"],
  "upload" | "remove"
>;
type AvatarUploadInput = Parameters<AvatarOperations["upload"]>[1];

type UploadOutcome =
  | {
      readonly status: "uploaded";
      readonly avatar: { url: string; version?: number };
    }
  | {
      readonly status: "rejected";
      readonly reason: CustomerAvatarRejectionReason;
    }
  | { readonly status: "retryable" };

let uploadCalls: AvatarUploadInput[] = [];
let uploadAccountIds: string[] = [];
let removeCalls: string[] = [];
let uploadOutcome: UploadOutcome = {
  status: "uploaded",
  avatar: {
    url: "https://res.cloudinary.test/upload/v99/avatars/x",
    version: 99,
  },
};
let removeOutcome: { status: "retryable" } | { status: "removed" } = {
  status: "removed",
};
class Avatar extends Context.Service<Avatar, AvatarOperations>()(
  CustomerAvatarCapability.key
) {}

const AvatarLayer = Layer.succeed(Avatar, {
  upload: (accountId, input) =>
    Effect.gen(function* () {
      uploadCalls.push(input);
      uploadAccountIds.push(accountId);
      if (uploadOutcome.status === "uploaded") {
        return uploadOutcome.avatar;
      }
      if (uploadOutcome.status === "rejected") {
        return yield* new CustomerAvatarRejectedError({
          reason: uploadOutcome.reason,
        });
      }
      return yield* new CustomerAvatarProviderError({});
    }),
  remove: (accountId) =>
    Effect.suspend(() => {
      removeCalls.push(accountId);
      return removeOutcome.status === "removed"
        ? Effect.succeed(undefined)
        : Effect.fail(new CustomerAvatarProviderError({}));
    }),
});

mock.module("@/features/account/backend/customer-avatar.service", () => ({
  CustomerAvatarService: Avatar,
  CustomerAvatarProviderError,
}));

let avatarLive: Layer.Layer<Avatar, CloudinaryConfigError> = AvatarLayer;
Object.defineProperty(Avatar, "Live", { get: () => avatarLive });

/** A media service whose construction fails, as with invalid configuration. */
const UnconfiguredAvatarLayer = Layer.effect(
  Avatar,
  Effect.fail(
    new CloudinaryConfigError({ message: "Synthetic configuration failure" })
  )
);

const activeSession = {
  accountId: "@test/account-id" as const,
  email: testEmailAddress("ada"),
  deletionRequested: false,
};

const pngBytes = () =>
  Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

const uploadForm = () => {
  const form = new FormData();
  form.set("file", new File([pngBytes()], "avatar.png", { type: "image/png" }));
  return form;
};

describe("customer avatar actions", () => {
  beforeEach(() => {
    uploadCalls = [];
    uploadAccountIds = [];
    removeCalls = [];
    uploadOutcome = {
      status: "uploaded",
      avatar: {
        url: "https://res.cloudinary.test/upload/v99/avatars/x",
        version: 99,
      },
    };
    removeOutcome = { status: "removed" };
    revalidatePath.mockClear();
    readAvatarFlag.mockClear();
    avatarLive = AvatarLayer;
    avatarFlag = Effect.succeed(true);
    currentUser = Effect.succeed(activeSession);
    resolverCalls = 0;
    resolve = Effect.succeed({
      kind: "linked",
      account: { accountId: "@test/account-id", dotyposCustomerId: "60111" },
    });
  });

  const importActions = () => import("./avatar-actions");

  test("uploads from the resolved session account and revalidates the account path", async () => {
    const { uploadCustomerAvatar } = await importActions();
    const form = uploadForm();
    form.set("accountId", "attacker-selected-account");
    form.set("avatarUrl", "https://attacker.example/avatar.webp");

    const result = await uploadCustomerAvatar(form);

    expect(result).toEqual({
      data: {
        status: "uploaded",
        avatar: {
          url: "https://res.cloudinary.test/upload/v99/avatars/x",
          version: 99,
        },
      },
    });
    expect(uploadCalls).toHaveLength(1);
    expect(uploadAccountIds).toEqual(["@test/account-id"]);
    expect(uploadCalls[0]?.bytes.byteLength).toBe(pngBytes().byteLength);
    expect(revalidatePath).toHaveBeenCalledWith("/en-US/account", "layout");
  });

  test("reports a typed rejection from the service without an action error", async () => {
    uploadOutcome = { status: "rejected", reason: "file-too-large" };
    const { uploadCustomerAvatar } = await importActions();

    const result = await uploadCustomerAvatar(uploadForm());

    expect(result).toEqual({
      data: { status: "rejected", reason: "file-too-large" },
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test("reports a retryable provider failure honestly instead of success", async () => {
    uploadOutcome = { status: "retryable" };
    const { uploadCustomerAvatar } = await importActions();

    const result = await uploadCustomerAvatar(uploadForm());

    expect(result).toEqual({ data: { status: "retryable" } });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test("fails with a public-safe error when the session is missing and never calls the provider", async () => {
    currentUser = Effect.succeed(null);
    const { uploadCustomerAvatar, removeCustomerAvatar } =
      await importActions();

    const uploadResult = await uploadCustomerAvatar(uploadForm());
    const removeResult = await removeCustomerAvatar();

    expect(uploadResult.serverError).toBe(
      "Your session has expired. Please sign in again."
    );
    expect(removeResult.serverError).toBe(
      "Your session has expired. Please sign in again."
    );
    expect(readAvatarFlag).not.toHaveBeenCalled();
    expect(uploadCalls).toHaveLength(0);
    expect(removeCalls).toHaveLength(0);
  });

  test("blocks upload and removal with the deletion-pending error when the standing reports the marker", async () => {
    resolve = Effect.succeed({ kind: "deletion-pending" });
    const { uploadCustomerAvatar, removeCustomerAvatar } =
      await importActions();

    const uploadResult = await uploadCustomerAvatar(uploadForm());
    const removeResult = await removeCustomerAvatar();

    expect(uploadResult.serverError).toBe(
      "Your account is already being deleted, so the profile cannot be changed."
    );
    expect(removeResult.serverError).toBe(
      "Your account is already being deleted, so the profile cannot be changed."
    );
    expect(uploadCalls).toHaveLength(0);
    expect(removeCalls).toHaveLength(0);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test("rejects direct upload and removal before resolution or media work when avatars are disabled", async () => {
    avatarFlag = Effect.succeed(false);
    const form = uploadForm();
    const file = form.get("file");
    if (!(file instanceof File)) throw new Error("Missing test upload file");
    const arrayBuffer = mock(() => Promise.resolve(new ArrayBuffer(0)));
    Object.defineProperty(file, "arrayBuffer", {
      configurable: true,
      value: arrayBuffer,
    });
    const { uploadCustomerAvatar, removeCustomerAvatar } =
      await importActions();

    const uploadResult = await uploadCustomerAvatar(form);
    const removeResult = await removeCustomerAvatar();

    const unavailableMessage = m.accountUnavailableDescription(
      {},
      { locale: "en-US" }
    );
    expect(uploadResult.serverError).toBe(unavailableMessage);
    expect(removeResult.serverError).toBe(unavailableMessage);
    expect(readAvatarFlag).toHaveBeenCalledTimes(2);
    expect(resolverCalls).toBe(0);
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(uploadCalls).toHaveLength(0);
    expect(removeCalls).toHaveLength(0);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test("treats avatar capability evaluation failure as the same safe unavailable response", async () => {
    avatarFlag = Effect.fail(
      new PostHogFeatureFlagEvaluationError({
        message: "Could not evaluate the PostHog feature flag.",
        cause: new Error("flag unavailable"),
      })
    );
    const form = uploadForm();
    const file = form.get("file");
    if (!(file instanceof File)) throw new Error("Missing test upload file");
    const arrayBuffer = mock(() => Promise.resolve(new ArrayBuffer(0)));
    Object.defineProperty(file, "arrayBuffer", {
      configurable: true,
      value: arrayBuffer,
    });
    const { uploadCustomerAvatar, removeCustomerAvatar } =
      await importActions();

    const uploadResult = await uploadCustomerAvatar(form);
    const removeResult = await removeCustomerAvatar();

    const unavailableMessage = m.accountUnavailableDescription(
      {},
      { locale: "en-US" }
    );
    expect(uploadResult.serverError).toBe(unavailableMessage);
    expect(removeResult.serverError).toBe(unavailableMessage);
    expect(resolverCalls).toBe(0);
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(uploadCalls).toHaveLength(0);
    expect(removeCalls).toHaveLength(0);
  });

  test("reports an unconfigured media service as unavailable once the mutation is admitted", async () => {
    avatarLive = UnconfiguredAvatarLayer;
    const { uploadCustomerAvatar, removeCustomerAvatar } =
      await importActions();

    const uploadResult = await uploadCustomerAvatar(uploadForm());
    const removeResult = await removeCustomerAvatar();

    const unavailableMessage = m.accountUnavailableDescription(
      {},
      { locale: "en-US" }
    );
    expect(uploadResult.serverError).toBe(unavailableMessage);
    expect(removeResult.serverError).toBe(unavailableMessage);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test("refuses a missing session before building the media service", async () => {
    avatarLive = UnconfiguredAvatarLayer;
    currentUser = Effect.succeed(null);
    const { uploadCustomerAvatar, removeCustomerAvatar } =
      await importActions();

    const uploadResult = await uploadCustomerAvatar(uploadForm());
    const removeResult = await removeCustomerAvatar();

    const sessionExpiredMessage = m.accountSessionExpired(
      {},
      { locale: "en-US" }
    );
    expect(uploadResult.serverError).toBe(sessionExpiredMessage);
    expect(removeResult.serverError).toBe(sessionExpiredMessage);
  });

  test("removes the avatar and revalidates the account path", async () => {
    const { removeCustomerAvatar } = await importActions();

    const result = await removeCustomerAvatar();

    expect(result).toEqual({ data: { status: "removed" } });
    expect(removeCalls).toEqual(["@test/account-id"]);
    expect(revalidatePath).toHaveBeenCalledWith("/en-US/account", "layout");
  });

  test("reports an uncertain removal as retryable", async () => {
    removeOutcome = { status: "retryable" };
    const { removeCustomerAvatar } = await importActions();

    const result = await removeCustomerAvatar();

    expect(result).toEqual({ data: { status: "retryable" } });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("customer avatar actions over RPC", () => {
  beforeEach(() => {
    avatarTransport = "rpc";
    remoteFailure = undefined;
    remoteCalls.length = 0;
    removeCalls = [];
    revalidatePath.mockClear();
    avatarFlag = Effect.succeed(true);
    avatarLive = AvatarLayer;
    currentUser = Effect.succeed(activeSession);
  });
  afterEach(() => {
    avatarTransport = "local";
  });

  const importActions = () => import("./avatar-actions");

  test("issues signed upload parameters with the avatar release decision", async () => {
    const { prepareCustomerAvatarUpload } = await importActions();

    const result = await prepareCustomerAvatarUpload();

    expect(result).toEqual({ data: ticket });
    expect(remoteCalls).toEqual([["prepare", { released: true }]]);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test("commits the direct upload and revalidates the account path", async () => {
    const { commitCustomerAvatarUpload } = await importActions();

    const result = await commitCustomerAvatarUpload({ token: ticket.token });

    expect(result).toEqual({
      data: {
        status: "uploaded",
        avatar: { url: "https://res.cloudinary.test/v7/a", version: 7 },
      },
    });
    expect(remoteCalls).toEqual([
      ["commit", { released: true, token: ticket.token }],
    ]);
    expect(revalidatePath).toHaveBeenCalledWith("/en-US/account", "layout");
  });

  test("removes through the backend, never the local media service", async () => {
    const { removeCustomerAvatar } = await importActions();

    const result = await removeCustomerAvatar();

    expect(result).toEqual({ data: { status: "removed" } });
    expect(removeCalls).toEqual([]);
    expect(remoteCalls).toEqual([["remove", { released: true }]]);
    expect(revalidatePath).toHaveBeenCalledWith("/en-US/account", "layout");
  });

  test("sends a closed release so the backend refuses it", async () => {
    avatarFlag = Effect.succeed(false);
    const { removeCustomerAvatar } = await importActions();

    await removeCustomerAvatar();

    expect(remoteCalls).toEqual([["remove", { released: false }]]);
  });

  test.each([
    new AvatarUnavailable({ reason: "withheld" }),
    new AvatarUnavailable({ reason: "namespace" }),
    new CallerUnauthenticated(),
  ])(
    "words the backend's %o refusal as a safe action error",
    async (failure) => {
      remoteFailure = failure;
      const { commitCustomerAvatarUpload } = await importActions();

      const result = await commitCustomerAvatarUpload({ token: ticket.token });

      expect(result.serverError).toBeString();
      expect(result.data).toBeUndefined();
      expect(revalidatePath).not.toHaveBeenCalled();
    }
  );

  test("refuses direct upload parameters in local mode", async () => {
    avatarTransport = "local";
    const { prepareCustomerAvatarUpload, commitCustomerAvatarUpload } =
      await importActions();

    expect((await prepareCustomerAvatarUpload()).serverError).toBeString();
    expect(
      (await commitCustomerAvatarUpload({ token: ticket.token })).serverError
    ).toBeString();
    expect(remoteCalls).toEqual([]);
  });
});
