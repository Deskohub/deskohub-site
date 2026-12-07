import Interpolate from "@doist/react-interpolate";
import { Gift, KeyRound } from "lucide-react";
import type { AccountUnlimitedPass } from "@/features/account/account-unlimited-passes.server";
import { AccountUnlimitedAutoRenewalControls } from "@/features/account/components/account-unlimited-auto-renewal";
import { type Locale, m } from "@/features/i18n";
import { UnlimitedDayMeter } from "@/features/passes/components/unlimited-day-meter";
import { GuardedLink } from "@/shared/components/guarded-link";
import { Button } from "@/shared/components/ui/button";
import { StatusBadge } from "@/shared/components/ui/status-badge";
import { textLink } from "@/shared/components/ui/text-link";
import { formatCount } from "@/shared/utils/number";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";

type PassProps = {
  readonly pass: AccountUnlimitedPass;
  readonly locale: Locale;
};

function getPeriodStatus({ pass, locale }: PassProps) {
  switch (pass.status) {
    case "active":
      return m.unlimitedAccessDay(
        {
          day: formatCount(pass.day, locale),
          total: formatCount(pass.totalDays, locale),
        },
        { locale }
      );
    case "upcoming":
      return m.unlimitedAccessStarts({ date: pass.startsOn }, { locale });
    case "expired":
      return m.accountPassExpired({}, { locale });
    case "ended":
      return m.accountPassEnded({}, { locale });
  }
}

function UnlimitedDoorCodeLink({
  href,
  locale,
}: {
  readonly href: string;
  readonly locale: Locale;
}) {
  return (
    <Button asChild size="sm" wrap>
      <a href={href}>
        <KeyRound aria-hidden="true" className="size-4 shrink-0" />
        {m.unlimitedAccessTodayTitle({}, { locale })}
      </a>
    </Button>
  );
}

export function UnlimitedReservationItem({ pass, locale }: PassProps) {
  return (
    <li className="grid min-w-0 gap-x-5 gap-y-3 rounded-2xl border border-aquamarine-green/45 bg-aquamarine-green/8 p-4 @2xl:grid-cols-[10rem_minmax(0,1fr)_auto] @2xl:items-center">
      <div className="flex flex-wrap items-baseline gap-x-2 @2xl:block">
        <p className="font-bold">{getPeriodStatus({ pass, locale })}</p>
        <p className="text-sm text-muted-foreground">{pass.period}</p>
      </div>
      <div className="min-w-0">
        <p className="text-xs font-bold uppercase tracking-wider text-aquamarine-ink">
          {m.passUnlimited({}, { locale })}
        </p>
        <h3 className="break-words font-semibold">{pass.tier}</h3>
        {pass.status === "active" && (
          <div className="mt-1 space-y-2">
            <p className="text-sm text-muted-foreground">
              {m.accountUnlimitedPassDaysLeft(
                { count: pass.daysLeft },
                { locale }
              )}
            </p>
            <UnlimitedDayMeter day={pass.day} totalDays={pass.totalDays} />
          </div>
        )}
      </div>
      {(pass.statusPath || pass.status === "active") && (
        <div className="flex flex-wrap items-center gap-3">
          {pass.statusPath && (
            <GuardedLink
              className={textLink({ className: "text-sm" })}
              href={pass.statusPath}
            >
              {m.accountPassGiftOrderStatus({}, { locale })}
            </GuardedLink>
          )}
          {pass.status === "active" && (
            <UnlimitedDoorCodeLink href={pass.accessPath} locale={locale} />
          )}
        </div>
      )}
    </li>
  );
}

export function AccountUnlimitedRenewalUnavailable({
  locale,
}: {
  readonly locale: Locale;
}) {
  return (
    <p role="alert" className="px-5 py-4 text-sm text-muted-foreground">
      <Interpolate
        string={m.accountUnlimitedAutoRenewalUnavailable({}, { locale })}
        mapping={{
          emailLink: (label) => (
            <a
              href={`mailto:${workspaceSiteConstants.contact.infoEmail}`}
              className={textLink()}
            >
              {label}
            </a>
          ),
        }}
      />
    </p>
  );
}

