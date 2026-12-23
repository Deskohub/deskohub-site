import type { CustomerPassList } from "@deskohub/workspace-customer-api";
import { useAtom, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Exit } from "effect";
import { AsyncResult } from "effect/reactivity";
import { useRouter } from "expo-router";
import Mail from "lucide-react-native/icons/mail";
import { Fragment, type ReactElement } from "react";
import { StyleSheet, View } from "react-native";
import { bookingClockAtom } from "../booking/family/booking-clock";
import { pragueToday } from "../booking/selection/prague-date";
import { AsyncView } from "../customer-api/async-view";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { useWorkspaceHandoff } from "../routing/use-workspace-handoff";
import { Badge } from "../ui/badge";
import { Card } from "../ui/card";
import { Button } from "../ui/controls";
import { ListGroup, ListRow, SectionHeader } from "../ui/list";
import type { WithRequiredChildren } from "../ui/required-children";
import { ScrollScreen } from "../ui/scroll-screen";
import { Skeleton, SkeletonGroup } from "../ui/skeleton";
import { Text } from "../ui/text";
import { useToast } from "../ui/toast";
import { space } from "../ui/tokens";
import { HeldEntryPackCard, HeldUnlimitedPassCard } from "./held-pass-cards";
import { passPeriod, passTierName } from "./pass-copy";
import { PassOfferCards } from "./pass-offer-cards";
import {
  heldPassesAtom,
  passCatalogAtom,
  resendPassInvitationAtom,
} from "./pass-reads";
import { bookWithEntryPackHref, unlimitedAccessHref } from "./pass-routes";
import { UnlimitedAutoRenewalControls } from "./unlimited-auto-renewal-controls";

const GiftSection: WithRequiredChildren<
  typeof Fragment,
  [heading: ReactElement, cards: ReactElement]
> = Fragment;

const GiftCards: WithRequiredChildren<typeof View, ReactElement[]> = View;

const GiftDetails: WithRequiredChildren<
  typeof View,
  [
    product: ReactElement,
    recipient: ReactElement | false,
    claim: ReactElement,
    delivery: ReactElement,
    order: ReactElement,
    resend: ReactElement | false,
  ]
> = View;

// Keep the section order and layout of the fragment, including gated actions.
const PassSections: WithRequiredChildren<
  typeof Fragment,
  [
    claimGift: ReactElement,
    current: ReactElement,
    gifts: ReactElement | false,
    offers: ReactElement | false,
    previous: ReactElement | false,
  ]
> = Fragment;

export function PassesScreen() {
  const locale = useAppLocale();
  const router = useRouter();
  const toast = useToast();
  const atom = heldPassesAtom(locale);
  const passes = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const catalog = useAtomValue(passCatalogAtom);
  const today = pragueToday(useAtomValue(bookingClockAtom));

  const openAndRefresh = useWorkspaceHandoff(refresh);
  const openRenewal = async (path: string) => {
    try {
      await openAndRefresh(path);
    } catch {
      toast.show({
        message: m.passes_renew_failed({}, { locale }),
        tone: "neutral",
      });
    }
  };

  return (
    <ScrollScreen
      refreshing={passes.waiting && !AsyncResult.isInitial(passes)}
      onRefresh={refresh}
    >
      <AsyncView
        loading={
          <SkeletonGroup label={m.account_loading({}, { locale })}>
            <View style={styles.cards}>
              <Card>
                <Skeleton width="58%" height={20} />
                <View style={styles.cards}>
                  <Skeleton width="100%" height={12} />
                  <Skeleton width="100%" height={48} />
                </View>
              </Card>
              <Skeleton width="100%" height={132} />
              <Skeleton width="100%" height={132} />
            </View>
          </SkeletonGroup>
        }
        result={passes}
        onRetry={refresh}
        errorTitle={m.account_section_passes({}, { locale })}
        errorMessage={(error) =>
          error._tag === "FeatureUnavailable"
            ? m.passes_not_found({}, { locale })
            : undefined
        }
      >
        {(list) => {
          const current = list.held.filter(
            (pass) => pass.status === "active" || pass.status === "upcoming"
          );
          const previous = list.held.filter(
            (pass) => pass.status !== "active" && pass.status !== "upcoming"
          );
          return (
            <PassSections>
              <GiftClaimInstructions />
              <View style={styles.cards}>
                {current.map((pass) =>
                  pass.kind === "entry-pack" ? (
                    <HeldEntryPackCard
                      key={pass.passId}
                      pack={pass}
                      onBook={() =>
                        router.push(bookWithEntryPackHref(pass.passId))
                      }
                    />
                  ) : (
                    <HeldUnlimitedPassCard
                      key={pass.passId}
                      pass={pass}
                      onAccess={() =>
                        router.push(unlimitedAccessHref(pass.passId))
                      }
                      onRenew={() => {
                        if (pass.renewalPath !== undefined)
                          void openRenewal(pass.renewalPath);
                      }}
                    />
                  )
                )}
              </View>
              {list.boughtForOthers.length > 0 && (
                <GiftSection>
                  <SectionHeader
                    title={m.passes_bought_others({}, { locale })}
                    description={m.passes_bought_others_description(
                      {},
                      { locale }
                    )}
                  />
                  <GiftCards style={styles.cards}>
                    {list.boughtForOthers.map((gift) => (
                      <GiftPurchaseCard key={gift.passId} gift={gift} />
                    ))}
                  </GiftCards>
                </GiftSection>
              )}
              {AsyncResult.isSuccess(catalog) && (
                <PassOfferCards
                  heading={m.passes_buy({}, { locale })}
                  catalog={catalog.value}
                  today={today}
                />
              )}
              {previous.length > 0 && (
                <>
                  <SectionHeader title={m.passes_previous({}, { locale })} />
                  <ListGroup>
                    {previous.map((pass) => (
                      <ListRow
                        key={pass.passId}
                        label={m.passes_product_tier(
                          {
                            product:
                              pass.kind === "entry-pack"
                                ? m.passes_entry_pack({}, { locale })
                                : m.passes_unlimited({}, { locale }),
                            tier: passTierName(pass.tier, locale),
                          },
                          { locale }
                        )}
                        description={passPeriod(
                          pass.validFrom,
                          pass.lastUsableDate,
                          locale
                        )}
                        below={
                          <View style={styles.badge}>
                            <Badge
                              label={{
                                active: m.passes_active,
                                upcoming: m.passes_upcoming,
                                depleted: m.passes_depleted,
                                expired: m.passes_expired,
                                ended: m.passes_ended,
                              }[pass.status]({}, { locale })}
                              tone="neutral"
                            />
                            {pass.kind === "unlimited" &&
                              pass.renewalPath !== undefined && (
                                <Button
                                  label={m.passes_renew({}, { locale })}
                                  size="small"
                                  variant="secondary"
                                  width="content"
                                  onPress={() => {
                                    if (pass.renewalPath !== undefined)
                                      void openRenewal(pass.renewalPath);
                                  }}
                                />
                              )}
                          </View>
                        }
                      />
                    ))}
                  </ListGroup>
                </>
              )}
            </PassSections>
          );
        }}
      </AsyncView>
      <UnlimitedAutoRenewalControls
        passes={
          AsyncResult.isSuccess(passes)
            ? passes.value.held.filter((pass) => pass.kind === "unlimited")
            : []
        }
      />
    </ScrollScreen>
  );
}

