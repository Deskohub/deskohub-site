import type {
  CustomerHeldUnlimitedPass,
  CustomerPassId,
  CustomerUnlimitedAutoRenewal,
  CustomerUnlimitedAutoRenewals,
} from "@deskohub/workspace-customer-api";
import { subscriptionHandoffs } from "@deskohub/workspace-ports";
import { useAtom, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Exit } from "effect";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform, StyleSheet, View } from "react-native";
import { apiOrigin } from "../auth/auth-client";
import { AsyncView, viewErrorOf } from "../customer-api/async-view";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { formatMoney } from "../i18n/money-format";
import { openSitePage } from "../routing/open-site-page";
import { Card } from "../ui/card";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Button } from "../ui/controls";
import { SectionHeader } from "../ui/list";
import { Text } from "../ui/text";
import { useToast } from "../ui/toast";
import { space } from "../ui/tokens";
import { passDate, passTierName } from "./pass-copy";
import {
  cancelUnlimitedAutoRenewalAtom,
  unlimitedAutoRenewalsAtom,
} from "./pass-reads";
import type { CompleteUnlimitedSubscriptionBindings } from "./unlimited-subscription-adapter";

const websiteHref = (path: string) => {
  const url = new URL(path, apiOrigin);
  if (url.origin !== new URL(apiOrigin).origin) throw new Error();
  return url.href;
};

function openWebsitePage(path: string) {
  return openSitePage(websiteHref(path), { failIfBlocked: true });
}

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
  const refreshOnReturn = useRef(false);
  const refreshWhenVisible = useCallback(() => {
    if (refreshOnReturn.current) {
      refreshOnReturn.current = false;
      refresh();
    }
  }, [refresh]);

  useEffect(() => {
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") refreshWhenVisible();
    });
    const visibilityChanged = () => {
      if (document.visibilityState === "visible") refreshWhenVisible();
    };
    if (Platform.OS === "web")
      document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      appState.remove();
      if (Platform.OS === "web")
        document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [refreshWhenVisible]);

  const cancelRenewal = async (passId: typeof CustomerPassId.Type) => {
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
      if (outcome.value.status === "unconfirmed") {
        toast.show({
          message: m.passes_renewal_cancel_unconfirmed({}, { locale }),
          tone: "neutral",
        });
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
    refreshOnReturn.current = true;
    try {
      const localizedPath = localize ? `/${locale}${path}` : path;
      const result = await openWebsitePage(localizedPath);
      if (result.type !== "opened") refreshWhenVisible();
    } catch {
      refreshOnReturn.current = false;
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
  if (
    renewalError?._tag === "FeatureUnavailable" ||
    renewalError?._tag === "NotFound"
  )
    return null;

  return (
    <>
      <AsyncView
        result={renewals}
        onRetry={subscriptions.status}
        errorTitle={m.passes_renewal_title({}, { locale })}
      >
        {(data) => (
          <RenewalContent
            data={data}
            locale={locale}
            passes={passes}
            subscriptions={subscriptions}
            onRequestCancel={setTarget}
          />
        )}
      </AsyncView>
      <ConfirmDialog
        visible={target !== undefined}
        title={m.passes_renewal_cancel({}, { locale })}
        body={m.passes_renewal_confirm_prompt({}, { locale })}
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

function RenewalContent({
  data,
  locale,
  passes,
  subscriptions,
  onRequestCancel,
}: {
  readonly data: CustomerUnlimitedAutoRenewals;
  readonly locale: ReturnType<typeof useAppLocale>;
  readonly passes: ReadonlyArray<CustomerHeldUnlimitedPass>;
  readonly subscriptions: CompleteUnlimitedSubscriptionBindings;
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
  onRequestCancel,
}: {
  readonly locale: ReturnType<typeof useAppLocale>;
  readonly pass: CustomerHeldUnlimitedPass | undefined;
  readonly renewal: CustomerUnlimitedAutoRenewal;
  readonly subscriptions: CompleteUnlimitedSubscriptionBindings;
  readonly onRequestCancel: (renewal: CustomerUnlimitedAutoRenewal) => void;
}) {
  const toast = useToast();
  const pending = renewal.status === "pending";
  const scheduleAvailable =
    renewal.nextRenewalOn !== undefined && renewal.amount !== undefined;
  const renewalStatus = () => {
    if (!pending) {
      return renewal.reason === "replaced"
        ? m.passes_renewal_replaced({}, { locale })
        : m.passes_renewal_stopped({}, { locale });
    }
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
        <Text variant="bodySmall" tone="muted">
          {m.passes_renewal_scope({}, { locale })}
        </Text>
        <View style={styles.actions}>
          {pending && (
            <>
              <Button
                label={m.legal_document_terms({}, { locale })}
                size="small"
                variant="text"
                onPress={() =>
                  openWebsitePage(renewal.termsPath).catch(() =>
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
              openWebsitePage(termsPath).catch(() =>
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
  list: { gap: space.md },
  card: { gap: space.md },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
});
