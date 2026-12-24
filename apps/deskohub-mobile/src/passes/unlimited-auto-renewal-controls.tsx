import type {
  CustomerHeldUnlimitedPass,
  CustomerPassId,
  CustomerUnlimitedAutoRenewal,
  CustomerUnlimitedAutoRenewals,
} from "@deskohub/workspace-customer-api";
import { subscriptionHandoffs } from "@deskohub/workspace-ports";
import { useAtom, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Exit, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { AsyncView, viewErrorOf } from "../customer-api/async-view";
import { sharedViewErrorMessage } from "../customer-api/customer-view-error-message";
import type { AppLocale } from "../i18n/app-locale";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { formatMoney } from "../i18n/money-format";
import { openWorkspacePage } from "../routing/open-workspace-page";
import { useWorkspaceHandoff } from "../routing/use-workspace-handoff";
import { Card } from "../ui/card";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Button } from "../ui/controls";
import { SectionHeader } from "../ui/list";
import { Notice } from "../ui/notice";
import { Skeleton, SkeletonGroup } from "../ui/skeleton";
import { Text } from "../ui/text";
import { useToast } from "../ui/toast";
import { space } from "../ui/tokens";
import { passDate, passTierName } from "./pass-copy";
import {
  type AutoRenewalCancellation,
  cancelUnlimitedAutoRenewalAtom,
  unlimitedAutoRenewalsAtom,
} from "./pass-reads";
import type { CompleteUnlimitedSubscriptionBindings } from "./unlimited-subscription-adapter";

/**
 * Presents the app's complete automatic-renewal adapter. Sensitive card
 * verification remains on the authenticated Workspace website.
 */
export function UnlimitedAutoRenewalControls({
  passes,
}: {
  readonly passes: ReadonlyArray<CustomerHeldUnlimitedPass>;
}) {
  const locale = useAppLocale();
  const toast = useToast();
  const atom = unlimitedAutoRenewalsAtom(locale);
  const renewals = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const [cancelling, cancel] = useAtom(cancelUnlimitedAutoRenewalAtom, {
    mode: "promiseExit",
  });
  const [target, setTarget] = useState<CustomerUnlimitedAutoRenewal>();
  // Charges may go on, so this stays until the renewal shows as stopped.
  const [unsettled, setUnsettled] = useState<UnsettledRenewal>();
  const openAndRefresh = useWorkspaceHandoff(refresh);

  const cancelRenewal = async (passId: typeof CustomerPassId.Type) => {
    setUnsettled(undefined);
    const outcome = await cancel({ orderId: passId, locale });
    if (Exit.isSuccess(outcome)) {
      setTarget((selected) =>
        selected?.orderId === passId ? undefined : selected
      );
      if (outcome.value.status === "cancelled") {
        toast.show({
          message: m.passes_renewal_stopped({}, { locale }),
          tone: "confirmation",
        });
        return;
      }
      if (outcome.value.status === "replaced") {
        toast.show({
          message: m.passes_renewal_replaced({}, { locale }),
          tone: "neutral",
        });
        return;
      }
      if (
        outcome.value.status === "not-stopped" ||
        outcome.value.status === "unconfirmed"
      ) {
        setUnsettled({ passId, outcome: outcome.value });
        return;
      }
      toast.show({
        message: m.passes_renewal_cancel_unavailable({}, { locale }),
        tone: "neutral",
      });
      return;
    }
    toast.show({
      message: m.passes_renewal_error({}, { locale }),
      tone: "neutral",
    });
  };

  const openHandoff = async (path: string, localize = true) => {
    try {
      await openAndRefresh(path, localize ? locale : undefined);
    } catch {
      toast.show({
        message: m.passes_renewal_open_failed({}, { locale }),
        tone: "neutral",
      });
    }
  };
  const subscriptions = {
    start: () => {
      const renewalPath = passes.find(
        (pass) => pass.renewalPath !== undefined
      )?.renewalPath;
      void openHandoff(
        renewalPath ?? subscriptionHandoffs.start.path,
        renewalPath === undefined
      );
    },
    status: refresh,
    cancelRenewal: (passId: typeof CustomerPassId.Type) =>
      void cancelRenewal(passId),
    changeCard: (_passId: typeof CustomerPassId.Type) =>
      void openHandoff(subscriptionHandoffs.changeCard.path),
  } satisfies CompleteUnlimitedSubscriptionBindings;
  const renewalError = AsyncResult.isFailure(renewals)
    ? viewErrorOf(renewals.cause)
    : undefined;
  const withheld =
    renewalError?._tag === "FeatureUnavailable" ||
    renewalError?._tag === "NotFound";
  // The warning belongs beside the renewal's own button. Without its card,
  // it stands alone, and there is nothing left to press. A withheld list
  // draws no cards, although its result still holds the one read before.
  const unlisted =
    unsettled !== undefined &&
    (withheld ||
      !Option.exists(AsyncResult.value(renewals), (current) =>
        current.renewals.some(({ orderId }) => orderId === unsettled.passId)
      ));
  const unlistedWarning = (
    <Notice
      tone="warning"
      message={
        unlisted
          ? m.passes_renewal_cancel_unconfirmed_after_reason({}, { locale })
          : undefined
      }
    />
  );
  if (withheld) return unlistedWarning;

  return (
    <>
      {unlistedWarning}
      <AsyncView
        result={renewals}
        onRetry={subscriptions.status}
        errorTitle={m.passes_renewal_title({}, { locale })}
        loading={
          <UnlimitedRenewalsSkeleton locale={locale} count={passes.length} />
        }
      >
        {(data) => (
          <RenewalContent
            data={data}
            locale={locale}
            passes={passes}
            subscriptions={subscriptions}
            unsettled={unsettled}
            onRequestCancel={setTarget}
          />
        )}
      </AsyncView>
      <ConfirmDialog
        visible={target !== undefined}
        title={m.passes_renewal_cancel({}, { locale })}
        body={[
          m.passes_renewal_confirm_prompt({}, { locale }),
          ...(target?.inProgress
            ? [m.passes_renewal_confirm_under_way({}, { locale })]
            : []),
        ].join(" ")}
        confirmLabel={m.passes_renewal_confirm({}, { locale })}
        cancelLabel={m.passes_renewal_keep({}, { locale })}
        onConfirm={() => {
          if (target !== undefined) subscriptions.cancelRenewal(target.orderId);
        }}
        onCancel={() => setTarget(undefined)}
        busy={cancelling.waiting}
        busyMessage={m.passes_renewal_confirm({}, { locale })}
        irreversible
      />
    </>
  );
}