/** The invitation is a private email link, never a secret to paste into the app. */
export function GiftClaimInstructions() {
  const locale = useAppLocale();
  return (
    <Text variant="caption" tone="muted">
      {m.passes_claim_gift({}, { locale })}
    </Text>
  );
}

export function GiftPurchaseCard({
  gift,
}: {
  readonly gift: CustomerPassList["boughtForOthers"][number];
}) {
  const locale = useAppLocale();
  const toast = useToast();
  const router = useRouter();
  const delivery = {
    not_sent: m.passes_delivery_not_sent,
    pending: m.passes_delivery_pending,
    sent: m.passes_delivery_sent,
    failed: m.passes_delivery_failed,
  }[gift.invitation];
  const [sending, resend] = useAtom(resendPassInvitationAtom, {
    mode: "promiseExit",
  });
  const send = async () => {
    const outcome = await resend({ passId: gift.passId, locale });
    if (Exit.isSuccess(outcome) && outcome.value.status === "queued") {
      toast.show({
        message: m.passes_invitation_queued({}, { locale }),
        tone: "confirmation",
      });
      return;
    }
    const failed = Exit.isSuccess(outcome)
      ? {
          "not-resent": m.passes_invitation_not_resent,
          unknown: m.passes_invitation_unknown,
          unavailable: m.passes_invitation_unconfirmed,
        }[outcome.value.status]
      : m.passes_invitation_unconfirmed;
    toast.show({
      message: failed({}, { locale }),
      tone: "neutral",
    });
  };
  return (
    <Card>
      <GiftDetails style={styles.gift}>
        <Text variant="headline">
          {m.passes_product_tier(
            {
              product:
                gift.product.kind === "entry-pack"
                  ? m.passes_entry_pack({}, { locale })
                  : m.passes_unlimited({}, { locale }),
              tier: passTierName(gift.product.tier, locale),
            },
            { locale }
          )}
        </Text>
        {gift.maskedHolderEmail !== undefined && (
          <Text variant="bodySmall" tone="muted">
            {gift.maskedHolderEmail}
          </Text>
        )}
        <View style={styles.badge}>
          <Badge
            tone={gift.claimed ? "positive" : "warning"}
            label={
              gift.claimed
                ? m.passes_claimed({}, { locale })
                : m.passes_unclaimed({}, { locale })
            }
          />
        </View>
        <Text variant="bodySmall" tone="muted">
          {delivery({}, { locale })}
        </Text>
        <Button
          label={m.passes_gift_order({}, { locale })}
          variant="secondary"
          size="small"
          width="content"
          onPress={() =>
            router.push({
              pathname: "/passes/purchases/[orderId]",
              params: { orderId: gift.passId },
            })
          }
        />
        {gift.product.kind === "entry-pack" && gift.canResend && (
          <Button
            label={m.passes_resend({}, { locale })}
            icon={Mail}
            variant="secondary"
            size="small"
            width="content"
            disabled={sending.waiting}
            onPress={() => void send()}
          />
        )}
      </GiftDetails>
    </Card>
  );
}

const styles = StyleSheet.create({
  cards: { gap: space.lg },
  gift: { gap: space.sm },
  badge: { alignItems: "flex-start", marginTop: space.xs },
});
