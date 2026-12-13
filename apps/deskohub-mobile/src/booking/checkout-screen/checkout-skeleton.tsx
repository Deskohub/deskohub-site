import { StyleSheet, View } from "react-native";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { Card } from "../../ui/card";
import { radioGroupStyle } from "../../ui/radio-card";
import { ScrollScreen } from "../../ui/scroll-screen";
import { Skeleton, SkeletonGroup } from "../../ui/skeleton";
import { radius, space } from "../../ui/tokens";
import { QuietUpdateOffer } from "../../updates/update-offer-card";
import type { CheckoutRequest } from "../checkout/checkout-flow";
import { isEntryPassBooking } from "../selection/booking-selection";
import { BookingBar } from "../ui/booking-bar";
import { BookingSectionHeading } from "../ui/booking-section-heading";
import { BookingSteps } from "../ui/booking-steps";
import { quotedBarSummary } from "../ui/booking-summary";
import { checkoutTrackStyles, useCheckoutLayout } from "./checkout-layout";

export function CheckoutSkeleton({
  request,
}: {
  readonly request: CheckoutRequest;
}) {
  const locale = useAppLocale();
  const { contentWidth } = useCheckoutLayout();
  const split = contentWidth === "wide";
  const retry = request._tag === "PaymentRetry";
  const holderOnly = isEntryPassBooking(request.selection);
  return (
    <>
      <BookingSteps
        current={retry ? "pay" : "details"}
        locale={locale}
        contentWidth={contentWidth}
      />
      <ScrollScreen contentWidth={contentWidth}>
        <QuietUpdateOffer backdrop="paper" />
        <SkeletonGroup label={m.booking_checkout_starting({}, { locale })}>
          {retry ? (
            <Skeleton width="100%" height={76} />
          ) : (
            !holderOnly &&
            Boolean(request.quote.websiteSelectionPath) && (
              <Skeleton width="100%" height={48} />
            )
          )}
          <View style={split && checkoutTrackStyles.container}>
            <View style={split && checkoutTrackStyles.track}>
              <BookingSectionHeading
                first={!retry}
                title={
                  retry
                    ? m.booking_review_booking_heading({}, { locale })
                    : m.booking_details_who_heading({}, { locale })
                }
              />
              {!retry && !holderOnly && (
                <Skeleton width="100%" height={122} radius={radius.group} />
              )}
              <View style={styles.summary}>
                <Card padding="none">
                  <View style={styles.row}>
                    {!retry && <Skeleton width={44} height={44} radius={22} />}
                    <View style={styles.lines}>
                      <Skeleton width="60%" height={20} />
                      <Skeleton width="88%" height={16} />
                      <Skeleton width="54%" height={16} />
                    </View>
                  </View>
                </Card>
              </View>
            </View>
            <View style={split && checkoutTrackStyles.track}>
              <BookingSectionHeading
                first={split && !retry}
                title={
                  retry
                    ? m.booking_review_price_heading({}, { locale })
                    : m.booking_details_invoice_heading({}, { locale })
                }
              />
              {retry ? (
                <Skeleton width="100%" height={144} radius={radius.group} />
              ) : (
                <View style={radioGroupStyle}>
                  <Skeleton width="100%" height={56} radius={radius.field} />
                  <Skeleton width="100%" height={76} radius={radius.field} />
                  <Skeleton width="100%" height={76} radius={radius.field} />
                </View>
              )}
            </View>
          </View>
        </SkeletonGroup>
      </ScrollScreen>
      <BookingBar
        contentWidth={contentWidth}
        locale={locale}
        summary={
          retry
            ? undefined
            : quotedBarSummary(
                request.selection,
                request.quote,
                locale,
                request
              )
        }
        action={{
          label: retry
            ? m.booking_checkout_starting({}, { locale })
            : m.booking_details_continue({}, { locale }),
          disabled: true,
          onPress: () => undefined,
        }}
      />
    </>
  );
}
const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: 14,
  },
  lines: { flex: 1, gap: space.sm },
  summary: { marginTop: space.sm },
});
