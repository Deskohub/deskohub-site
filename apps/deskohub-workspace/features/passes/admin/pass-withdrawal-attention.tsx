import { AdministrationLink } from "@/features/administration/admin-link";
import { administrationHref } from "@/features/administration/administration-href";
import { formatAdministrationDateTime } from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import { AdministrationAlert } from "@/features/administration/notice";
import type { Locale } from "@/features/i18n";
import { isAdminPassViewsOpen } from "./pass-admin-access.server";
import { loadHeldPassWithdrawals } from "./pass-page-data.server";

/**
 * Keeps customers' pass withdrawals that didn't finish in front of
 * administrators until they do. Renders nothing when none is held up.
 */
export async function PassWithdrawalAttention({
  locale,
}: {
  readonly locale: Locale;
}) {
  const [{ total, withdrawals }, canOpenPass] = await Promise.all([
    loadHeldPassWithdrawals(),
    isAdminPassViewsOpen(),
  ]);
  if (total === 0) return null;

  return (
    <AdministrationAlert className="mb-6" status="error">
      <p className="font-semibold">
        {m.passesHeldWithdrawalsTitle({ count: total }, { locale })}
      </p>
      <p>{m.passesHeldWithdrawalsDescription({}, { locale })}</p>
      <ul className="mt-1">
        {withdrawals.map(({ passId, product, submittedAt }) => {
          const label = m.passesHeldWithdrawalsItem(
            {
              product: (product === "unlimited"
                ? m.passesUnlimited
                : m.passesEntryPack)({}, { locale }),
              time: formatAdministrationDateTime(submittedAt, locale),
            },
            { locale }
          );
          return (
            <li key={passId}>
              {canOpenPass ? (
                <AdministrationLink
                  className="font-semibold underline underline-offset-4"
                  href={administrationHref("/[locale]/admin/passes/[passId]", {
                    passId,
                  })}
                >
                  {label}
                </AdministrationLink>
              ) : (
                label
              )}
            </li>
          );
        })}
      </ul>
    </AdministrationAlert>
  );
}