type UnsettledCancellation = Extract<
  AutoRenewalCancellation,
  { readonly status: "not-stopped" | "unconfirmed" }
>;

interface UnsettledRenewal {
  readonly passId: typeof CustomerPassId.Type;
  readonly outcome: UnsettledCancellation;
}

const unsettledMessage = (
  cancellation: UnsettledCancellation,
  locale: AppLocale
) => {
  if (cancellation.status === "not-stopped")
    return m.passes_renewal_not_stopped({}, { locale });
  return Option.match(cancellation.reason, {
    onNone: () => m.passes_renewal_cancel_unconfirmed({}, { locale }),
    // What stopped the check stops another attempt too.
    onSome: (error) =>
      [
        sharedViewErrorMessage(error, locale),
        m.passes_renewal_cancel_unconfirmed_after_reason({}, { locale }),
      ].join(" "),
  });
};

function UnlimitedRenewalsSkeleton({
  locale,
  count,
}: {
  readonly locale: ReturnType<typeof useAppLocale>;
  readonly count: number;
}) {
  return (
    <SkeletonGroup label={m.account_loading({}, { locale })}>
      <SectionHeader title={m.passes_renewal_title({}, { locale })} />
      <View style={styles.list}>
        {Array.from({ length: Math.max(1, count) }, (_, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed skeleton rows never reorder
          <Card key={index}>
            <View style={styles.card}>
              <Skeleton width="48%" height={20} />
              <Skeleton width="76%" height={16} />
              <Skeleton width="62%" height={12} />
              <View style={styles.actions}>
                <Skeleton width={112} height={40} radius={20} />
                <Skeleton width={142} height={48} radius={24} />
              </View>
            </View>
          </Card>
        ))}
      </View>
    </SkeletonGroup>
  );
}

function RenewalContent({
  data,
  locale,
  passes,
  subscriptions,
  unsettled,
  onRequestCancel,
}: {
  readonly data: CustomerUnlimitedAutoRenewals;
  readonly locale: ReturnType<typeof useAppLocale>;
  readonly passes: ReadonlyArray<CustomerHeldUnlimitedPass>;
  readonly subscriptions: CompleteUnlimitedSubscriptionBindings;
  readonly unsettled: UnsettledRenewal | undefined;
  readonly onRequestCancel: (renewal: CustomerUnlimitedAutoRenewal) => void;
}) {
  if (data.renewals.length === 0 && !data.enrollmentAvailable) return null;

  return (
    <>
      <SectionHeader title={m.passes_renewal_title({}, { locale })} />
      <View style={styles.list}>
        {data.renewals.map((renewal) => (
          <RenewalCard
            key={renewal.orderId}
            renewal={renewal}
            pass={passes.find(({ passId }) => passId === renewal.orderId)}
            locale={locale}
            subscriptions={subscriptions}
            unsettled={
              unsettled?.passId === renewal.orderId
                ? unsettled.outcome
                : undefined
            }
            onRequestCancel={onRequestCancel}
          />
        ))}
        {data.enrollmentAvailable && (
          <EnrollmentCard
            termsPath={data.enrollmentTermsPath}
            locale={locale}
            onStart={subscriptions.start}
          />
        )}
      </View>
    </>
  );
}

