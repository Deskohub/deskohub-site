"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { Locale } from "@/features/i18n";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { isReservationAccessProvisioningStale } from "@/features/reservation-access/reservation-access";
import { Button } from "@/shared/components/ui/button";
import { StatusBadge } from "@/shared/components/ui/status-badge";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import { mutateReservationAccess } from "./actions";
import type { AdministrationReservationAccessGrant } from "./administration.service";
import { AdministrationDetailSection, AdministrationFact } from "./components";
import { formatAdministrationDateTime } from "./formatters";
import { m } from "./i18n";

export function ReservationAccessAdministration({
  grant,
  reservationId,
}: {
  readonly grant: AdministrationReservationAccessGrant | null;
  readonly reservationId: WorkspaceReservationId;
}) {
  const locale = useRouteLocale();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const { execute, isExecuting } = useWorkspaceAction(mutateReservationAccess, {
    onSuccess: () => router.refresh(),
    onError: ({ error: actionError }) =>
      setError(
        actionError.serverError ??
          m.administrationReservationAccessRecoveryFailed({}, { locale })
      ),
    onTransportError: () =>
      setError(m.administrationReservationAccessRecoveryFailed({}, { locale })),
  });

  if (!grant) {
    return (
      <AdministrationDetailSection
        title={m.administrationReservationAccessTitle({}, { locale })}
      >
        <p className="text-sm text-navy-blue/60">
          {m.administrationReservationAccessNone({}, { locale })}
        </p>
      </AdministrationDetailSection>
    );
  }

  const refreshIssued = grant.state === "issued";
  const accessActionLabel = refreshIssued
    ? m.administrationReservationAccessRefresh({}, { locale })
    : m.administrationReservationAccessRetry({}, { locale });
  const needsProviderReconciliation =
    needsReservationAccessReconciliation(grant);
  // A stale provisioning attempt needs the same reconciliation as an
  // uncertain one.
  const status = (
    {
      pending: {
        label: m.administrationReservationAccessStatePending,
        tone: "neutral",
      },
      provisioning: {
        label: m.administrationReservationAccessStateProvisioning,
        tone: "neutral",
      },
      issued: {
        label: m.administrationReservationAccessStateIssued,
        tone: "positive",
      },
      expired: {
        label: m.administrationReservationAccessStateExpired,
        tone: "neutral",
      },
      uncertain: {
        label: m.administrationReservationAccessStateNeedsReconciliation,
        tone: "attention",
      },
      failed: {
        label: m.administrationReservationAccessStateFailed,
        tone: "attention",
      },
    } as const
  )[needsProviderReconciliation ? "uncertain" : grant.state];

  return (
    <AdministrationDetailSection
      title={m.administrationReservationAccessTitle({}, { locale })}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <StatusBadge tone={status.tone}>
          {status.label({}, { locale })}
        </StatusBadge>
        {(refreshIssued || canRetryReservationAccess(grant)) && (
          <Button
            disabled={isExecuting}
            onClick={() => {
              setError(null);
              execute({
                kind: refreshIssued ? "reissue" : "retry-failed",
                reservationId,
              });
            }}
            size="sm"
            type="button"
            wrap
          >
            {isExecuting
              ? m.administrationReservationAccessRetrying({}, { locale })
              : accessActionLabel}
          </Button>
        )}
      </div>

      {error && (
        <p
          className="mt-3 text-sm font-semibold text-burned-orange-ink"
          role="alert"
        >
          {error}
        </p>
      )}

      {needsProviderReconciliation && (
        <ReservationAccessReconciliation
          accessName={grant.accessName}
          isExecuting={isExecuting}
          locale={locale}
          onConfirmRemoved={() => {
            setError(null);
            execute({
              kind: "confirm-provider-credential-removed",
              providerCredentialRemoved: true,
              reservationId,
            });
          }}
        />
      )}

      <ReservationAccessFacts grant={grant} locale={locale} />
    </AdministrationDetailSection>
  );
}

/**
 * Whether no credential exists to conflict with a new one: a definitive
 * provider rejection, or a grant a restore left pending.
 */
const canRetryReservationAccess = (
  grant: AdministrationReservationAccessGrant
) => grant.state === "failed" || grant.state === "pending";

/** Whether the provider may hold a credential Workspace can't confirm: uncertain, or stuck provisioning. */
const needsReservationAccessReconciliation = (
  grant: AdministrationReservationAccessGrant
) =>
  grant.state === "uncertain" ||
  isReservationAccessProvisioningStale({
    state: grant.state,
    provisioningStartedAt: grant.provisioningStartedAt
      ? Temporal.Instant.from(grant.provisioningStartedAt)
      : null,
  });

/** Asks the operator to remove the credential at the provider and confirm it. */
function ReservationAccessReconciliation({
  accessName,
  isExecuting,
  locale,
  onConfirmRemoved,
}: {
  readonly accessName: string;
  readonly isExecuting: boolean;
  readonly locale: Locale;
  readonly onConfirmRemoved: () => void;
}) {
  return (
    <details className="mt-4 rounded-xl border border-burned-orange/25 bg-burned-orange/5 p-4">
      <Button asChild size="sm" wrap>
        <summary>
          {m.administrationReservationAccessReconcile({}, { locale })}
        </summary>
      </Button>
      <div className="mt-4 space-y-4 text-sm leading-6 text-navy-blue/65">
        <p>
          {m.administrationReservationAccessReconcileInstructions(
            { accessName },
            { locale }
          )}
        </p>
        <Button
          disabled={isExecuting}
          onClick={onConfirmRemoved}
          type="button"
          wrap
        >
          {isExecuting
            ? m.administrationReservationAccessRetrying({}, { locale })
            : m.administrationReservationAccessConfirmRemoved({}, { locale })}
        </Button>
      </div>
    </details>
  );
}

function ReservationAccessFacts({
  grant,
  locale,
}: {
  readonly grant: AdministrationReservationAccessGrant;
  readonly locale: Locale;
}) {
  return (
    <dl className="mt-5 grid gap-5 text-sm sm:grid-cols-2 lg:grid-cols-3">
      <AdministrationFact
        label={m.administrationReservationAccessName({}, { locale })}
        value={grant.accessName}
      />
      <AdministrationFact
        label={m.administrationReservationAccessTargetDevice({}, { locale })}
        value={grant.deviceId}
      />
      <AdministrationFact
        label={m.administrationReservationAccessValidFrom({}, { locale })}
        value={formatAdministrationDateTime(grant.startsAt, locale)}
      />
      <AdministrationFact
        label={m.administrationReservationAccessValidUntil({}, { locale })}
        value={formatAdministrationDateTime(grant.endsAt, locale)}
      />
      <AdministrationFact
        label={m.administrationReservationAccessProviderCredential(
          {},
          { locale }
        )}
        value={
          grant.providerCredentialId ??
          m.administrationReservationUnavailable({}, { locale })
        }
        valueClassName="break-all font-mono text-xs"
      />
      <AdministrationFact
        label={m.administrationReservationAccessFailure({}, { locale })}
        value={
          grant.failureCode ??
          m.administrationReservationAccessNoFailure({}, { locale })
        }
      />
    </dl>
  );
}
