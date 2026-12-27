import { Match, Option, Schema } from "effect";
import { connection } from "next/server";
import { runWithRequestLocale } from "@/features/i18n/server/request-locale";
import type { ReservationAccessViewModel } from "@/features/reservation/backend/reservation-access.service";
import { ReservationAccessPage } from "@/features/reservation/components/reservation-access-page";
import {
  getSearchParamsDecoder,
  type SearchParamsRecord,
} from "@/shared/utils";

type ReservationAccessPreviewPageProps = {
  searchParams: Promise<SearchParamsRecord>;
};

const decodePreviewSearchParams = getSearchParamsDecoder(
  Schema.Struct({
    state: Schema.optional(
      Schema.Literals(["available", "upcoming", "unavailable", "reopen-link"])
    ),
  })
);

const getPreviewAccess = Match.type<
  "available" | "upcoming" | "unavailable" | "reopen-link"
>().pipe(
  Match.when(
    "available",
    (): ReservationAccessViewModel => ({
      state: "available",
      code: "24681357",
      accessStartsAt: Temporal.Instant.from("2026-08-13T08:00:00Z"),
      accessEndsAt: Temporal.Instant.from("2026-08-13T16:00:00Z"),
      viewer: "customer",
    })
  ),
  Match.when(
    "upcoming",
    (): ReservationAccessViewModel => ({
      state: "upcoming",
      codeShownFrom: Temporal.Instant.from("2099-08-12T22:00:00Z"),
      accessStartsAt: Temporal.Instant.from("2099-08-13T08:00:00Z"),
      accessEndsAt: Temporal.Instant.from("2099-08-13T16:00:00Z"),
      viewer: "customer",
    })
  ),
  Match.when(
    "unavailable",
    (): ReservationAccessViewModel => ({
      state: "unavailable",
      reason: "reservation-state",
    })
  ),
  Match.when(
    "reopen-link",
    (): ReservationAccessViewModel => ({
      state: "invalid_link",
      reopenLink: true,
    })
  ),
  Match.exhaustive
);

export default async function ReservationAccessPreviewPage({
  searchParams,
}: ReservationAccessPreviewPageProps) {
  await connection();
  const { state } = Option.getOrElse(
    decodePreviewSearchParams(await searchParams),
    () => ({ state: undefined })
  );

  return runWithRequestLocale((locale) => (
    <ReservationAccessPage
      access={getPreviewAccess(state ?? "available")}
      locale={locale}
      orderId="reservation-access-preview"
    />
  ));
}
