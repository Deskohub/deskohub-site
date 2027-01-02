import {
  type InMemoryReferralCookie,
  makeRememberedReferral,
  type ReferralCodeJar,
  RememberedReferralError,
  RememberedReferral as RememberedReferralService,
} from "@deskohub/workspace-backend/features/referrals/remembered-referral.service";
import { catchRecoverableCause } from "@deskohub/workspace-backend/shared/recoverable-cause";
import { Effect, Layer } from "effect";
import { getRequestCookies } from "@/shared/backend/utils/request-cookies";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import {
  clearReferralCodeCookie,
  referralCodeCookieName,
  setReferralCodeCookie,
} from "./referral-code-cookie";

export type { InMemoryReferralCookie } from "@deskohub/workspace-backend/features/referrals/remembered-referral.service";

export class RememberedReferral extends RememberedReferralService {
  static override fromClient = (code: string | undefined) =>
    RememberedReferralService.fromClient(code, catchRecoverableCause);

  static override inMemory = (
    cookie: InMemoryReferralCookie,
    options?: { readonly writable?: boolean }
  ) =>
    RememberedReferralService.inMemory(cookie, options, catchRecoverableCause);

  /** The site's browser cookie (`referral-code-cookie.ts`). */
  static Cookies = Layer.effect(
    this,
    makeRememberedReferral(nextCookieJar(), catchRecoverableCause)
  );

  /** The site's browser cookie itself, for a backend that reads it remotely. */
  static browserCookie = nextCookieJar();

  /** The browser owns storage while remote checkout evaluates settlement. */
  static browserCode = RememberedReferralService.codeFromStorage(
    nextCookieJar(),
    catchRecoverableCause
  );

  /** Remembers a code remote checkout accepted in the site's browser cookie. */
  static rememberInBrowser = RememberedReferralService.rememberInStorage(
    nextCookieJar()
  );
}

function nextCookieJar(): ReferralCodeJar {
  const writeCookie = (
    write: (
      jar: Parameters<typeof setReferralCodeCookie>[0],
      secure: boolean
    ) => unknown
  ) =>
    Effect.all([getRequestCookies, currentRequestHeaders]).pipe(
      Effect.mapError((cause) => new RememberedReferralError({ cause })),
      Effect.flatMap(([jar, headers]) =>
        Effect.try({
          try: () => {
            write(jar, headers.get("x-forwarded-proto") !== "http");
          },
          catch: (cause) => new RememberedReferralError({ cause }),
        })
      )
    );

  return {
    read: getRequestCookies.pipe(
      Effect.map((jar) => jar.get(referralCodeCookieName)?.value),
      Effect.mapError((cause) => new RememberedReferralError({ cause }))
    ),
    write: (code) =>
      writeCookie((jar, secure) => setReferralCodeCookie(jar, code, secure)),
    clear: writeCookie(clearReferralCodeCookie),
  };
}
