import { staffBackfillCommands } from "@deskohub/workspace-ports";
import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";

type StaffBackfillKind = "product-details" | "legacy-administrator";

export function StaffBackfillGuidance({
  kind,
  locale,
  expanded = false,
}: {
  readonly kind: StaffBackfillKind;
  readonly locale: Locale;
  readonly expanded?: boolean;
}) {
  const productDetails = kind === "product-details";
  const title = productDetails
    ? m.staffBackfillProductTitle({}, { locale })
    : m.staffBackfillLegacyTitle({}, { locale });
  const description = productDetails
    ? m.staffBackfillProductDescription({}, { locale })
    : m.staffBackfillLegacyDescription({}, { locale });
  const commands = productDetails
    ? staffBackfillCommands.reservationProductDetails
    : staffBackfillCommands.legacyAdministrator;

  return (
    <details
      className="max-w-3xl rounded-xl border border-navy-blue/10 bg-white p-5 sm:p-6"
      open={expanded}
    >
      <summary className="cursor-pointer text-lg font-semibold">
        {title}
      </summary>
      <div className="pt-4">
        <p className="mb-4 text-sm leading-6 text-navy-blue/62">
          {description}
        </p>
        <ol className="list-decimal space-y-4 pl-5 text-sm leading-6">
          <li>
            <p>{m.staffBackfillDryRun({}, { locale })}</p>
            <pre className="mt-2 overflow-x-auto rounded-md bg-navy-blue/5 p-3 text-xs">
              <code>{commands.dryRun}</code>
            </pre>
          </li>
          <li>
            <p>{m.staffBackfillApply({}, { locale })}</p>
            <pre className="mt-2 overflow-x-auto rounded-md bg-navy-blue/5 p-3 text-xs">
              <code>{commands.apply}</code>
            </pre>
          </li>
        </ol>
        <p className="mt-4 text-sm leading-6 text-navy-blue/62">
          {m.staffBackfillConfirmation({}, { locale })}
        </p>
      </div>
    </details>
  );
}
