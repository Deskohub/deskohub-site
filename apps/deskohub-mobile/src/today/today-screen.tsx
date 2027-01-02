import { useAtomMount, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { DateTime, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { useRouter } from "expo-router";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import MapPin from "lucide-react-native/icons/map-pin";
import type { ReactNode } from "react";
import { Image, Pressable, StyleSheet, View } from "react-native";
import { reservationsAccess } from "../account/account-gating";
import { AccessPinButton } from "../account/reservations/access-pin-button";
import {
  BookingTicket,
  BookingTicketSkeleton,
} from "../account/reservations/booking-ticket";
import {
  countdownText,
  ticketBadge,
} from "../account/reservations/booking-ticket-text";
import {
  establishmentAtom,
  openDirections,
} from "../account/reservations/establishment";
import { invitedReservationsAtom } from "../account/reservations/invited-reservations";
import { PinOfflineNote } from "../account/reservations/pin-offline-note";
import { useRefreshReservationsOnReturn } from "../account/reservations/refresh-on-return";
import { reservationProductTitle } from "../account/reservations/reservation-labels";
import {
  type NextAccess,
  nextReservationView,
  type ReservationListRow,
  reservationStatusTarget,
} from "../account/reservations/reservation-list-model";
import {
  InvitedReservations,
  ReservationsGate,
  useReservationPasses,
} from "../account/reservations/reservations-list-screen";
import {
  type ReservationsList,
  reservationHistoryAtom,
  reservationsListAtom,
  savedReservationsAtom,
  savedReservationsBeforeAccountAtom,
} from "../account/reservations/reservations-list-state";
import {
  bookHref,
  orderStatusHref,
  reservationsHref,
} from "../booking/booking-routes";
import { bookingQuoteAtom } from "../booking/data/booking-queries";
import { bookingClockAtom } from "../booking/family/booking-clock";
import { TodaySpaces } from "../booking/family/space-chooser-screen";
import type { BookingSelection } from "../booking/selection/booking-selection";
import { pragueToday } from "../booking/selection/prague-date";
import { formatPragueDate } from "../booking/ui/prague-date-format";
import { AsyncView, viewErrorOf } from "../customer-api/async-view";
import { accountAtom } from "../customer-api/customer-data-runtime";
import { isUnreachableViewError } from "../customer-api/customer-view-error";
import type { AppLocale } from "../i18n/app-locale";
import { formatInstant } from "../i18n/date-time-format";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { formatMoney } from "../i18n/money-format";
import { HeldEntryPackCard } from "../passes/held-pass-cards";
import { bookWithEntryPackHref } from "../passes/pass-routes";
import { UnlimitedPeriodItem } from "../passes/unlimited-period-item";
import { Card } from "../ui/card";
import { Button } from "../ui/controls";
import { Icon } from "../ui/icon";
import { Masthead } from "../ui/masthead";
import { Notice } from "../ui/notice";
import { ScrollScreen } from "../ui/scroll-screen";
import { Skeleton, SkeletonGroup } from "../ui/skeleton";
import { Text } from "../ui/text";
import { color, radius, space, touchTarget } from "../ui/tokens";
import { useViewport } from "../ui/viewport";
import { nextDesk, repeatHref, visitsAt } from "./visits";

export function TodayScreen() {
  useAtomMount(savedReservationsAtom);
  const account = useAtomValue(accountAtom);
  const access = Option.getOrUndefined(
    Option.map(AsyncResult.value(account), reservationsAccess)
  );
  if (access && access.kind !== "available")
    return <ReservationsGate access={access} inDetailRoute={false} />;
  return <TodayVisits available={access !== undefined} />;
}

function TodayVisits({ available }: { readonly available: boolean }) {
  const locale = useAppLocale();
  const now = useAtomValue(bookingClockAtom);
  const list = useAtomValue(
    available ? reservationsListAtom : savedReservationsBeforeAccountAtom
  );
  const refreshAccount = useAtomRefresh(accountAtom);
  const refreshHistory = useAtomRefresh(reservationHistoryAtom);
  const refreshInvited = useAtomRefresh(invitedReservationsAtom);
  const passes = useReservationPasses(available);
  useRefreshReservationsOnReturn(available);
  const refresh = () => {
    if (available) refreshHistory();
    else refreshAccount();
    refreshInvited();
    passes.refresh();
  };
  const title = formatPragueDate(pragueToday(now), locale, {
    weekday: "short",
    day: "numeric",
    month: "long",
  });
  // Keep a guest or membership entry action ahead of a suggestion to book.
  const accessFirst = Option.exists(
    AsyncResult.value(list),
    ({ groups }) => !visitsAt(groups, now).active
  );
  const accessCards = (
    <>
      {passes.initial && <VisitActionSkeleton />}
      {passes.unlimited
        .filter((p) => p.status === "active")
        .map((pass) => (
          <UnlimitedPeriodItem key={pass.passId} pass={pass} />
        ))}
      <InvitedReservations currentOnly />
    </>
  );
  return (
    <ScrollScreen
      contentWidth="wide"
      masthead={<Masthead branded title={title} contentWidth="wide" />}
      refreshing={
        (list.waiting && !AsyncResult.isInitial(list)) || passes.refreshing
      }
      onRefresh={refresh}
    >
      {accessFirst && accessCards}
      <AsyncView
        result={list}
        onRetry={refresh}
        errorTitle={m.reservations_load_failed_title({}, { locale })}
        loading={<VisitOverviewSkeleton />}
      >
        {(data) => (
          <VisitOverview
            list={data}
            now={now}
            unreachable={
              AsyncResult.isFailure(list) &&
              isUnreachableViewError(viewErrorOf(list.cause))
            }
          />
        )}
      </AsyncView>
      {!accessFirst && accessCards}
      {passes.failed && (
        <Notice tone="error" message={m.passes_load_failed({}, { locale })} />
      )}
      <EntryPacks passes={passes} />
      {available &&
        AsyncResult.isSuccess(list) &&
        Option.isNone(list.value.savedAt) && (
          <EmptyDaySpaces list={list.value} now={now} />
        )}
    </ScrollScreen>
  );
}

function EmptyDaySpaces({
  list,
  now,
}: {
  readonly list: ReservationsList;
  readonly now: Date;
}) {
  const { first, repeat, pending } = visitsAt(list.groups, now);
  return first || repeat || pending ? null : (
    <TodaySpaces today={pragueToday(now)} />
  );
}

function EntryPacks({
  passes,
}: {
  readonly passes: ReturnType<typeof useReservationPasses>;
}) {
  const router = useRouter();
  return (
    <>
      {passes.held?.map((pass) =>
        pass.kind === "entry-pack" &&
        pass.status === "active" &&
        pass.entriesLeft > 0 ? (
          <HeldEntryPackCard
            key={pass.passId}
            pack={pass}
            onBook={() => router.push(bookWithEntryPackHref(pass.passId))}
          />
        ) : null
      )}
    </>
  );
}

function VisitColumns({ children }: { readonly children: ReactNode }) {
  const { availableWidth, fontScale } = useViewport();
  return (
    <View
      style={[styles.group, availableWidth >= 740 * fontScale && styles.split]}
    >
      {children}
    </View>
  );
}

function VisitActionSkeleton() {
  const locale = useAppLocale();
  return (
    <SkeletonGroup label={m.account_loading({}, { locale })}>
      <Card>
        <Skeleton width="52%" height={24} />
        <View style={styles.summary}>
          <Skeleton width="72%" height={20} />
        </View>
        <Skeleton width="100%" height={touchTarget} radius={radius.pill} />
      </Card>
    </SkeletonGroup>
  );
}

function VisitOverviewSkeleton() {
  const locale = useAppLocale();
  const label = m.account_loading({}, { locale });
  return (
    <VisitColumns>
      <View style={styles.track}>
        <BookingTicketSkeleton label={label} stub="visit" />
        <DirectionsSkeleton />
      </View>
      <View style={styles.track}>
        <VisitActionSkeleton />
      </View>
    </VisitColumns>
  );
}

function VisitOverview({
  list,
  now,
  unreachable,
}: {
  readonly list: ReservationsList;
  readonly now: Date;
  readonly unreachable: boolean;
}) {
  const locale = useAppLocale();
  const router = useRouter();
  const { first, other, repeat, pending } = visitsAt(list.groups, now);
  const date = pragueToday(now);
  const desk = repeat && nextDesk(repeat, date);
  return (
    <>
      <VisitColumns>
        {first && (
          <View style={styles.track}>
            <VisitTicket
              row={first}
              fresh={Option.isNone(list.savedAt)}
              unreachable={unreachable}
            />
          </View>
        )}
        <View style={[styles.track, styles.group]}>
          {pending && (
            <Card>
              <Text variant="bodyStrong">
                {reservationProductTitle(pending.row.product, locale)}
              </Text>
              <Button
                label={m.booking_checkout_show_status({}, { locale })}
                onPress={() => router.push(orderStatusHref(pending.orderId))}
              />
            </Card>
          )}
          {other.length > 0 && (
            <Button
              variant="secondary"
              label={m.account_tab_reservations({}, { locale })}
              onPress={() => router.navigate(reservationsHref)}
            />
          )}
          {!pending && repeat && (
            <Card>
              <Text variant="headline" role="heading">
                {m.reservations_book_again({}, { locale })}
              </Text>
              <View style={styles.summary}>
                <Text variant="body">
                  {reservationProductTitle(repeat.product, locale)}
                </Text>
                {desk && <DeskQuote selection={desk} />}
              </View>
              <Button
                variant={first ? "secondary" : "primary"}
                icon={ChevronRight}
                iconPlacement="end"
                label={
                  desk
                    ? m.today_review_booking({}, { locale })
                    : m.navigation_reserve({}, { locale })
                }
                onPress={() => router.push(repeatHref(repeat, date))}
              />
              {desk && (
                <Button
                  variant="text"
                  label={m.today_choose_another({}, { locale })}
                  onPress={() => router.navigate(bookHref)}
                />
              )}
            </Card>
          )}
          {!pending &&
            !repeat &&
            (first ? (
              <Card>
                <FindSpaceButton />
              </Card>
            ) : (
              <Card>
                <View style={styles.group}>
                  <Directions venue />
                  <FindSpaceButton />
                </View>
              </Card>
            ))}
        </View>
      </VisitColumns>
      {Option.isSome(list.savedAt) && (
        <Notice
          tone="info"
          message={m.reservations_last_updated(
            { time: formatInstant(list.savedAt.value, locale, "date-time") },
            { locale }
          )}
        />
      )}
    </>
  );
}

function DeskQuote({ selection }: { readonly selection: BookingSelection }) {
  const locale = useAppLocale();
  const quote = useAtomValue(bookingQuoteAtom(selection, locale));
  const amount = AsyncResult.isSuccess(quote)
    ? formatMoney(quote.value.summary.total, locale)
    : undefined;
  return (
    <View style={styles.quote}>
      <Text variant="bodySmall" tone="muted">
        {formatPragueDate(selection.date, locale)}
      </Text>
      {AsyncResult.isInitial(quote) && <Skeleton width={72} height={16} />}
      {amount && (
        <Text variant="bodyStrong" numeric>
          {amount}
        </Text>
      )}
    </View>
  );
}

function DirectionsSkeleton() {
  return (
    <View aria-hidden style={styles.directions}>
      <Skeleton width={20} height={20} radius={10} />
      <Skeleton width="68%" height={16} />
    </View>
  );
}

/** What stands under the visit's PIN button, if it has one. */
const visitPinHint = (access: NextAccess, locale: AppLocale) => {
  switch (access._tag) {
    case "Ready":
      return access.hint;
    case "Pin":
      return m.reservations_pin_needs_connection({}, { locale });
    default:
      return undefined;
  }
};

function VisitTicket({
  row,
  fresh,
  unreachable,
}: {
  readonly row: ReservationListRow;
  readonly fresh: boolean;
  readonly unreachable: boolean;
}) {
  const locale = useAppLocale();
  const router = useRouter();
  const visit = nextReservationView(row, DateTime.nowUnsafe(), locale, {
    fresh,
    unreachable,
  });
  const order = Option.getOrUndefined(reservationStatusTarget(row));
  const open = order ? () => router.push(orderStatusHref(order)) : undefined;
  const pinHint = visitPinHint(visit.access, locale);
  return (
    <>
      <BookingTicket
        title={visit.title}
        date={Option.getOrUndefined(visit.date)}
        lines={[visit.when]}
        badge={ticketBadge(visit.badge, locale)}
        lead={Option.getOrUndefined(
          Option.map(visit.countdown, (c) => ({
            kind: "countdown" as const,
            text: countdownText(c, locale),
          }))
        )}
        onPress={open}
      >
        {order &&
          (visit.access._tag === "Pin" || visit.access._tag === "Ready") && (
            <AccessPinButton orderId={order} />
          )}
        {order && pinHint !== undefined && (
          <Text variant="hint" style={styles.centred}>
            {pinHint}
          </Text>
        )}
        {visit.access._tag === "Offline" && <PinOfflineNote />}
        {open && (
          <Button
            variant={visit.access._tag === "AfterPayment" ? "primary" : "text"}
            label={
              visit.access._tag === "AfterPayment"
                ? m.booking_checkout_show_status({}, { locale })
                : m.today_visit_details({}, { locale })
            }
            icon={ChevronRight}
            iconPlacement="end"
            onPress={open}
          />
        )}
      </BookingTicket>
      <Directions />
    </>
  );
}

function FindSpaceButton() {
  const locale = useAppLocale();
  const router = useRouter();
  return (
    <Button
      label={m.navigation_reserve({}, { locale })}
      onPress={() => router.navigate(bookHref)}
    />
  );
}

function Directions({ venue = false }: { readonly venue?: boolean }) {
  const locale = useAppLocale();
  const establishment = useAtomValue(establishmentAtom);
  const place = Option.getOrUndefined(AsyncResult.value(establishment));
  if (venue && AsyncResult.isInitial(establishment))
    return (
      <View style={styles.venue} aria-hidden>
        <Skeleton width={72} height={72} radius={radius.tile} />
        <View style={[styles.address, styles.group]}>
          <Skeleton width="70%" height={20} />
          <Skeleton width="95%" height={16} />
        </View>
        <Skeleton width={22} height={22} radius={radius.disc} />
      </View>
    );
  if (venue && place)
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={m.reservations_access_directions({}, { locale })}
        accessibilityHint={place.formattedAddress}
        onPress={() => openDirections(place)}
        style={styles.venue}
      >
        <Image
          aria-hidden
          source={require("../../assets/images/sign-in-hero.jpg")}
          resizeMode="cover"
          style={styles.thumbnail}
        />
        <View style={styles.address}>
          <Text variant="headline">{place.name}</Text>
          <Text variant="bodySmall" tone="muted">
            {place.formattedAddress}
          </Text>
        </View>
        <Icon icon={MapPin} size={22} color={color.action} />
      </Pressable>
    );
  return (
    <>
      {AsyncResult.isInitial(establishment) && <DirectionsSkeleton />}
      {place && (
        <Button
          variant="quiet"
          icon={MapPin}
          label={place.formattedAddress}
          accessibilityLabel={m.reservations_access_directions({}, { locale })}
          onPress={() => openDirections(place)}
        />
      )}
    </>
  );
}
const styles = StyleSheet.create({
  venue: { flexDirection: "row", alignItems: "center", gap: space.md },
  thumbnail: { width: 72, height: 72, borderRadius: radius.tile },
  address: { flex: 1 },
  directions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
    minHeight: touchTarget,
  },
  quote: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    justifyContent: "space-between",
    gap: space.xs,
  },
  group: { gap: space.md },
  track: { flexGrow: 1, flexShrink: 1, minWidth: 0 },
  split: { flexDirection: "row", alignItems: "flex-start" },
  summary: { marginVertical: space.md },
  centred: { textAlign: "center" },
});
