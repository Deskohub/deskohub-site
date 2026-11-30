import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  CloudinaryService,
  makeCloudinaryRuntimeConfigLayer,
} from "@deskohub/cloudinary/runtime";
import { ConfigProvider, Effect, Exit, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  CampaignImageService,
  campaignImageStage,
  campaignImageTransformation,
} from "./campaign-image.service";

const apiSecret = "synthetic-api-secret";

const cloudinary = CloudinaryService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      makeCloudinaryRuntimeConfigLayer({
        cloudName: "synthetic-cloud",
        apiKey: "synthetic-api-key",
        apiSecret,
      }),
      FetchHttpClient.layer
    )
  )
);

const authorizeUpload = () =>
  Effect.runPromise(
    CampaignImageService.use((images) => images.authorizeUpload).pipe(
      Effect.provide(
        CampaignImageService.layerFor("preview").pipe(Layer.provide(cloudinary))
      )
    )
  );

const stageFrom = (environment: Readonly<Record<string, string>>) =>
  Effect.runSyncExit(
    campaignImageStage.pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown(environment))
      )
    )
  );

/** Cloudinary's signature: the sorted fields, then the secret, as SHA-1. */
const expectedSignature = (signed: Readonly<Record<string, string>>) =>
  createHash("sha1")
    .update(
      Object.keys(signed)
        .sort()
        .map((name) => `${name}=${signed[name]}`)
        .join("&") + apiSecret
    )
    .digest("hex");

describe("CampaignImageService.authorizeUpload", () => {
  test("signs the stage's campaign folder, a fresh public ID and the transformation", async () => {
    const { url, fields, publicId } = await authorizeUpload();
    const { api_key, signature, ...signed } = fields;

    expect(url).toBe(
      "https://api.cloudinary.com/v1_1/synthetic-cloud/image/upload"
    );
    expect(api_key).toBe("synthetic-api-key");
    expect(signed).toEqual({
      allowed_formats: "gif,jpg,png",
      folder: "email-campaigns/preview",
      format: "png",
      overwrite: "false",
      public_id: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      ),
      timestamp: expect.stringMatching(/^\d+$/),
      transformation: campaignImageTransformation,
    });
    expect(signature).toBe(expectedSignature(signed));
    expect(publicId).toBe(`${signed.folder}/${signed.public_id}`);
  });

  test("stores images at most twice the body column wide, upright and without metadata", () => {
    expect(campaignImageTransformation).toBe(
      "c_limit,fl_force_strip.lossy,q_85,w_1068"
    );
  });

  test("gives every upload its own public ID", async () => {
    const [first, second] = await Promise.all([
      authorizeUpload(),
      authorizeUpload(),
    ]);

    expect(first.publicId).not.toBe(second.publicId);
  });
});

describe("campaignImageStage", () => {
  test("prefers the host's deployment stage over Vercel's", () => {
    expect(
      stageFrom({
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        VERCEL_ENV: "preview",
      })
    ).toEqual(Exit.succeed("production"));
  });

  test.each(["production", "preview", "development"])(
    "keeps Vercel's %s stage where the host sets none",
    (stage) => {
      expect(stageFrom({ VERCEL_ENV: stage })).toEqual(Exit.succeed(stage));
    }
  );

  test.each<Readonly<Record<string, string>>>([
    { WORKSPACE_DEPLOYMENT_STAGE: "sandbox" },
    {},
  ])("refuses a stage no environment reads images from", (environment) => {
    expect(Exit.isFailure(stageFrom(environment))).toBe(true);
  });
});
