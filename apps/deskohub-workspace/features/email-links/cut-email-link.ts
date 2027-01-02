import { Record } from "effect";
import type { EmailLinkKind } from "./email-link-kind";
import {
  opensEmailLinkAsPage,
  redirectToBrokenEmailLinkPage,
  resolveEmailLinkLocale,
} from "./email-link-problem-response";

/** The API addresses our emails link to. */
export const emailLinkApiPaths = {
  "sign-in": "/api/auth/magic-link/verify",
  "email-settings": "/api/email-campaigns/unsubscribe",
} as const satisfies Partial<Record<EmailLinkKind, `/api/${string}`>>;

/**
 * The page about a broken link, for a person whose address is only the start
 * of one of `emailLinkApiPaths`. A start they share counts as a sign-in link,
 * the more common of the two. `undefined` for any other request.
 */
export const answerCutEmailLink = (request: Request) => {
  const { pathname } = new URL(request.url);
  const kind = Record.keys(emailLinkApiPaths).find(
    (linkKind) =>
      pathname !== emailLinkApiPaths[linkKind] &&
      emailLinkApiPaths[linkKind].startsWith(pathname)
  );
  return kind !== undefined && opensEmailLinkAsPage(request)
    ? redirectToBrokenEmailLinkPage(
        request,
        resolveEmailLinkLocale(request),
        kind
      )
    : undefined;
};
