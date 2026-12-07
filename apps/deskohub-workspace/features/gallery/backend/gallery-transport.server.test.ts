import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { baseLocale } from "@deskohub/i18n/locale-registry";
import type { AnonymousCaller } from "@deskohub/workspace-rpc";
import { GalleryImagesRequest } from "@deskohub/workspace-rpc/gallery";
import { ConfigProvider, Effect, Schema } from "effect";

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
const local = mock(() => Effect.succeed([]));
const galleryImages = mock((_payload: typeof GalleryImagesRequest.Type) =>
  Effect.succeed([])
);
const remote = mock(
  (
    _caller: AnonymousCaller,
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    use: (client: {
      galleryImages: typeof galleryImages;
    }) => ReturnType<typeof galleryImages>
  ) => use({ galleryImages })
);

mock.module(
  "@deskohub/workspace-backend/features/gallery/gallery-images",
  () => ({
    readGalleryImages: local,
  })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));
const { readGalleryImagesWithTransport } = await import(
  "./gallery-transport.server"
);
const payload = Schema.decodeUnknownSync(GalleryImagesRequest)({
  expression: [["gallery"]],
  options: { maxResults: 80 },
});

test.each([
  { setting: undefined, expected: "local" },
  { setting: "local", expected: "local" },
  { setting: "rpc", expected: "rpc" },
])(
  "dispatches gallery reads to $expected for $setting",
  async ({ setting, expected }) => {
    local.mockClear();
    remote.mockClear();
    galleryImages.mockClear();
    const config = ConfigProvider.fromEnvRecord({
      VERCEL_ENV: "production",
      NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "cloud",
      CLOUDINARY_API_KEY: "api-key",
      CLOUDINARY_API_SECRET: "api-secret",
      ...(setting && { WORKSPACE_GALLERY_TRANSPORT: setting }),
    });

    await Effect.runPromise(
      readGalleryImagesWithTransport(payload).pipe(
        Effect.provide(ConfigProvider.layer(config))
      )
    );

    if (expected === "local") {
      expect(local).toHaveBeenCalledWith(payload);
      expect(remote).not.toHaveBeenCalled();
    } else {
      expect(local).not.toHaveBeenCalled();
      expect(remote).toHaveBeenCalledWith(
        expect.objectContaining({ locale: baseLocale }),
        undefined,
        expect.any(Function)
      );
      expect(remote.mock.calls[0]?.[0]).not.toHaveProperty("cookie");
      expect(galleryImages).toHaveBeenCalledWith(payload);
    }
  }
);
