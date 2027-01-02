import type { Locale } from "@/features/i18n";
import { cn } from "@/shared/utils";
import { m } from "./i18n";

const contactLinkClassName =
  "inline-flex min-h-11 items-center wrap-anywhere font-medium underline decoration-navy-blue/20 underline-offset-4 hover:decoration-navy-blue xl:min-h-0";

/** Writes to the customer's email address. */
export function CustomerEmailLink({ email }: { readonly email: string }) {
  return (
    <a
      className={contactLinkClassName}
      href={`mailto:${encodeURIComponent(email).replaceAll("%40", "@")}`}
    >
      {email}
    </a>
  );
}

/** Calls the customer's phone. */
export function CustomerPhoneLink({ phone }: { readonly phone: string }) {
  return (
    <a
      className={contactLinkClassName}
      href={`tel:${phone.replaceAll(/[^\d+]/g, "")}`}
    >
      {phone}
    </a>
  );
}

/** The customer's email and phone as links, or a note that neither is known. */
export function CustomerContactLinks({
  className,
  customer,
  locale,
}: {
  readonly className?: string;
  readonly customer: {
    readonly email: string | null;
    readonly phone: string | null;
  } | null;
  readonly locale: Locale;
}) {
  const { email = null, phone = null } = customer ?? {};
  return (
    <div className={cn("flex flex-wrap gap-x-5 text-sm", className)}>
      {email && <CustomerEmailLink email={email} />}
      {phone && <CustomerPhoneLink phone={phone} />}
      {!(email || phone) && (
        <p className="text-navy-blue/60">
          {m.administrationReservationNoContactDetails({}, { locale })}
        </p>
      )}
    </div>
  );
}
