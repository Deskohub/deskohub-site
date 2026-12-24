import { AdministrationLink } from "@/features/administration/admin-link";
import { administrationHref } from "@/features/administration/administration-href";
import { formatAdministrationDateTime } from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import { AdministrationAlert } from "@/features/administration/notice";
import type { Locale } from "@/features/i18n";
import { isAdminPassViewsOpen } from "./pass-admin-access.server";
import { passChangeLabels } from "./pass-change-labels";
import { loadHeldPassChanges } from "./pass-page-data.server";

/**
 * Keeps pass changes that didn't finish in front of administrators until they
 * do. Renders nothing when none is held up.
 */
export async function PassChangeAttention({
  locale,
}: {
  readonly locale: Locale;
}) {
  const [{ total, changes }, canOpenPass] = await Promise.all([
    loadHeldPassChanges(),
    isAdminPassViewsOpen(),
  ]);
  if (total === 0) return null;

  return (
    <AdministrationAlert className="mb-6" status="error">
      <p className="font-semibold">
        {m.passesHeldChangesTitle({ count: total }, { locale })}
      </p>
      <p>{m.passesHeldChangesDescription({}, { locale })}</p>
      <ul className="mt-1">
        {changes.map(({ passId, product, change, requestedAt }) => {
          const label = m.passesHeldChangesItem(
            {
              product: (product === "unlimited"
                ? m.passesUnlimited
                : m.passesEntryPack)({}, { locale }),
              change: passChangeLabels[change]({}, { locale }),
              time: formatAdministrationDateTime(requestedAt, locale),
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
