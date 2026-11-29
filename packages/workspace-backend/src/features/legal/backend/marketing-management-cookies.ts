import { Context, Data, Effect, Layer, Ref } from "effect";
import type { MarketingManagementCookies as MarketingManagementCookieValues } from "./marketing-preferences-authority";

export class MarketingManagementCookiesUnavailable extends Data.TaggedError(
  "MarketingManagementCookiesUnavailable"
) {}

/** A management session credential and the instant it stops being valid. */
export type MarketingManagementSessionCookie = {
  readonly token: string;
  readonly expiresAt: Date;
};

/**
 * A change to the browser's management cookies, in the order the operation
 * made it, for the edge that owns the browser's cookies to apply.
 */
export type MarketingManagementCookieWrite =
  | ({ readonly kind: "session" } & MarketingManagementSessionCookie)
  | { readonly kind: "clear" };

interface IMarketingManagementCookies {
  readonly read: Effect.Effect<
    MarketingManagementCookieValues,
    MarketingManagementCookiesUnavailable
  >;
  readonly setPending: (
    rawToken: string
  ) => Effect.Effect<void, MarketingManagementCookiesUnavailable>;
  readonly setSession: (
    session: MarketingManagementSessionCookie
  ) => Effect.Effect<void, MarketingManagementCookiesUnavailable>;
  readonly clear: Effect.Effect<void, MarketingManagementCookiesUnavailable>;
}

/**
 * The e-mail-link management credentials a request presents, and where the
 * operation's changes to them go.
 */
export class MarketingManagementCookies extends Context.Service<
  MarketingManagementCookies,
  IMarketingManagementCookies
>()("@deskohub-workspace/legal/MarketingManagementCookies") {
  /**
   * A client that holds no management credentials, such as the native app
   * through the customer HTTP API, so marketing preferences always resolve
   * the signed-in account's authority and never a browser's e-mail link.
   * Clearing has nothing to remove; installing a pending link or a session
   * is refused, so a single-use credential is never silently dropped.
   */
  static none = Layer.succeed(this, {
    read: Effect.succeed({ pending: undefined, session: undefined }),
    setPending: () => Effect.fail(new MarketingManagementCookiesUnavailable()),
    setSession: () => Effect.fail(new MarketingManagementCookiesUnavailable()),
    clear: Effect.void,
  });

  /**
   * The credentials a remote caller presented, with every change recorded
   * for the caller to apply to the browser rather than written here. Reads
   * see the changes already recorded. A pending link is only ever installed
   * by the edge's access route, so installing one here is refused.
   */
  static presented = Effect.fnUntraced(function* (
    presented: MarketingManagementCookieValues
  ) {
    const values = yield* Ref.make(presented);
    const writes = yield* Ref.make<
      ReadonlyArray<MarketingManagementCookieWrite>
    >([]);
    const record = (
      write: MarketingManagementCookieWrite,
      next: MarketingManagementCookieValues
    ) =>
      Effect.andThen(
        Ref.update(writes, (recorded) => [...recorded, write]),
        Ref.set(values, next)
      );
    const cookies: IMarketingManagementCookies = {
      read: Ref.get(values),
      setPending: () =>
        Effect.fail(new MarketingManagementCookiesUnavailable()),
      setSession: (session) =>
        record(
          { kind: "session", ...session },
          { pending: undefined, session: session.token }
        ),
      clear: record(
        { kind: "clear" },
        { pending: undefined, session: undefined }
      ),
    };
    return {
      layer: Layer.succeed(MarketingManagementCookies, cookies),
      writes: Ref.get(writes),
    };
  });
}
