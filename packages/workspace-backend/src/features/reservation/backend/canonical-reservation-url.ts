import {
  type SupportedLocale as Locale,
  supportedLocales as locales,
} from "@deskohub/i18n/locale-registry";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  reservationAccessPath,
  reservationInvoicePath,
  reservationStatusPath,
} from "@deskohub/workspace-domain/features/reservation/routes";
import { Option, Schema } from "effect";

const vercelPreviewProtectionQueryParams = [
  "x-vercel-protection-bypass",
  "x-vercel-set-bypass-cookie",
] as const;
const reservationStatusQueryParams = new Set([
  "outcome",
  ...vercelPreviewProtectionQueryParams,
]);
const reservationAccessQueryParams = new Set(
  vercelPreviewProtectionQueryParams
);

const hasValidCanonicalReservationSearchParams = (
  url: URL,
  allowedSearchParams: ReadonlySet<string>
) => {
  const searchParamCounts = new Map<string, number>();
  for (const [key] of url.searchParams) {
    if (!allowedSearchParams.has(key)) return false;
    searchParamCounts.set(key, (searchParamCounts.get(key) ?? 0) + 1);
  }
  if ([...searchParamCounts.values()].some((count) => count > 1)) {
    return false;
  }

  const setBypassCookie = url.searchParams.get("x-vercel-set-bypass-cookie");
  return setBypassCookie === null || setBypassCookie === "true";
};

/**
 * A same-origin relative URL without a fragment, resolved against a
 * placeholder origin; anything else isn't canonical.
 */
const parseCanonicalRelativeUrl = (value: string) => {
  if (!value.startsWith("/") || value.startsWith("//")) return undefined;

  const url = URL.parse(value, "https://deskohub.local");
  return url && !url.hash ? url : undefined;
};

/**
 * The raw locale and decoded reservation id of a
 * `/{locale}{routePath}/{orderId}` path, or nothing when the path has another
 * shape or an empty or slash-encoded segment.
 */
const readReservationPathSegments = (url: URL, routePath: string) => {
  const path = url.pathname.split("/");
  if (
    path.length !== 5 ||
    path[0] !== "" ||
    path.slice(2, 4).join("/") !== routePath.slice(1)
  ) {
    return undefined;
  }

  const pathLocale = path[1];
  const pathOrderId = decodePathSegment(path[4]);
  return pathLocale && pathOrderId
    ? { locale: pathLocale, orderId: pathOrderId }
    : undefined;
};

const decodeReservationStatusPathSegments = Schema.decodeUnknownOption(
  Schema.Struct({
    locale: Schema.Literals(locales),
    orderId: workspaceReservationIdSchema,
  })
);

const isCanonicalReservationStatusOutcome = (outcome: string | null) =>
  outcome === null || outcome === "success" || outcome === "cancelled";

export const parseCanonicalReservationStatusUrl = (
  value: string,
  locale: Locale
): WorkspaceReservationId | undefined => {
  const url = parseCanonicalRelativeUrl(value);
  if (!url) return undefined;

  const segments = readReservationPathSegments(url, reservationStatusPath);
  if (!segments) return undefined;

  const parsed = Option.getOrUndefined(
    decodeReservationStatusPathSegments(segments)
  );
  if (
    !parsed ||
    parsed.locale !== locale ||
    !hasValidCanonicalReservationSearchParams(
      url,
      reservationStatusQueryParams
    ) ||
    !isCanonicalReservationStatusOutcome(url.searchParams.get("outcome"))
  ) {
    return undefined;
  }

  return parsed.orderId;
};

const parseCanonicalProtectedReservationUrl = (
  value: string,
  locale: Locale,
  route: string
): WorkspaceReservationId | undefined => {
  const url = parseCanonicalRelativeUrl(value);
  if (
    !url ||
    !hasValidCanonicalReservationSearchParams(url, reservationAccessQueryParams)
  ) {
    return undefined;
  }

  const segments = readReservationPathSegments(url, route);
  if (!segments || segments.locale !== locale) return undefined;

  return Option.getOrUndefined(
    Schema.decodeOption(workspaceReservationIdSchema)(segments.orderId)
  );
};

export const parseCanonicalReservationAccessUrl = (
  value: string,
  locale: Locale
) =>
  parseCanonicalProtectedReservationUrl(value, locale, reservationAccessPath);

export const parseCanonicalReservationInvoiceUrl = (
  value: string,
  locale: Locale
) =>
  parseCanonicalProtectedReservationUrl(value, locale, reservationInvoicePath);

const decodeUriComponent = Option.liftThrowable(decodeURIComponent);

const decodePathSegment = (value: string | undefined) =>
  value
    ? decodeUriComponent(value).pipe(
        Option.filter((decoded) => !decoded.includes("/")),
        Option.getOrUndefined
      )
    : undefined;
