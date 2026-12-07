import { expect, test } from "bun:test";
import { layerCallerContextClient } from "@deskohub/workspace-rpc";
import { GalleryRpcs } from "@deskohub/workspace-rpc/gallery";
import { ConfigProvider, Effect, Layer, Logger, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { WorkspaceSessionAuthority } from "../account/auth/rpc-session";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { GalleryRpcHandlers } from "./gallery-rpc-handlers";

test("logs why the gallery is unavailable when the media account is not configured", async () => {
  const warnings: { message: unknown; causes: number }[] = [];
  const result = await Effect.runPromise(
    RpcTest.makeClient(GalleryRpcs, { flatten: true }).pipe(
      Effect.flatMap((client) =>
        Effect.result(
          client("Gallery.images", {
            expression: [["gallery"]],
            options: {},
          })
        )
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          GalleryRpcHandlers,
          CallerContextLive.pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(WorkspaceSessionAuthority, {
                  getSession: async () => null,
                }),
                Layer.mock(ReviewAccounts)({
                  isReviewAccount: () => Effect.succeed(false),
                })
              )
            )
          ),
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          }),
          Logger.layer([
            Logger.make(({ logLevel, message, cause }) => {
              if (logLevel === "Warn") {
                warnings.push({ message, causes: cause.reasons.length });
              }
            }),
          ])
        )
      ),
      // Credentials without the cloud name, as production ran before #1861.
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          CLOUDINARY_API_KEY: "synthetic-key",
          CLOUDINARY_API_SECRET: "synthetic-secret",
        })
      )
    )
  );

  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "GalleryUnavailable" },
  });
  expect(warnings).toEqual([
    { message: ["Gallery images unavailable"], causes: 1 },
  ]);
});
