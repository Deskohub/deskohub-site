import { describe, expect, test } from "bun:test";
import type { CloudinaryAsset } from "@deskohub/cloudinary";
import { CloudinarySearchError } from "@deskohub/cloudinary/errors";
import { CloudinaryService } from "@deskohub/cloudinary/runtime";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CurrentCustomerSession,
  CustomerAccountId,
} from "@deskohub/workspace-customer-api";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  AvatarRpcs,
  layerCallerContextClient,
  RequireCustomer,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import { unusedWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { ordinaryHostStatement } from "../../shared/preview-host-markers.test-utils";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { releasedWhile } from "../feature-flags/backend/fixed-release-switches.test-utils";
import { makeAvatarRpcHandlers } from "./avatar-rpc-handlers";
import { CurrentCustomerAccount } from "./backend/current-customer-account";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "./backend/customer-account-sections";
import { CustomerAuthentication } from "./backend/customer-authentication.service";
import { CustomerAvatarSettings } from "./backend/customer-avatar-storage";

const accountId = Schema.decodeSync(customerAccountIdSchema)("account-1");
const session = {
  accountId,
  email: testEmailAddress("avatar-rpc"),
  deletionRequested: false,
  displayName: null,
  accountCreatedAt: Temporal.Instant.from("2026-01-01T00:00:00Z"),
  accountUpdatedAt: Temporal.Instant.from("2026-01-01T00:00:00Z"),
};
const namespace = "avatars/production";
const stagingFolder = `${namespace}-staging/${accountId}`;
const token = "0b6c3f7e-2a59-4c1e-9d6b-1f0a4e3c2b10";

const asset = (overrides: Partial<CloudinaryAsset> = {}): CloudinaryAsset => ({
  public_id: Schema.decodeSync(
    Schema.NonEmptyString.pipe(Schema.brand("CloudinaryPublicId"))
  )(`${stagingFolder}/${token}`),
  asset_id: "staged-asset",
  secure_url: "https://res.cloudinary.invalid/image/upload/v7/a.webp",
  url: "http://res.cloudinary.invalid/image/upload/v7/a.webp",
  width: 512,
  height: 384,
  format: "webp",
  resource_type: "image",
  version: 7,
  created_at: "2026-01-01T00:00:00Z",
  ...overrides,
});

type Calls = { readonly operations: Array<string>; locked: number };

const cloudinaryFake = (
  calls: Calls,
  staged: Effect.Effect<CloudinaryAsset, CloudinarySearchError>
) =>
  Layer.mock(CloudinaryService, {
    signImageUpload: (input) => {
      calls.operations.push(`sign ${input.folder}/${input.publicId}`);
      return Effect.succeed({
        url: "https://api.cloudinary.invalid/v1_1/demo/image/upload",
        fields: {
          folder: input.folder,
          public_id: input.publicId,
          transformation: input.transformation,
          format: input.fallbackFormat,
          allowed_formats: input.allowedFormats.join(","),
          signature: "synthetic-signature",
        },
      });
    },
    getByPublicId: (publicId) => {
      calls.operations.push(`get ${publicId}`);
      return staged;
    },
    renameAsset: (from, to) => {
      calls.operations.push(`rename ${from} ${to}`);
      return Effect.succeed(asset({ public_id: to }));
    },
    destroyAsset: (publicId) => {
      calls.operations.push(`destroy ${publicId}`);
      return Effect.succeed("destroyed" as const);
    },
    deleteResourcesByPublicIdPrefix: (prefix) => {
      calls.operations.push(`delete-prefix ${prefix}`);
      return Effect.void;
    },
  });

const dependencies = (
  calls: Calls,
  options: {
    readonly signedIn?: boolean;
    readonly namespace?: Option.Option<string>;
    readonly staged?: Effect.Effect<CloudinaryAsset, CloudinarySearchError>;
  } = {}
) =>
  Layer.mergeAll(
    cloudinaryFake(calls, options.staged ?? Effect.succeed(asset())),
    Layer.succeed(CustomerAvatarSettings, {
      namespace: options.namespace ?? Option.some(namespace),
    }),
    Layer.mock(CustomerAuthentication, {
      currentUser: Effect.succeed(options.signedIn === false ? null : session),
    }),
    Layer.mock(CurrentCustomerAccount, {
      resolve: Effect.succeed({
        kind: "linked",
        account: {
          accountId,
          dotyposCustomerId: Schema.decodeSync(DotyposCustomerIdSchema)("42"),
        },
        autoLinked: false,
        session,
        reviewMarker: "absent",
      } as const),
    }),
    Layer.mock(CustomerAccountSections, {
      withActiveAccount: (id, section) => {
        expect(id).toBe(accountId);
        calls.locked += 1;
        return Effect.provideService(section, HeldCustomerAccount, {
          accountId,
          email: session.email,
        });
      },
    })
  );

const avatarClient = RpcTest.makeClient(AvatarRpcs);

const run = <A, E>(
  calls: Calls,
  {
    released = () => true,
    ...options
  }: Parameters<typeof dependencies>[1] & {
    readonly released?: () => boolean;
  },
  use: (client: Effect.Success<typeof avatarClient>) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    avatarClient.pipe(
      Effect.flatMap(use),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          makeAvatarRpcHandlers(dependencies(calls, options)).pipe(
            Layer.provide([
              releasedWhile((key) => key === "account_avatars" && released()),
              // The release audience reads it only for a signed-in caller.
              unusedWorkspaceDatabase,
              ordinaryHostStatement,
            ])
          ),
          CallerContextLive,
          Layer.succeed(RequireCustomer, (effect) =>
            Effect.provideService(effect, CurrentCustomerSession, {
              accountId: Schema.decodeSync(CustomerAccountId)(accountId),
              email: session.email,
              locale: null,
            })
          ),
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        )
      )
    )
  );

