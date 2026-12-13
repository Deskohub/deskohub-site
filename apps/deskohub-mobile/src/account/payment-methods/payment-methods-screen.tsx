import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import CreditCard from "lucide-react-native/icons/credit-card";
import { useCallback, useState } from "react";
import { StyleSheet, View } from "react-native";
import { AsyncView } from "../../customer-api/async-view";
import { accountAtom } from "../../customer-api/customer-data-runtime";
import {
  type SavedCardEnrollmentOutcome,
  savedCardsAtom,
} from "../../customer-api/saved-cards";
import { useSavedCardActions } from "../../customer-api/use-saved-card-actions";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import { Button } from "../../ui/controls";
import { EmptyState } from "../../ui/empty-state";
import { ListGroup, ListRow } from "../../ui/list";
import { Notice } from "../../ui/notice";
import { ScrollScreen } from "../../ui/scroll-screen";
import { useToast } from "../../ui/toast";
import { space } from "../../ui/tokens";
import {
  AccountRowsSkeleton,
  PaymentMethodsSkeleton,
} from "../account-loading-skeleton";
import { ReturnToAccountRoot } from "../return-to-account-root";
import { savedCardLabel } from "./saved-card-label";

/** Manage masked saved-card references for the signed-in linked account. */
export function PaymentMethodsScreen() {
  const account = useAtomValue(accountAtom);
  const refresh = useAtomRefresh(accountAtom);
  const refreshCards = useAtomRefresh(savedCardsAtom);
  const current = Option.getOrUndefined(AsyncResult.value(account));
  const locale = useAppLocale();
  const refreshCurrent = () => {
    refresh();
    if (current?.kind === "linked") refreshCards();
  };
  return (
    <ScrollScreen
      refreshing={account.waiting && !AsyncResult.isInitial(account)}
      onRefresh={refreshCurrent}
    >
      <AsyncView
        result={account}
        onRetry={refreshCurrent}
        loading={
          <AccountRowsSkeleton
            label={m.account_loading({}, { locale })}
            rows={2}
          />
        }
      >
        {(current) =>
          current.kind === "linked" ? (
            <LinkedPaymentMethodsScreen onRefresh={refreshCards} />
          ) : (
            <ReturnToAccountRoot />
          )
        }
      </AsyncView>
    </ScrollScreen>
  );
}

function LinkedPaymentMethodsScreen({
  onRefresh,
}: {
  readonly onRefresh: () => void;
}) {
  const locale = useAppLocale();
  const toast = useToast();
  const cards = useAtomValue(savedCardsAtom);
  const [target, setTarget] = useState<
    { readonly contractId: string; readonly label: string } | undefined
  >();
  const [message, setMessage] = useState<
    { readonly text: string; readonly tone: "error" | "info" } | undefined
  >();

  const showUnconfirmedChange = useCallback(() => {
    setMessage({
      text: m.payment_methods_change_unconfirmed({}, { locale }),
      tone: "info",
    });
  }, [locale]);

  const showEnrollmentOutcome = useCallback(
    (outcome: SavedCardEnrollmentOutcome) => {
      switch (outcome) {
        case "confirmed":
          setMessage(undefined);
          toast.show({
            message: m.payment_methods_add_confirmed({}, { locale }),
          });
          break;
        case "unconfirmed":
          showUnconfirmedChange();
          break;
        case "pending":
          setMessage({
            text: m.payment_methods_add_pending({}, { locale }),
            tone: "info",
          });
          break;
        case "cancelled":
          setMessage({
            text: m.payment_methods_add_cancelled({}, { locale }),
            tone: "info",
          });
          break;
        case "failed":
        case "not_found":
          setMessage({
            text: m.payment_methods_add_failed({}, { locale }),
            tone: "error",
          });
          break;
      }
    },
    [locale, toast, showUnconfirmedChange]
  );

  const actions = useSavedCardActions(showEnrollmentOutcome);

  const startEnrollment = async () => {
    setMessage(undefined);
    showEnrollmentOutcome(await actions.enroll());
  };

  const removeCard = async () => {
    if (target === undefined) return;
    const outcome = await actions.remove(target.contractId);
    setTarget(undefined);
    if (outcome === "unconfirmed") {
      showUnconfirmedChange();
    } else if (outcome === "removed") {
      setMessage(undefined);
      toast.show({ message: m.payment_methods_remove_success({}, { locale }) });
    } else {
      setMessage({
        text: m.payment_methods_remove_failed({}, { locale }),
        tone: "error",
      });
    }
  };

  return (
    <AsyncView
      result={cards}
      onRetry={onRefresh}
      loading={
        <PaymentMethodsSkeleton label={m.account_loading({}, { locale })} />
      }
    >
      {(current) => {
        if (!current.enabled) return <ReturnToAccountRoot />;
        return (
          <>
            <Notice tone={message?.tone ?? "info"} message={message?.text} />
            {current.cards.length === 0 ? (
              <EmptyState
                icon={CreditCard}
                title={m.payment_methods_empty({}, { locale })}
              >
                <Button
                  label={m.payment_methods_add({}, { locale })}
                  onPress={startEnrollment}
                  busy={actions.busy}
                />
              </EmptyState>
            ) : (
              <>
                <ListGroup>
                  {current.cards.map((card) => {
                    const label = savedCardLabel(card, locale);
                    return (
                      <ListRow
                        key={card.contractId}
                        icon={CreditCard}
                        label={label}
                        trailing="none"
                        below={
                          <View style={styles.removeButton}>
                            <Button
                              variant="dangerText"
                              size="small"
                              width="content"
                              label={m.payment_methods_remove({}, { locale })}
                              accessibilityLabel={m.payment_methods_remove_card(
                                { card: label },
                                { locale }
                              )}
                              disabled={actions.busy}
                              onPress={() =>
                                setTarget({
                                  contractId: card.contractId,
                                  label,
                                })
                              }
                            />
                          </View>
                        }
                      />
                    );
                  })}
                </ListGroup>
                <View style={styles.addButton}>
                  <Button
                    label={m.payment_methods_add({}, { locale })}
                    onPress={startEnrollment}
                    busy={actions.busy}
                  />
                </View>
              </>
            )}
            <ConfirmDialog
              visible={target !== undefined}
              title={m.payment_methods_remove_title({}, { locale })}
              body={m.payment_methods_remove_body({}, { locale })}
              confirmLabel={m.payment_methods_remove({}, { locale })}
              cancelLabel={m.account_cancel({}, { locale })}
              destructive
              irreversible
              busy={actions.busy}
              busyMessage={m.payment_methods_busy({}, { locale })}
              onConfirm={removeCard}
              onCancel={() => setTarget(undefined)}
            />
          </>
        );
      }}
    </AsyncView>
  );
}

const styles = StyleSheet.create({
  addButton: { marginTop: space.md },
  removeButton: { alignItems: "flex-start" },
});
