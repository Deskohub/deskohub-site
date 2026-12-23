import type { AdministrationReservationListStatusFilter } from "@deskohub/workspace-admin-api";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { AdministrationLink as Link } from "./admin-link";
import { administrationHref } from "./administration-href";
import { m } from "./i18n";
import { AdministrationAlert } from "./notice";

/** How many reservations each work queue holds. */
export type ReservationAttentionCounts = {
  /** Everything staff have to act on, refunds included. */
  readonly attention: number;
  readonly refunds: number;
};

const queues = {
  needs_attention: {
    description: m.administrationReservationAttentionDescription,
    review: m.administrationReservationAttentionReview,
    title: m.administrationReservationAttentionTitle,
  },
  needs_refund: {
    description: m.administrationRefundAttentionDescription,
    review: m.administrationRefundAttentionReview,
    title: m.administrationRefundAttentionTitle,
  },
} as const;

/**
 * Keeps the reservations staff have to act on in front of them until they are
 * handled. Refunds have their own alert, so the other one shows only when
 * something else needs attention too. Neither shows above its own filtered
 * list.
 */
export async function ReservationAttention({
  counts,
  status,
}: {
  readonly counts: Promise<ReservationAttentionCounts>;
  /** The status the page's list is filtered by, if any. */
  readonly status?: AdministrationReservationListStatusFilter;
}) {
  const [{ attention, refunds }, locale] = await Promise.all([
    counts,
    getRequestLocale(),
  ]);
  const shown = [
    attention > refunds && { count: attention, queue: "needs_attention" },
    refunds > 0 && { count: refunds, queue: "needs_refund" },
  ] as const;

  return shown.map((alert) => {
    if (!alert || alert.queue === status) return null;
    const { description, review, title } = queues[alert.queue];
    return (
      <AdministrationAlert className="mb-6" key={alert.queue} status="error">
        <p className="font-semibold">
          {title({ count: alert.count }, { locale })}
        </p>
        <p>{description({}, { locale })}</p>
        <Link
          className="mt-1 inline-block font-semibold underline underline-offset-4"
          href={`${administrationHref(
            "/[locale]/admin/reservations"
          )}?status=${alert.queue}`}
        >
          {review({}, { locale })}
        </Link>
      </AdministrationAlert>
    );
  });
}
