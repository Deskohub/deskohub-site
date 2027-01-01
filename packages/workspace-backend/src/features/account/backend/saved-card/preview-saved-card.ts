import { type Context, Effect, Layer } from "effect";
import { previewHostConfiguration } from "../../../../shared/preview-host-configuration";
import { SavedCardError, type SavedCardService } from "./saved-card.service";

/**
 * Whether `services` belongs to an installed PR preview host. Either
 * `PreviewExternalProviders` or `PreviewTaskPublication` marks one, even
 * when its binding or installation settings are absent or invalid.
 */
export const isInstalledPreviewSavedCardHost = (
  services: Context.Context<never>
): boolean => previewHostConfiguration(services) !== undefined;

/**
 * Whether the current Effect context marks an installed PR preview host.
 * Installed previews are limited to mock checkout payments and have no Nexi
 * card vault.
 */
export const isInstalledPreviewSavedCardRuntime: Effect.Effect<boolean> =
  Effect.map(Effect.context<never>(), isInstalledPreviewSavedCardHost);

/** Typed unavailable failure when an installed preview refuses saved cards. */
export const previewSavedCardsUnavailable = () =>
  new SavedCardError({
    code: "unavailable",
    cause: "preview_saved_cards_unavailable",
  });

/**
 * Prevents an installed PR preview from constructing the ordinary
 * Nexi-backed `SavedCardService`, whether the preview marker was present
 * when the outer layer built or when `SavedCardService` is built.
 */
export const withPreviewDisabledSavedCards = <E, R>(
  ordinary: Layer.Layer<SavedCardService, E, R>,
  installedAtBuild = false
): Layer.Layer<SavedCardService, E | SavedCardError, R> =>
  Layer.unwrap(
    Effect.flatMap(Effect.context<never>(), (services) =>
      installedAtBuild || isInstalledPreviewSavedCardHost(services)
        ? Effect.fail(previewSavedCardsUnavailable())
        : Effect.succeed(ordinary)
    )
  );
