import { Suspense } from "react";
import { AdministrationRecordLink } from "@/features/administration/admin-link";
import {
  type AdministrationHref,
  administrationHref,
} from "@/features/administration/administration-href";
import {
  AdministrationAlert,
  AdministrationFact,
  AdministrationPage,
  AdministrationPageHeader,
  NexiOrderLink,
} from "@/features/administration/components";
import { FioMovementEvidence } from "@/features/administration/fio-movement-evidence";
import { loadAdministrationFioMovements } from "@/features/administration/fio-settlement-page-data.server";
import { m } from "@/features/administration/i18n";
import { AdministrationDetailLoading } from "@/features/administration/loading";
import { loadAdministrationOrder } from "@/features/administration/page-data.server";
import {
  formatOrderMoney,
  formatProviderDateTime,
  formatProviderMoney,
  getOrderPayment,
  PaymentAttemptStatusBadge,
} from "@/features/administration/payment-components";
import { getProviderValueLabel } from "@/features/administration/payment-presentation";
import { OperationTable } from "@/features/administration/payment-tables";
import type { Locale } from "@/features/i18n";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { passHref } from "@/features/passes/admin/pass-presentation";

export default function OrderAdministrationDetailPage({
  params,
}: {
  readonly params: Promise<{ readonly orderId: string }>;
}) {
  return <OrderAdministrationDetailScreen params={params} />;
}

async function OrderAdministrationDetailScreen({
  params,
}: {
  readonly params: Promise<{ readonly orderId: string }>;
}) {
  const locale = await getRequestLocale();
  return (
    <AdministrationPage>
      <Suspense
        fallback={
          <AdministrationDetailLoading
            label={m.administrationOrderDetailLoading({}, { locale })}
          />
        }
      >
        <OrderAdministrationDetail locale={locale} params={params} />
      </Suspense>
    </AdministrationPage>
  );
}

type Order = Awaited<ReturnType<typeof loadAdministrationOrder>>;
type OrderPayment = NonNullable<ReturnType<typeof getOrderPayment>>;
type PassLink = NonNullable<Order["passLink"]>;
type ProviderOrder = NonNullable<Order["provider"]>;

export async function OrderAdministrationDetail({
  locale,
  params,
}: {
  readonly locale: Locale;
  readonly params: Promise<{ readonly orderId: string }>;
}) {
  const { orderId } = await params;
  const movements = await loadAdministrationFioMovements(orderId);
  const [movement] = movements;
  if (movement) {
    return (
      <>
        <AdministrationPageHeader title={orderId} />
        <FioMovementEvidence
          locale={locale}
          movements={movements}
          source="order"
        />
        <div className="mt-6">
          <OrderRelatedRecord
            locale={locale}
            {...(movement.orderKind === "pass-purchase"
              ? {
                  passId: movement.orderId ?? undefined,
                  reservationId: undefined,
                }
              : { reservationId: orderId })}
          />
        </div>
      </>
    );
  }
  const order = await loadAdministrationOrder(orderId);
  const payment = getOrderPayment(order);
  return (
    <>
      <AdministrationPageHeader
        actions={
          <NexiOrderLink
            className="inline-flex rounded-lg border border-navy-blue/15 px-3 py-2 text-sm font-semibold hover:bg-navy-blue/5"
            locale={locale}
            orderId={order.orderId}
          >
            {m.administrationOrderOpenInXPay({}, { locale })}
          </NexiOrderLink>
        }
        description={m.administrationOrderDetailDescription({}, { locale })}
        eyebrow={m.administrationOrderDetailEyebrow({}, { locale })}
        title={order.orderId}
      />
      <OrderProviderStatusAlert
        locale={locale}
        providerStatus={order.providerStatus}
      />
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-6">
          <OrderFacts locale={locale} order={order} />
          <OrderOperations locale={locale} order={order} />
        </div>
        <aside className="space-y-5 xl:sticky xl:top-24 xl:h-fit">
          <OrderRelatedRecord
            locale={locale}
            passId={order.passLink?.passId}
            reservationId={order.link?.reservationId}
          />
          {payment && <OrderLocalAttempt locale={locale} payment={payment} />}
        </aside>
      </div>
    </>
  );
}

function OrderProviderStatusAlert({
  locale,
  providerStatus,
}: {
  readonly locale: Locale;
  readonly providerStatus: Order["providerStatus"];
}) {
  if (providerStatus === "not_found") {
    return (
      <AdministrationAlert className="mb-5" status="error">
        {m.administrationOrderDetailNotFound({}, { locale })}
      </AdministrationAlert>
    );
  }
  if (providerStatus === "unavailable") {
    return (
      <AdministrationAlert className="mb-5" status="warning">
        {m.administrationOrderDetailUnavailable({}, { locale })}
      </AdministrationAlert>
    );
  }
  return null;
}