function UnlimitedPassCardFooter({
  pass,
  locale,
  renewalPath,
}: PassProps & { readonly renewalPath?: string }) {
  const hasMetadata = Boolean(
    pass.boughtForYou || pass.boughtOn || pass.statusPath
  );
  const hasActions = Boolean(renewalPath || pass.status === "active");
  if (!hasMetadata && !hasActions) return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line-muted bg-surface-muted px-5 py-3 @xl:px-6">
      <div className="space-y-1">
        {pass.boughtForYou && (
          <p className="flex items-center gap-2 text-sm font-semibold">
            <Gift aria-hidden="true" className="size-4 shrink-0" />
            {m.accountPassBoughtForYou({}, { locale })}
          </p>
        )}
        {pass.boughtOn && (
          <p className="text-sm text-muted-foreground">
            {m.accountPassBoughtOn({ date: pass.boughtOn }, { locale })}
          </p>
        )}
        {pass.statusPath && (
          <p className="text-sm">
            <GuardedLink className={textLink()} href={pass.statusPath}>
              {m.accountPassGiftOrderStatus({}, { locale })}
            </GuardedLink>
          </p>
        )}
      </div>
      {hasActions && (
        <div className="flex flex-wrap items-center gap-2">
          {renewalPath && (
            <Button asChild size="sm" variant="secondary" wrap>
              <GuardedLink href={renewalPath}>
                {m.unlimitedPassRenew({}, { locale })}
              </GuardedLink>
            </Button>
          )}
          {pass.status === "active" && (
            <UnlimitedDoorCodeLink href={pass.accessPath} locale={locale} />
          )}
        </div>
      )}
    </div>
  );
}

export function AccountUnlimitedPassCard({
  pass,
  locale,
  purchasesEnabled = true,
}: PassProps & { readonly purchasesEnabled?: boolean }) {
  const renewalPath = purchasesEnabled ? pass.renewalPath : undefined;
  const desk =
    pass.seating.kind === "shared"
      ? m.accountUnlimitedPassAnyDesk({}, { locale })
      : pass.seating.name;

  return (
    <article className="overflow-hidden rounded-2xl border border-line-muted bg-white">
      <div className="space-y-4 p-5 @xl:p-6">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-bold uppercase tracking-wider text-aquamarine-ink">
              {m.passUnlimited({}, { locale })}
            </p>
            <h4 className="break-words text-xl font-semibold">{pass.tier}</h4>
          </div>
          <StatusBadge
            tone={
              (
                {
                  active: "positive",
                  upcoming: "progress",
                  expired: "neutral",
                  ended: "neutral",
                } as const
              )[pass.status]
            }
          >
            {getPeriodStatus({ pass, locale })}
          </StatusBadge>
        </div>
        {pass.status === "active" && (
          <div className="space-y-3">
            <p className="font-semibold">
              {m.accountUnlimitedPassDaysLeft(
                { count: pass.daysLeft },
                { locale }
              )}
            </p>
            <UnlimitedDayMeter day={pass.day} totalDays={pass.totalDays} />
          </div>
        )}
        <dl className="grid gap-4 border-t border-line-muted pt-4 @xl:grid-cols-2">
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {m.accountUnlimitedPassPeriod({}, { locale })}
            </dt>
            <dd className="mt-1 text-sm font-semibold">{pass.period}</dd>
          </div>
          {desk && (
            <div>
              <dt className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {pass.seating.kind === "shared"
                  ? m.accountUnlimitedPassWhere({}, { locale })
                  : m.unlimitedAccessDesk({}, { locale })}
              </dt>
              <dd className="mt-1 break-words text-sm font-semibold">{desk}</dd>
            </div>
          )}
        </dl>
      </div>
      {pass.autoRenewal?.status === "unavailable" && (
        <AccountUnlimitedRenewalUnavailable locale={locale} />
      )}
      {pass.autoRenewal && pass.autoRenewal.status !== "unavailable" && (
        <AccountUnlimitedAutoRenewalControls
          autoRenewal={pass.autoRenewal}
          endsOn={pass.endsOn}
          hasManualRenewal={Boolean(renewalPath)}
          locale={locale}
          orderId={pass.orderId}
          paidPeriodEnded={pass.status === "expired" || pass.status === "ended"}
        />
      )}
      <UnlimitedPassCardFooter
        locale={locale}
        pass={pass}
        renewalPath={renewalPath}
      />
    </article>
  );
}