const newCalls = (): Calls => ({ operations: [], locked: 0 });

describe("Avatar.prepareUpload", () => {
  test("signs a converted upload into the account's own staging folder", async () => {
    const calls = newCalls();
    const ticket = await run(calls, {}, (client) =>
      client["Avatar.prepareUpload"]({})
    );
    expect(ticket.token).toMatch(/^[0-9a-f-]{36}$/);
    expect(ticket.fields).toMatchObject({
      folder: stagingFolder,
      public_id: ticket.token,
      transformation: "c_limit,w_512,h_512",
      format: "webp",
      allowed_formats: "webp",
    });
    expect(calls.operations).toEqual([`sign ${stagingFolder}/${ticket.token}`]);
    expect(calls.locked).toBe(1);
  });

  test("refuses a withheld release before any media work", async () => {
    const calls = newCalls();
    const failure = await run(calls, { released: () => false }, (client) =>
      Effect.flip(client["Avatar.prepareUpload"]({}))
    );
    expect(failure).toMatchObject({
      _tag: "AvatarUnavailable",
      reason: "withheld",
    });
    expect(calls.operations).toEqual([]);
  });

  test("refuses the next call once the release is turned off", async () => {
    const calls = newCalls();
    let open = true;
    const failure = await run(calls, { released: () => open }, (client) =>
      Effect.gen(function* () {
        yield* client["Avatar.prepareUpload"]({});
        open = false;
        return yield* Effect.flip(client["Avatar.prepareUpload"]({}));
      })
    );
    expect(failure).toMatchObject({ reason: "withheld" });
    expect(calls.operations).toHaveLength(1);
  });

  test("refuses a signed-out session as the account sections do", async () => {
    const calls = newCalls();
    const failure = await run(calls, { signedIn: false }, (client) =>
      Effect.flip(client["Avatar.prepareUpload"]({}))
    );
    expect(failure).toMatchObject({
      _tag: "AccountAccessRefused",
      reason: "unauthenticated",
    });
  });

  test("fails closed without a deployment namespace", async () => {
    const calls = newCalls();
    const failure = await run(calls, { namespace: Option.none() }, (client) =>
      Effect.flip(client["Avatar.prepareUpload"]({}))
    );
    expect(failure).toMatchObject({
      _tag: "AvatarUnavailable",
      reason: "namespace",
    });
    expect(calls.operations).toEqual([]);
  });
});

describe("Avatar.commitUpload", () => {
  test("promotes the account's converted upload onto the live avatar", async () => {
    const calls = newCalls();
    const { result, invalidated } = await run(calls, {}, (client) =>
      client["Avatar.commitUpload"]({ token })
    );
    expect(result).toMatchObject({
      status: "uploaded",
      avatar: { version: 7 },
    });
    expect(invalidated).toEqual([]);
    expect(calls.operations).toEqual([
      `get ${stagingFolder}/${token}`,
      `rename ${stagingFolder}/${token} ${namespace}/${accountId}`,
    ]);
    expect(calls.locked).toBe(1);
  });

  test("never reaches outside the account's staging folder", async () => {
    const calls = newCalls();
    const { result } = await run(calls, {}, (client) =>
      client["Avatar.commitUpload"]({
        token: "../other-account/0b6c3f7e",
      })
    );
    expect(result).toEqual({ status: "rejected", reason: "file-missing" });
    expect(calls.operations).toEqual([]);
  });

  test.each([
    [{ format: "png" }, "unsupported-format"],
    [{ width: 2048 }, "image-dimensions-too-large"],
  ] as const)(
    "destroys and refuses an unconverted upload %o",
    async (overrides, reason) => {
      const calls = newCalls();
      const { result } = await run(
        calls,
        { staged: Effect.succeed(asset(overrides)) },
        (client) => client["Avatar.commitUpload"]({ token })
      );
      expect(result).toEqual({ status: "rejected", reason });
      expect(calls.operations).toEqual([
        `get ${stagingFolder}/${token}`,
        `destroy ${stagingFolder}/${token}`,
      ]);
    }
  );

  test("reports a missing upload as rejected and a provider failure as retryable", async () => {
    const missing = await run(
      newCalls(),
      {
        staged: Effect.fail(
          new CloudinarySearchError({
            message: "missing",
            expression: "public_id",
            httpCode: 404,
          })
        ),
      },
      (client) => client["Avatar.commitUpload"]({ token })
    );
    expect(missing.result).toEqual({
      status: "rejected",
      reason: "file-missing",
    });
    const outage = await run(
      newCalls(),
      {
        staged: Effect.fail(
          new CloudinarySearchError({
            message: "outage",
            expression: "public_id",
            httpCode: 503,
          })
        ),
      },
      (client) => client["Avatar.commitUpload"]({ token })
    );
    expect(outage.result).toEqual({ status: "retryable" });
  });
});

describe("Avatar.remove", () => {
  test("destroys the live avatar and the account's staging under the lock", async () => {
    const calls = newCalls();
    const { result, invalidated } = await run(calls, {}, (client) =>
      client["Avatar.remove"]({})
    );
    expect(result).toEqual({ status: "removed" });
    expect(invalidated).toEqual([]);
    expect(calls.operations).toEqual([
      `destroy ${namespace}/${accountId}`,
      `delete-prefix ${stagingFolder}/`,
    ]);
    expect(calls.locked).toBe(1);
  });
});
