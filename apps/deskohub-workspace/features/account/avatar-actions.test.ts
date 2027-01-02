import { testEmailAddress } from "@deskohub/test-email";
import { CustomerAuthentication as CustomerAuthenticationCapability } from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";
import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { PostHogFeatureFlagEvaluationError } from "@deskohub/analytics-posthog/feature-flags/node";
import { CloudinaryConfigError } from "@deskohub/cloudinary";
import { CurrentCustomerAccount } from "@deskohub/workspace-backend/features/account/backend/current-customer-account";
import { CustomerAvatarService as CustomerAvatarCapability } from "@deskohub/workspace-backend/features/account/backend/customer-avatar.service";
import { previewServiceOrigin } from "@deskohub/workspace-cloud-run/preview-generation";
import {
  AvatarUnavailable,
  CallerUnauthenticated,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Context, Effect, Layer } from "effect";
import { WorkspaceFeatureFlagServiceMock } from "@/features/feature-flags/backend/workspace-feature-flag.service.mock";
import { m } from "@/features/i18n";
import { originOf } from "@/shared/rpc/preview-cache-receiver.test-utils";
import { openScopedSession } from "@/shared/rpc/preview-frontend-request.test-utils";
import { runWithPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import {
  frontendWorld,
  own,
} from "@/shared/rpc/preview-frontend-session.test-utils";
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
const nextCache = { ...(await import("next/cache")) };
const originalNextHeaders = { ...(await import("next/headers")) };
const originalNextServer = { ...(await import("next/server")) };
const originalBotId = { ...(await import("botid/server")) };
const originalBotRuntime = {
  ...(await import("@/shared/backend/bot-protection/bot-protection.runtime")),
};
const originalAuthModule = {
  ...(await import(
    "@/features/account/backend/customer-authentication.service"
  )),
};
const originalAccountModule = {
  ...(await import("@/features/account/backend/current-customer-account")),
};
const originalAvatarServiceModule = {
  ...(await import("@/features/account/backend/customer-avatar.service")),
};
const originalAvatarGateLive = AccountAvatarReleaseGate.Live;

mock.module("next/cache", () => ({
  ...nextCache,
  revalidatePath,
  revalidateTag: () => undefined,
  updateTag: () => undefined,
}));

const actionRequest = await mockWorkspaceActionRequest();

// The backend as the RPC transport reaches it; only rpc mode calls it.
const rpcModule = {
  ...(await import("@/shared/rpc/workspace-rpc-client.server")),
};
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
type CommitPayload = Parameters<AvatarClient["commitAvatarUpload"]>[0];
const remoteCalls: Array<readonly [string, CommitPayload?]> = [];
const answer = <A>(name: string, value: A, payload?: CommitPayload) =>
  Effect.suspend(() => {
    remoteCalls.push(payload ? [name, payload] : [name]);
    return remoteFailure === undefined
      ? Effect.succeed(value)
      : Effect.fail(remoteFailure);
  });
const avatarClient: AvatarClient = {
  prepareAvatarUpload: () => answer("prepare", ticket),
  commitAvatarUpload: (payload) =>
    answer(
      "commit",
      {
        result: {
          status: "uploaded",
          avatar: { url: "https://res.cloudinary.test/v7/a", version: 7 },
        },
        invalidated: [],
      } as const,
      payload
    ),
  removeAvatar: () =>
    answer("remove", {
      result: { status: "removed" },
      invalidated: [],
    } as const),
};
// When undefined, falls through to the real `avatarBackend` resolution.
let avatarBackendOverride:
  | Effect.Effect<
      Effect.Success<
        typeof import("@/shared/rpc/workspace-backend-preview.server").avatarBackend
      >,
      unknown
    >
  | undefined;
let backendConfigLayer: Layer.Layer<never> | undefined;
const withBackendConfig = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() =>
    backendConfigLayer === undefined
      ? effect
      : effect.pipe(Effect.provide(backendConfigLayer))
  );