function RenewalCard({
  locale,
  pass,
  renewal,
  subscriptions,
  unsettled,
  onRequestCancel,
}: {
  readonly locale: ReturnType<typeof useAppLocale>;
  readonly pass: CustomerHeldUnlimitedPass | undefined;
  readonly renewal: CustomerUnlimitedAutoRenewal;
  readonly subscriptions: CompleteUnlimitedSubscriptionBindings;
  readonly unsettled: UnsettledCancellation | undefined;
  readonly onRequestCancel: (renewal: CustomerUnlimitedAutoRenewal) => void;
}) {
  const toast = useToast();
  const pending = renewal.status === "pending";
  const warning =
    pending && unsettled !== undefined
      ? unsettledMessage(unsettled, locale)
      : undefined;
  const scheduleAvailable =
    renewal.nextRenewalOn !== undefined && renewal.amount !== undefined;
  const renewalStatus = () => {
    if (!pending) {
      if (renewal.failure === "payment-failed")
        return m.passes_renewal_payment_failed({}, { locale });
      if (renewal.failure === "not-renewed")
        return m.passes_renewal_not_renewed({}, { locale });
      return renewal.reason === "replaced"
        ? m.passes_renewal_replaced({}, { locale })
        : m.passes_renewal_stopped({}, { locale });
    }
    if (renewal.inProgress) return m.passes_renewal_in_progress({}, { locale });
    if (!scheduleAvailable)
      return m.passes_renewal_schedule_unavailable({}, { locale });
    return m.passes_renewal_plan(
      {
        date: passDate(renewal.nextRenewalOn, locale),
        amount: formatMoney(renewal.amount, locale),
      },
      { locale }
    );
  };

  return (
    <Card>
      <View style={styles.card}>
        <Text variant="headline">
          {pass === undefined
            ? m.passes_membership({}, { locale })
            : m.passes_product_tier(
                {
                  product: m.passes_unlimited({}, { locale }),
                  tier: passTierName(pass.tier, locale),
                },
                { locale }
              )}
        </Text>
        <Text role="status" variant="body">
          {renewalStatus()}
        </Text>
        {!pending && renewal.inProgress && (
          <Text variant="body">
            {m.passes_renewal_stopped_under_way({}, { locale })}
          </Text>
        )}
        <Text variant="bodySmall" tone="muted">
          {m.passes_renewal_scope({}, { locale })}
        </Text>
        <View>
          <View style={warning !== undefined && styles.warning}>
            <Notice tone="warning" message={warning} />
          </View>
          <View style={styles.actions}>
            {pending && (
              <>
                <Button
                  label={m.legal_document_terms({}, { locale })}
                  size="small"
                  variant="text"
                  onPress={() =>
                    openWorkspacePage(renewal.termsPath).catch(() =>
                      toast.show({
                        message: m.passes_renewal_open_failed({}, { locale }),
                        tone: "neutral",
                      })
                    )
                  }
                />
                {renewal.canChangeCard && (
                  <Button
                    label={m.passes_renewal_replace_card({}, { locale })}
                    size="small"
                    variant="secondary"
                    onPress={() => subscriptions.changeCard(renewal.orderId)}
                  />
                )}
                <Button
                  label={m.passes_renewal_cancel({}, { locale })}
                  size="small"
                  variant="dangerText"
                  onPress={() => onRequestCancel(renewal)}
                />
              </>
            )}
          </View>
        </View>
        {pending && renewal.canChangeCard && (
          <Text variant="bodySmall" tone="muted">
            {m.passes_renewal_change_card_note({}, { locale })}
          </Text>
        )}
      </View>
    </Card>
  );
}

function EnrollmentCard({
  termsPath,
  locale,
  onStart,
}: {
  readonly termsPath: string | undefined;
  readonly locale: ReturnType<typeof useAppLocale>;
  readonly onStart: () => void;
}) {
  const toast = useToast();
  return (
    <Card>
      <View style={styles.card}>
        <Text variant="headline">{m.passes_renewal_title({}, { locale })}</Text>
        <Text variant="bodySmall" tone="muted">
          {m.passes_renewal_start_description({}, { locale })}
        </Text>
        {termsPath !== undefined && (
          <Button
            label={m.legal_document_terms({}, { locale })}
            size="small"
            variant="text"
            onPress={() =>
              openWorkspacePage(termsPath).catch(() =>
                toast.show({
                  message: m.passes_renewal_open_failed({}, { locale }),
                  tone: "neutral",
                })
              )
            }
          />
        )}
        <Button
          label={m.passes_renewal_start({}, { locale })}
          onPress={onStart}
        />
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  warning: { marginBottom: space.md },
  list: { gap: space.md },
  card: { gap: space.md },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
});