function OrderFacts({
  locale,
  order,
}: {
  readonly locale: Locale;
  readonly order: Order;
}) {
  const provider: Partial<ProviderOrder> = order.provider ?? {};
  return (
    <section className="rounded-xl border border-navy-blue/10 bg-white p-5 sm:p-6">
      <h2 className="text-xl">
        {m.administrationOrderDetailTitle({}, { locale })}
      </h2>
      <dl className="mt-5 grid gap-5 text-sm sm:grid-cols-2 lg:grid-cols-3">
        <AdministrationFact
          label={m.administrationOrderFactAmount({}, { locale })}
          value={formatOrderMoney(order, locale)}
        />
        <AdministrationFact
          label={m.administrationOrderFactAuthorized({}, { locale })}
          value={formatProviderMoney(
            provider.authorizedAmount,
            provider.currency,
            locale
          )}
        />
        <AdministrationFact
          label={m.administrationOrderFactCaptured({}, { locale })}
          value={formatProviderMoney(
            provider.capturedAmount,
            provider.currency,
            locale
          )}
        />
        <AdministrationFact
          label={m.administrationOrderFactLastOperation({}, { locale })}
          value={
            provider.lastOperationType
              ? getProviderValueLabel(provider.lastOperationType, locale)
              : m.administrationOrderNotReported({}, { locale })
          }
        />
        <AdministrationFact
          label={m.administrationOrderFactLastActivity({}, { locale })}
          value={formatProviderDateTime(provider.lastOperationTime, locale)}
        />
        <OrderCreatedFact locale={locale} payment={getOrderPayment(order)} />
      </dl>
    </section>
  );
}

function OrderCreatedFact({
  locale,
  payment,
}: {
  readonly locale: Locale;
  readonly payment: OrderPayment | null;
}) {
  return (
    <AdministrationFact
      label={
        payment?.providerOrderCreatedAtEstimated
          ? m.administrationOrderFactCreatedEstimated({}, { locale })
          : m.administrationOrderFactCreated({}, { locale })
      }
      value={
        payment?.providerOrderCreatedAt
          ? formatProviderDateTime(payment.providerOrderCreatedAt, locale)
          : m.administrationOrderNotRecorded({}, { locale })
      }
    />
  );
}

function OrderOperations({
  locale,
  order,
}: {
  readonly locale: Locale;
  readonly order: Order;
}) {
  const linkedReservationId = order.link?.reservationId ?? null;
  const linkedPassId = order.passLink?.passId ?? null;
  const operations = (order.provider?.operations ?? []).map((operation) => ({
    ...operation,
    linkedReservationId,
    linkedPassId,
  }));
  return (
    <section>
      <div className="mb-4">
        <h2 className="text-xl">
          {m.administrationOrderOperationsTitle({}, { locale })}
        </h2>
        <p className="mt-1 text-sm text-navy-blue/65">
          {m.administrationOrderOperationsDescription({}, { locale })}
        </p>
      </div>
      <OperationTable operations={operations} />
    </section>
  );
}

/** The reservation or pass the order paid for. */
function OrderRelatedRecord({
  locale,
  passId,
  reservationId,
}: {
  readonly locale: Locale;
  readonly passId?: PassLink["passId"] | undefined;
  readonly reservationId: string | undefined;
}) {
  return (
    <section className="rounded-xl border border-navy-blue/10 bg-white p-3">
      <h2 className="px-3 pb-2 pt-1 text-xs font-semibold uppercase tracking-[0.12em] text-navy-blue/65">
        {passId
          ? m.administrationPaymentRelatedPass({}, { locale })
          : m.administrationOrderRelatedReservation({}, { locale })}
      </h2>
      {reservationId && (
        <RelatedRecordLink
          href={administrationHref(
            "/[locale]/admin/reservations/[reservationId]",
            { reservationId }
          )}
          id={reservationId}
          label={m.administrationOrderViewReservation({}, { locale })}
        />
      )}
      {passId && (
        <RelatedRecordLink
          href={passHref(passId)}
          id={passId}
          label={m.administrationPaymentViewPass({}, { locale })}
        />
      )}
      {!reservationId && !passId && (
        <p className="px-3 py-3 text-sm text-navy-blue/65">
          {m.administrationOrderNoLinkedAttempt({}, { locale })}
        </p>
      )}
    </section>
  );
}

function RelatedRecordLink({
  href,
  id,
  label,
}: {
  readonly href: AdministrationHref;
  readonly id: string;
  readonly label: string;
}) {
  return (
    <AdministrationRecordLink href={href}>
      <span className="block font-semibold">{label}</span>
      <span className="mt-1 block break-all font-mono text-xs text-navy-blue/65">
        {id}
      </span>
    </AdministrationRecordLink>
  );
}

function OrderLocalAttempt({
  locale,
  payment,
}: {
  readonly locale: Locale;
  readonly payment: OrderPayment;
}) {
  return (
    <section className="rounded-xl border border-navy-blue/10 bg-white p-5">
      <h2 className="text-sm font-semibold">
        {m.administrationOrderLocalAttempt({}, { locale })}
      </h2>
      <div className="mt-3">
        <PaymentAttemptStatusBadge locale={locale} payment={payment} />
      </div>
      <p className="mt-3 break-all font-mono text-xs text-navy-blue/65">
        {payment.paymentAttemptId}
      </p>
    </section>
  );
}