const backendModule = {
  ...(await import("@/shared/rpc/workspace-backend-preview.server")),
};
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...backendModule,
  accountBackend: withBackendConfig(backendModule.accountBackend),
  avatarBackend: Effect.suspend(
    () =>
      avatarBackendOverride ?? withBackendConfig(backendModule.avatarBackend)
  ),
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
let avatarGateLayerReads = 0;
let avatarGateLayerBuilds = 0;
const defaultAvatarGateLive = Layer.unwrap(
  Effect.sync(() => {
    avatarGateLayerBuilds += 1;
    return AccountAvatarReleaseGate.Default.pipe(
      Layer.provide(
        WorkspaceFeatureFlagServiceMock({
          isEnabled: () => Effect.suspend(readAvatarFlag),
        })
      )
    );
  })
);
let avatarGateLive = defaultAvatarGateLive;
void Object.defineProperty(AccountAvatarReleaseGate, "Live", {
  configurable: true,
  get: () => {
    avatarGateLayerReads += 1;
    return avatarGateLive;
  },
});

let currentUser: Effect.Effect<
  {
    readonly accountId: "@test/account-id";
    readonly email: string;
    readonly deletionRequested: boolean;
  } | null,
  unknown
>;
let authLayerReads = 0;
let authLayerBuilds = 0;
let sessionReads = 0;
class Authentication extends Context.Service<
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
>()(CustomerAuthenticationCapability.key) {}
const defaultAuthLayer = Layer.effect(
  Authentication,
  Effect.sync(() => {
    authLayerBuilds += 1;
    return {
      get currentUser() {
        sessionReads += 1;
        return currentUser;
      },
    };
  })
);
let authLayer: Layer.Layer<Authentication> = defaultAuthLayer;
void Object.defineProperty(Authentication, "Default", {
  configurable: true,
  get: () => {
    authLayerReads += 1;
    return authLayer;
  },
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
let standingLayerReads = 0;
let standingLayerBuilds = 0;
const Standing = Context.Service<
  Standing,
  { readonly resolve: typeof resolve }
>()(CurrentCustomerAccount.key);
const defaultStandingLayer = Layer.effect(
  Standing,
  Effect.map(Authentication, () => {
    standingLayerBuilds += 1;
    return {
      get resolve() {
        resolverCalls += 1;
        return resolve;
      },
    };
  })
);
let standingLayer: Layer.Layer<Standing, never, Authentication> =
  defaultStandingLayer;
void Object.defineProperty(Standing, "ForProvidedAuthentication", {
  configurable: true,
  get: () => {
    standingLayerReads += 1;
    return standingLayer;
  },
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
let avatarServiceLayerReads = 0;
let avatarServiceLayerBuilds = 0;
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

const AvatarLayer = Layer.effect(
  Avatar,
  Effect.sync(() => {
    avatarServiceLayerBuilds += 1;
    return {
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
    };
  })
);

mock.module("@/features/account/backend/customer-avatar.service", () => ({
  CustomerAvatarService: Avatar,
  CustomerAvatarProviderError,
}));

let avatarLive: Layer.Layer<Avatar, CloudinaryConfigError> = AvatarLayer;
void Object.defineProperty(Avatar, "Live", {
  configurable: true,
  get: () => {
    avatarServiceLayerReads += 1;
    return avatarLive;
  },
});

afterAll(() => {
  avatarBackendOverride = undefined;
  backendConfigLayer = undefined;
  void Object.defineProperty(AccountAvatarReleaseGate, "Live", {
    configurable: true,
    writable: true,
    enumerable: true,
    value: originalAvatarGateLive,
  });
  mock.module(
    "@/shared/rpc/workspace-backend-preview.server",
    () => backendModule
  );
  mock.module("@/shared/rpc/workspace-rpc-client.server", () => rpcModule);
  mock.module(
    "@/features/account/backend/customer-authentication.service",
    () => originalAuthModule
  );
  mock.module(
    "@/features/account/backend/current-customer-account",
    () => originalAccountModule
  );
  mock.module(
    "@/features/account/backend/customer-avatar.service",
    () => originalAvatarServiceModule
  );
  mock.module("next/cache", () => nextCache);
  mock.module("next/headers", () => originalNextHeaders);
  mock.module("next/server", () => originalNextServer);
  mock.module("botid/server", () => originalBotId);
  mock.module(
    "@/shared/backend/bot-protection/bot-protection.runtime",
    () => originalBotRuntime
  );
});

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

const uploadFormWithTrackedFile = () => {
  const form = uploadForm();
  const file = form.get("file");
  if (!(file instanceof File)) throw new Error("Missing test upload file");
  const arrayBuffer = mock(() => Promise.resolve(pngBytes().buffer));
  void Object.defineProperty(file, "arrayBuffer", {
    configurable: true,
    value: arrayBuffer,
  });
  return { form, arrayBuffer };
};

const resetProviderCounters = () => {
  avatarGateLayerReads = 0;
  avatarGateLayerBuilds = 0;
  authLayerReads = 0;
  authLayerBuilds = 0;
  sessionReads = 0;
  standingLayerReads = 0;
  standingLayerBuilds = 0;
  resolverCalls = 0;
  avatarServiceLayerReads = 0;
  avatarServiceLayerBuilds = 0;
};

const expectNoLocalAvatarAdmissionOrFileWork = (
  arrayBuffer: ReturnType<typeof mock>
) => {
  expect(standingLayerReads).toBe(0);
  expect(standingLayerBuilds).toBe(0);
  expect(resolverCalls).toBe(0);
  expect(avatarGateLayerReads).toBe(0);
  expect(avatarGateLayerBuilds).toBe(0);
  expect(readAvatarFlag).not.toHaveBeenCalled();
  expect(avatarServiceLayerReads).toBe(0);
  expect(avatarServiceLayerBuilds).toBe(0);
  expect(arrayBuffer).not.toHaveBeenCalled();
  expect(uploadCalls).toHaveLength(0);
  expect(remoteCalls).toEqual([]);
  expect(revalidatePath).not.toHaveBeenCalled();
};

const expectNoLocalProviderOrFileWork = (
  arrayBuffer: ReturnType<typeof mock>
) => {
  expect(authLayerReads).toBe(0);
  expect(authLayerBuilds).toBe(0);
  expect(sessionReads).toBe(0);
  expectNoLocalAvatarAdmissionOrFileWork(arrayBuffer);
};

const disposables: (() => Promise<void>)[] = [];

const openInstalledPreview = async () => {
  const world = frontendWorld(own);
  const fixture = await openScopedSession(world);
  disposables.push(async () => {
    await fixture.close();
    await world.dispose();
  });
  return {
    origin: originOf(own),
    session: fixture.session,
    close: fixture.close,
  };
};

const runInInstalledPreview = async <A>(
  preview: Awaited<ReturnType<typeof openInstalledPreview>>,
  run: () => Promise<A>
): Promise<A> => {
  const pending = runWithPreviewFrontendRequest(
    preview.session,
    new Request(`${preview.origin}/en-US/account`),
    run
  );
  if (pending === undefined) {
    throw new Error("Expected installed preview request scope to open");
  }
  return await pending;
};

const runInStalePreviewContinuation = async <A>(
  preview: Awaited<ReturnType<typeof openInstalledPreview>>,
  run: () => Promise<A>
): Promise<A> => {
  const trigger = Promise.withResolvers<void>();
  let continuation: Promise<A> | undefined;
  await runInInstalledPreview(preview, async () => {
    continuation = trigger.promise.then(() => run());
  });
  trigger.resolve();
  if (continuation === undefined) {
    throw new Error("Expected stale preview continuation to be scheduled");
  }
  return await continuation;
};

const withBackendEnv = async <A>(
  env: Readonly<Record<string, string | undefined>>,
  run: () => Promise<A>
): Promise<A> => {
  const previous = backendConfigLayer;
  backendConfigLayer = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord(
      Object.fromEntries(
        Object.entries(env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined
        )
      )
    )
  );
  try {
    return await run();
  } finally {
    backendConfigLayer = previous;
  }
};

describe("customer avatar actions", () => {
  beforeEach(() => {
    actionRequest.reset();
    avatarBackendOverride = Effect.succeed({
      transport: "local",
      preview: undefined,
    });
    uploadCalls = [];
    uploadAccountIds = [];
    removeCalls = [];
    remoteCalls.length = 0;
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
    avatarGateLive = defaultAvatarGateLive;
    authLayer = defaultAuthLayer;
    standingLayer = defaultStandingLayer;
    avatarLive = AvatarLayer;
    avatarFlag = Effect.succeed(true);
    currentUser = Effect.succeed(activeSession);
    resetProviderCounters();
    resolve = Effect.succeed({
      kind: "linked",
      account: { accountId: "@test/account-id", dotyposCustomerId: "60111" },
    });
  });

  afterEach(async () => {
    avatarBackendOverride = undefined;
    backendConfigLayer = undefined;
    await Promise.all(disposables.splice(0).map((dispose) => dispose()));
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

  test("allows ordinary local upload through the real local avatarBackend", async () => {
    avatarBackendOverride = undefined;
    const { uploadCustomerAvatar } = await importActions();

    const result = await withBackendEnv(
      {
        WORKSPACE_AVATAR_TRANSPORT: "local",
      },
      () => uploadCustomerAvatar(uploadForm())
    );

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
    const removeResult = await removeCustomerAvatar(undefined);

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
    const removeResult = await removeCustomerAvatar(undefined);

    expect(uploadResult.serverError).toBe(
      m.accountDeletionPendingError({}, { locale: "en-US" })
    );
    expect(removeResult.serverError).toBe(
      m.accountDeletionPendingError({}, { locale: "en-US" })
    );
    expect(uploadCalls).toHaveLength(0);
    expect(removeCalls).toHaveLength(0);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test("rejects direct upload and removal before resolution or media work when avatars are disabled", async () => {
    avatarFlag = Effect.succeed(false);
    const { form, arrayBuffer } = uploadFormWithTrackedFile();
    const { uploadCustomerAvatar, removeCustomerAvatar } =
      await importActions();

    const uploadResult = await uploadCustomerAvatar(form);
    const removeResult = await removeCustomerAvatar(undefined);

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
    const { form, arrayBuffer } = uploadFormWithTrackedFile();
    const { uploadCustomerAvatar, removeCustomerAvatar } =
      await importActions();

    const uploadResult = await uploadCustomerAvatar(form);
    const removeResult = await removeCustomerAvatar(undefined);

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
    const removeResult = await removeCustomerAvatar(undefined);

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
    const removeResult = await removeCustomerAvatar(undefined);

    const sessionExpiredMessage = m.accountSessionExpired(
      {},
      { locale: "en-US" }
    );
    expect(uploadResult.serverError).toBe(sessionExpiredMessage);
    expect(removeResult.serverError).toBe(sessionExpiredMessage);
  });

  test("removes the avatar and revalidates the account path", async () => {
    const { removeCustomerAvatar } = await importActions();

    const result = await removeCustomerAvatar(undefined);

    expect(result).toEqual({ data: { status: "removed" } });
    expect(removeCalls).toEqual(["@test/account-id"]);
    expect(revalidatePath).toHaveBeenCalledWith("/en-US/account", "layout");
  });

  test("reports an uncertain removal as retryable", async () => {
    removeOutcome = { status: "retryable" };
    const { removeCustomerAvatar } = await importActions();

    const result = await removeCustomerAvatar(undefined);

    expect(result).toEqual({ data: { status: "retryable" } });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("customer avatar actions over RPC", () => {
  beforeEach(() => {
    actionRequest.reset();
    avatarBackendOverride = Effect.succeed({
      transport: "rpc",
      preview: undefined,
    });
    remoteFailure = undefined;
    remoteCalls.length = 0;
    uploadCalls = [];
    removeCalls = [];
    revalidatePath.mockClear();
    readAvatarFlag.mockClear();
    avatarGateLive = defaultAvatarGateLive;
    authLayer = defaultAuthLayer;
    standingLayer = defaultStandingLayer;
    avatarFlag = Effect.succeed(true);
    avatarLive = AvatarLayer;
    currentUser = Effect.succeed(activeSession);
    resetProviderCounters();
  });
  afterEach(async () => {
    avatarBackendOverride = undefined;
    backendConfigLayer = undefined;
    await Promise.all(disposables.splice(0).map((dispose) => dispose()));
  });

  const importActions = () => import("./avatar-actions");

  test("issues signed upload parameters from the backend", async () => {
    const { prepareCustomerAvatarUpload } = await importActions();

    const result = await prepareCustomerAvatarUpload(undefined);

    expect(result).toEqual({ data: ticket });
    expect(remoteCalls).toEqual([["prepare"]]);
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
    expect(remoteCalls).toEqual([["commit", { token: ticket.token }]]);
    expect(revalidatePath).toHaveBeenCalledWith("/en-US/account", "layout");
  });

  test("removes through the backend, never the local media service or local admission providers", async () => {
    const { removeCustomerAvatar } = await importActions();

    const result = await withBackendEnv(
      {
        VERCEL_ENV: "production",
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        WORKSPACE_ACCOUNT_TRANSPORT: "rpc",
      },
      () => removeCustomerAvatar(undefined)
    );

    expect(result).toEqual({ data: { status: "removed" } });
    expect(removeCalls).toEqual([]);
    expect(authLayerReads).toBe(0);
    expect(authLayerBuilds).toBe(0);
    expect(standingLayerReads).toBe(0);
    expect(standingLayerBuilds).toBe(0);
    expect(avatarGateLayerReads).toBe(0);
    expect(avatarGateLayerBuilds).toBe(0);
    expect(avatarServiceLayerReads).toBe(0);
    expect(avatarServiceLayerBuilds).toBe(0);
    expect(remoteCalls).toEqual([["remove"]]);
    expect(revalidatePath).toHaveBeenCalledWith("/en-US/account", "layout");
  });

  test("leaves the avatar switch to the backend", async () => {
    avatarFlag = Effect.succeed(false);
    const { removeCustomerAvatar } = await importActions();

    await removeCustomerAvatar(undefined);

    expect(remoteCalls).toEqual([["remove"]]);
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
    avatarBackendOverride = Effect.succeed({
      transport: "local",
      preview: undefined,
    });
    const { prepareCustomerAvatarUpload, commitCustomerAvatarUpload } =
      await importActions();

    expect(
      (await prepareCustomerAvatarUpload(undefined)).serverError
    ).toBeString();
    expect(
      (await commitCustomerAvatarUpload({ token: ticket.token })).serverError
    ).toBeString();
    expect(remoteCalls).toEqual([]);
  });

  test("refuses raw uploadCustomerAvatar over RPC in the action locale before building local providers or reading the file", async () => {
    authLayer = Layer.unwrap(
      Effect.die(new Error("Synthetic broken auth layer"))
    );
    standingLayer = Layer.unwrap(
      Effect.die(new Error("Synthetic broken account layer"))
    );
    avatarGateLive = Layer.unwrap(
      Effect.die(new Error("Synthetic broken gate layer"))
    );
    avatarLive = UnconfiguredAvatarLayer;

    const { uploadCustomerAvatar } = await importActions();
    const rpcEnv = {
      VERCEL_ENV: "production",
      WORKSPACE_DEPLOYMENT_STAGE: "production",
      WORKSPACE_ACCOUNT_TRANSPORT: "rpc",
    };

    const enUpload = uploadFormWithTrackedFile();
    expect(
      await withBackendEnv(rpcEnv, () => uploadCustomerAvatar(enUpload.form))
    ).toEqual({
      serverError: m.accountUnavailableDescription({}, { locale: "en-US" }),
    });
    expectNoLocalProviderOrFileWork(enUpload.arrayBuffer);

    actionRequest.setReferer("https://deskohub.test/cs-CZ/account");
    const csUpload = uploadFormWithTrackedFile();
    expect(
      await withBackendEnv(rpcEnv, () => uploadCustomerAvatar(csUpload.form))
    ).toEqual({
      serverError: m.accountUnavailableDescription({}, { locale: "cs-CZ" }),
    });
    expectNoLocalProviderOrFileWork(csUpload.arrayBuffer);
  });

  test("refuses raw uploadCustomerAvatar in active, closed, and invalidated registered preview scopes before building local providers or reading the file", async () => {
    avatarBackendOverride = undefined;
    authLayer = Layer.unwrap(
      Effect.die(new Error("Synthetic broken auth layer"))
    );
    standingLayer = Layer.unwrap(
      Effect.die(new Error("Synthetic broken account layer"))
    );
    avatarGateLive = Layer.unwrap(
      Effect.die(new Error("Synthetic broken gate layer"))
    );
    avatarLive = UnconfiguredAvatarLayer;

    const preview = await openInstalledPreview();
    const { uploadCustomerAvatar } = await importActions();

    const activeUpload = uploadFormWithTrackedFile();
    expect(
      await runInInstalledPreview(preview, () =>
        uploadCustomerAvatar(activeUpload.form)
      )
    ).toEqual({
      serverError: m.accountUnavailableDescription({}, { locale: "en-US" }),
    });
    expectNoLocalProviderOrFileWork(activeUpload.arrayBuffer);

    actionRequest.setReferer("https://deskohub.test/cs-CZ/account");
    const staleUpload = uploadFormWithTrackedFile();
    expect(
      await runInStalePreviewContinuation(preview, () =>
        uploadCustomerAvatar(staleUpload.form)
      )
    ).toEqual({
      serverError: m.accountUnavailableDescription({}, { locale: "cs-CZ" }),
    });
    expectNoLocalProviderOrFileWork(staleUpload.arrayBuffer);

    actionRequest.setReferer("https://deskohub.test/en-US/account");
    const invalidatedUpload = uploadFormWithTrackedFile();
    expect(
      await runInInstalledPreview(preview, async () => {
        await preview.close();
        return await uploadCustomerAvatar(invalidatedUpload.form);
      })
    ).toEqual({
      serverError: m.accountUnavailableDescription({}, { locale: "en-US" }),
    });
    expectNoLocalProviderOrFileWork(invalidatedUpload.arrayBuffer);
  });

  test.each([
    {
      label: "disabled transport value",
      accountLocal: true,
      env: {
        VERCEL_ENV: "production",
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        WORKSPACE_API_ORIGIN: undefined,
        WORKSPACE_AVATAR_TRANSPORT: "disabled",
      },
    },
    {
      label: "malformed transport value",
      accountLocal: true,
      env: {
        VERCEL_ENV: "production",
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        WORKSPACE_API_ORIGIN: undefined,
        WORKSPACE_AVATAR_TRANSPORT: "not-a-transport",
      },
    },
    {
      label: "unverified preview RPC transport without preview API origin",
      accountLocal: true,
      env: {
        VERCEL_ENV: "preview",
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        WORKSPACE_API_ORIGIN: undefined,
        WORKSPACE_AVATAR_TRANSPORT: "rpc",
      },
    },
    {
      label: "unverified preview API origin",
      accountLocal: false,
      env: {
        VERCEL_ENV: "preview",
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        WORKSPACE_API_ORIGIN: "https://unverified.example.test",
        WORKSPACE_AVATAR_TRANSPORT: "local",
      },
    },
    {
      label: "preview API origin with incomplete preview binding",
      accountLocal: false,
      env: {
        VERCEL_ENV: "preview",
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        WORKSPACE_RUNTIME_HOST: "vercel",
        WORKSPACE_API_ORIGIN: previewServiceOrigin("api"),
        WORKSPACE_AVATAR_TRANSPORT: "local",
        VERCEL_GIT_COMMIT_SHA: undefined,
        VERCEL_DEPLOYMENT_ID: undefined,
        VERCEL_GIT_COMMIT_REF: undefined,
      },
    },
  ])(
    "refuses raw uploadCustomerAvatar on $label before building local providers or reading the file",
    async ({ accountLocal, env }) => {
      avatarBackendOverride = undefined;
      standingLayer = Layer.unwrap(
        Effect.die(new Error("Synthetic broken account layer"))
      );
      avatarGateLive = Layer.unwrap(
        Effect.die(new Error("Synthetic broken gate layer"))
      );
      avatarLive = UnconfiguredAvatarLayer;
      if (!accountLocal) {
        authLayer = Layer.unwrap(
          Effect.die(new Error("Synthetic broken auth layer"))
        );
      }

      const { uploadCustomerAvatar } = await importActions();
      const { form, arrayBuffer } = uploadFormWithTrackedFile();

      const result = await withBackendEnv(env, () =>
        uploadCustomerAvatar(form)
      );

      expect(result).toEqual({
        serverError: m.accountUnavailableDescription({}, { locale: "en-US" }),
      });
      if (accountLocal) {
        expectNoLocalAvatarAdmissionOrFileWork(arrayBuffer);
      } else {
        expectNoLocalProviderOrFileWork(arrayBuffer);
      }
    }
  );
});
