import {
  AlgoPinSchema,
  IgloohomePinIdSchema,
  IgloohomeRuntimeConfig,
  IgloohomeRuntimeConfigSchema,
  IgloohomeService,
} from "@deskohub/igloohome";
import { Config, Effect, Layer, Redacted, Schema } from "effect";
import { onPreviewCustomerApi } from "./preview-external-providers";
import { previewHostConfiguration } from "./preview-host-configuration";

const decodeFixturePin = Schema.decodeUnknownSync(AlgoPinSchema);
const decodeFixturePinId = Schema.decodeUnknownSync(IgloohomePinIdSchema);

export const FixtureIgloohome = Layer.succeed(IgloohomeService, {
  issueHourlyAlgoPin: ({ accessName }) =>
    Effect.succeed({
      pin: decodeFixturePin("1111111"),
      pinId: decodeFixturePinId(`fixture-${accessName}`),
    }),
});

const IgloohomeConfiguration = Layer.effect(
  IgloohomeRuntimeConfig,
  Effect.gen(function* () {
    const config = yield* Config.all({
      apiUrl: Config.String("IGLOOHOME_API_URL").pipe(
        Config.withDefault("https://api.igloodeveloper.co/igloohome")
      ),
      authUrl: Config.String("IGLOOHOME_AUTH_URL").pipe(
        Config.withDefault("https://auth.igloohome.co")
      ),
      clientId: Config.String("IGLOOHOME_CLIENT_ID"),
      clientSecret: Config.Redacted("IGLOOHOME_CLIENT_SECRET"),
      apiTimeout: Config.Int("IGLOOHOME_API_TIMEOUT").pipe(
        Config.withDefault(10_000)
      ),
    });
    return yield* Schema.decodeEffect(IgloohomeRuntimeConfigSchema)({
      ...config,
      clientSecret: Redacted.value(config.clientSecret),
    });
  })
);

const ordinaryIgloohome = Layer.unwrap(
  Config.schema(
    Schema.Literals(["sandbox", "preview", "production"]),
    "WORKSPACE_DEPLOYMENT_STAGE"
  ).pipe(
    Effect.map((stage) =>
      stage === "production"
        ? IgloohomeService.Live.pipe(Layer.provide(IgloohomeConfiguration))
        : FixtureIgloohome
    )
  )
);

// An installed API can use only its simulated lock, including when a
// misconfigured host could also see the production credentials.
export const ContainerIgloohome = Layer.unwrap(
  Effect.gen(function* () {
    if (!previewHostConfiguration(yield* Effect.context<never>())) {
      return ordinaryIgloohome;
    }
    return yield* onPreviewCustomerApi(Effect.succeed(FixtureIgloohome));
  })
);
