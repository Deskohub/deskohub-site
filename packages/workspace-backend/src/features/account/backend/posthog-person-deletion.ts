import {
  type PostHogPersonDeletion,
  PostHogPersonsConfig,
  PostHogPersonsService,
} from "@deskohub/analytics-posthog/persons";
import { Effect, Layer, Match, Option } from "effect";
import { PostHogPersonPrivacyConfig } from "../../../shared/backend/config/posthog-person-privacy.config";

/** PostHog's persons API; none without a person privacy key and project. */
export const configuredPostHogPersons = Effect.flatMap(
  PostHogPersonPrivacyConfig,
  ({ persons }) =>
    Option.match(persons, {
      onNone: () => Effect.succeedNone,
      onSome: (config) =>
        Effect.asSome(PostHogPersonsService).pipe(
          Effect.provide(
            PostHogPersonsService.Default.pipe(
              Layer.provide(PostHogPersonsConfig.from(config))
            )
          )
        ),
    })
);

/** Logs what became of the person, without naming the account. */
export const logPersonDeletion = Match.type<PostHogPersonDeletion>().pipe(
  Match.when("deleted", () =>
    Effect.logInfo("PostHog person anonymised; its events are kept.", {
      code: "posthog_person_anonymised",
    })
  ),
  Match.when("absent", () =>
    Effect.logInfo("PostHog person anonymisation found no person.", {
      code: "posthog_person_anonymisation_absent",
    })
  ),
  Match.when("skipped", () =>
    Effect.logInfo(
      "PostHog person anonymisation skipped: the account no longer withdraws analytics consent.",
      { code: "posthog_person_anonymisation_skipped" }
    )
  ),
  Match.exhaustive
);
