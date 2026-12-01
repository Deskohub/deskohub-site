import { expect, test } from "bun:test";
import { ConfigProvider, Duration, Effect, Option } from "effect";
import { PostHogPersonPrivacyConfig } from "./posthog-person-privacy.config";

const privacyEnvironment = {
  POSTHOG_API_HOST: "https://posthog.test.invalid",
  POSTHOG_PERSON_PRIVACY_API_KEY: "person-privacy-key",
  POSTHOG_PROJECT_ID: "12345",
  VERCEL_ENV: "preview",
};

const readPersons = (env: Record<string, string>) =>
  Effect.runPromise(
    Effect.service(PostHogPersonPrivacyConfig).pipe(
      Effect.map(({ persons }) => persons),
      Effect.provide(PostHogPersonPrivacyConfig.Default),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({ env })
      )
    )
  );

test("person deletion uses the stage the host sets over Vercel's", async () => {
  const persons = await readPersons({
    ...privacyEnvironment,
    WORKSPACE_DEPLOYMENT_STAGE: "production",
  });

  expect(
    Option.map(persons, ({ attemptTimeout }) =>
      Duration.toMillis(attemptTimeout)
    )
  ).toEqual(Option.some(5000));
});

test("an empty person privacy key leaves person deletion off", async () => {
  const persons = await readPersons({
    ...privacyEnvironment,
    POSTHOG_PERSON_PRIVACY_API_KEY: "",
  });

  expect(Option.isNone(persons)).toBe(true);
});
