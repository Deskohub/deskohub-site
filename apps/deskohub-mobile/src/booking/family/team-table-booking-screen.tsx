import type { CustomerTeamTableOfferings } from "@deskohub/workspace-customer-api";
import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import RotateCcw from "lucide-react-native/icons/rotate-ccw";
import { useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { accountAtom } from "../../customer-api/customer-data-runtime";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { Button } from "../../ui/controls";
import { Dialog } from "../../ui/dialog";
import { FieldLabel, fieldColumnStyle, fieldFrameStyles } from "../../ui/field";
import { Notice } from "../../ui/notice";
import { Skeleton, SkeletonGroup } from "../../ui/skeleton";
import { radius, space } from "../../ui/tokens";
import {
  bookingDatePreselectionOf,
  teamTablePreselectionOf,
  teamTableSeatsPreselectionOf,
} from "../booking-preselection";
import { bookCheckoutHref } from "../booking-routes";
import { checkoutRequestAtom } from "../checkout/checkout-request";
import {
  bookingQuoteAtom,
  teamTableCalendarAtom,
  teamTableOfferingsAtom,
  teamTableSlotsAtom,
} from "../data/booking-queries";
import { selectionKey } from "../selection/booking-selection";
import type { PragueDate } from "../selection/prague-date";
import { pragueToday } from "../selection/prague-date";
import {
  tableHeadcount,
  tableInvitations,
} from "../selection/team-table-people";
import {
  bookableTeamTableOpening,
  isTeamTableDateAvailable,
  openingTeamTableDraft,
  type TeamTableOpening,
  teamTableDates,
  teamTableSelection,
} from "../selection/team-table-selection";
import { BookingBar } from "../ui/booking-bar";
import { BookingSectionHeading } from "../ui/booking-section-heading";
import { BookingStepLayout } from "../ui/booking-step-layout";
import { MonthCalendar, MonthCalendarSkeleton } from "../ui/month-calendar";
import { TeamTableIllustration } from "../ui/space-illustration";
import { bookingClockAtom } from "./booking-clock";
import { unneededReadAtom } from "./booking-family-atoms";
import { bookingQueryMessage } from "./booking-family-copy";
import {
  useBookingStarted,
  useLeaveClosedSpace,
  useRestartReason,
} from "./booking-family-hooks";
import {
  type BookingRead,
  bookingReadOf,
  checkoutRequestOf,
  freshValue,
  loadedValue,
  readValue,
  restartReasonOf,
} from "./booking-family-view";
import { BookingGate } from "./booking-gate";
import { BookingReadView } from "./booking-read-view";
import { BookingStepSkeleton } from "./booking-step-skeleton";
import { chooseStyles, useChooseTracks } from "./choose-layout";
import { reservationBookingContactOf } from "./office-booking-model";
import { RestartNotice } from "./restart-notice";
import { selectionBar } from "./selection-bar";
import { teamTableBlocker } from "./team-table-booking-model";
import { teamTableCapacities } from "./team-table-offerings";
import {
  TeamTablePeopleList,
  TeamTablePeopleSkeleton,
} from "./team-table-people-list";
import { TeamTableTimeField } from "./team-table-time-field";

export function TeamTableBookingScreen() {
  useBookingStarted("table");
  const locale = useAppLocale();
  const params = useLocalSearchParams();
  return (
    <View style={styles.screen}>
      <BookingGate
        loading={
          <BookingStepSkeleton
            title={m.booking_checkout_line_team_table({}, { locale })}
          >
            <TeamTableSkeleton
              date={Option.getOrUndefined(bookingDatePreselectionOf(params))}
              seats={2}
            />
          </BookingStepSkeleton>
        }
      >
        <TeamTableCatalog />
      </BookingGate>
    </View>
  );
}

function TeamTableCatalog() {
  const locale = useAppLocale();
  const offeringsAtom = teamTableOfferingsAtom(locale);
  const catalog = bookingReadOf(useAtomValue(offeringsAtom));
  const refresh = useAtomRefresh(offeringsAtom);
  const params = useLocalSearchParams();
  const preselection = Option.getOrUndefined(teamTablePreselectionOf(params));
  const preselectedDate = Option.getOrUndefined(
    bookingDatePreselectionOf(params)
  );
  const preselectedSeats = Option.getOrUndefined(
    teamTableSeatsPreselectionOf(params)
  );
  const value = Option.getOrUndefined(readValue(catalog));
  const capacities = teamTableCapacities(value?.offerings ?? []);
  const first = capacities[0];
  const closed =
    catalog.kind === "failed"
      ? catalog.error._tag === "OfferingUnavailable"
      : catalog.kind === "loaded" && first === undefined;
  const leaving = closed && preselectedSeats !== undefined;
  useLeaveClosedSpace(leaving);
  if (value !== undefined && first !== undefined) {
    return (
      <TeamTableSelectionStep
        key={JSON.stringify([
          preselection ?? null,
          preselectedDate ?? null,
          preselectedSeats ?? null,
        ])}
        catalog={catalog}
        refreshCatalog={refresh}
        capacities={capacities}
        initialOffering={first}
        opening={bookableTeamTableOpening(
          {
            selection: preselection,
            date: preselectedDate,
            seats: preselectedSeats,
          },
          {
            maxSeats: maximumTeamTableSeats(capacities),
            bookableDates: value.bookableDates,
          }
        )}
        restarting={Option.isSome(restartReasonOf(params.restart))}
      />
    );
  }
  const skeleton = (
    <TeamTableSkeleton date={preselection?.date ?? preselectedDate} seats={2} />
  );
  return (
    <BookingStepSkeleton
      title={m.booking_checkout_line_team_table({}, { locale })}
    >
      <BookingReadView
        read={leaving ? { kind: "loading" } : catalog}
        onRetry={refresh}
        loading={skeleton}
      >
        {() => (
          <Notice
            tone="warning"
            message={m.booking_team_table_unavailable({}, { locale })}
          />
        )}
      </BookingReadView>
    </BookingStepSkeleton>
  );
}

type TeamTableOffering = CustomerTeamTableOfferings["offerings"][number];

const maximumTeamTableSeats = (capacities: ReadonlyArray<TeamTableOffering>) =>
  capacities.reduce((max, { product }) => Math.max(max, product.seats), 0);

function TeamTableSelectionStep({
  catalog,
  refreshCatalog,
  capacities,
  initialOffering,
  opening,
  restarting,
}: {
  readonly catalog: BookingRead<CustomerTeamTableOfferings>;
  readonly refreshCatalog: () => void;
  readonly capacities: ReadonlyArray<TeamTableOffering>;
  readonly initialOffering: TeamTableOffering;
  readonly opening: TeamTableOpening;
  readonly restarting: boolean;
}) {
  const locale = useAppLocale();
  const router = useRouter();
  const now = useAtomValue(bookingClockAtom);
  const request = useAtomValue(checkoutRequestAtom);
  const setCheckoutRequest = useAtomSet(checkoutRequestAtom);
  const contact = useTeamTableContact();
  const maxSeats = maximumTeamTableSeats(capacities);
  const [draft, setDraft] = useState(() => {
    const restart = restarting ? Option.getOrUndefined(request) : undefined;
    const restartedSelection =
      restart?.selection.family === "table" ? restart.selection : undefined;
    return openingTeamTableDraft(
      opening.seats,
      restartedSelection ?? opening.selection,
      restartedSelection !== undefined && restart?._tag === "Booking"
        ? restart.people
        : undefined,
      opening.date
    );
  });
  const [accessCodeModalOpen, setAccessCodeModalOpen] = useState(false);
  const offering = capacities.find(
    ({ product }) => product.seats >= draft.seats
  );
  const calendarAtom =
    offering === undefined
      ? unneededReadAtom
      : teamTableCalendarAtom({ seats: draft.seats });
  const calendarRead = bookingReadOf(useAtomValue(calendarAtom));
  const refreshCalendar = useAtomRefresh(calendarAtom);
  const calendar = Option.getOrUndefined(loadedValue(calendarRead));
  const dates = teamTableDates(calendar, draft.seats);
  const today = pragueToday(now);
  const date = draft.date;
  const hasDateToCheck =
    offering !== undefined && date !== undefined && date >= today;
  const selectedSlotsAtom = hasDateToCheck
    ? teamTableSlotsAtom({ seats: draft.seats, date })
    : unneededReadAtom;
  const canReadSlots =
    hasDateToCheck &&
    dates !== undefined &&
    isTeamTableDateAvailable(date, dates);
  const slotsRead = bookingReadOf(
    useAtomValue(canReadSlots ? selectedSlotsAtom : unneededReadAtom)
  );
  const refreshSlots = useAtomRefresh(selectedSlotsAtom);
  const model = teamTableSelection(
    draft,
    calendar,
    Option.getOrUndefined(loadedValue(slotsRead)),
    now
  );
  const selection = Option.fromNullishOr(model.selection);
  const quoteKey = model.selection && selectionKey(model.selection);
  const [settledQuoteKey, setSettledQuoteKey] = useState<string>();
  const [refreshQuoteOnReady, setRefreshQuoteOnReady] = useState(restarting);
  const lastRejectedSlot = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (quoteKey === undefined) return;
    // Team Table quotes query live inventory and spend its read budget.
    const timer = setTimeout(() => setSettledQuoteKey(quoteKey), 250);
    return () => clearTimeout(timer);
  }, [quoteKey]);
  const availabilityIsFresh =
    Option.isSome(freshValue(catalog)) &&
    Option.isSome(freshValue(calendarRead)) &&
    Option.isSome(freshValue(slotsRead));
  const quoteAtom =
    !availabilityIsFresh ||
    model.selection === undefined ||
    quoteKey !== settledQuoteKey
      ? unneededReadAtom
      : bookingQuoteAtom(model.selection, locale);
  const quoteRead = bookingReadOf(useAtomValue(quoteAtom));
  const refreshQuote = useAtomRefresh(quoteAtom);
  const cachedQuote =
    (quoteRead.kind === "loaded" && !quoteRead.refreshing) ||
    (quoteRead.kind === "failed" && !quoteRead.retrying);
  useEffect(() => {
    if (!refreshQuoteOnReady || quoteAtom === unneededReadAtom) return;
    if (cachedQuote) refreshQuote();
    setRefreshQuoteOnReady(false);
  }, [cachedQuote, quoteAtom, refreshQuote, refreshQuoteOnReady]);
  const slotRejected =
    quoteRead.kind === "failed" && quoteRead.error._tag === "SlotUnavailable";
  useEffect(() => {
    if (
      quoteKey === undefined ||
      !slotRejected ||
      lastRejectedSlot.current === quoteKey
    )
      return;
    lastRejectedSlot.current = quoteKey;
    refreshSlots();
  }, [quoteKey, refreshSlots, slotRejected]);
  const quote = Option.map(selection, () => quoteRead);
  const invitations = tableInvitations(
    draft.people,
    Option.getOrUndefined(contact)?.email
  );
  const checkout = checkoutRequestOf({
    locale,
    selection,
    blockers: invitations.valid ? [] : ["people"],
    quote: refreshQuoteOnReady ? Option.none() : freshValue(quoteRead),
    people: invitations.recipients,
  });
  const openCheckout = () => {
    if (Option.isNone(checkout)) return;
    setCheckoutRequest(checkout);
    router.push(bookCheckoutHref);
  };
  const name = initialOffering.name;
  const tracks = useChooseTracks(2);
  const dateLabel = m.booking_date_heading({}, { locale });
  const reason = teamTableBlocker(model, invitations, locale);
  const bar = selectionBar({
    from: { title: name },
    selection,
    quote,
    blocked: Option.fromNullishOr(reason),
    canContinue: Option.isSome(checkout),
    locale,
  });

  return (
    <BookingStepLayout
      step="choose"
      locale={locale}
      bar={
        <BookingBar
          locale={locale}
          summary={bar.summary}
          reason={bar.reason}
          action={
            bar.action === "retry"
              ? {
                  label: m.booking_checkout_retry({}, { locale }),
                  icon: RotateCcw,
                  onPress: refreshQuote,
                  disabled: bar.disabled,
                }
              : {
                  label: m.booking_continue({}, { locale }),
                  onPress: () => {
                    if (invitations.unemailed > 0) setAccessCodeModalOpen(true);
                    else openCheckout();
                  },
                  disabled: bar.disabled,
                }
          }
        />
      }
    >
      <Stack.Screen options={{ title: name }} />
      <TeamTableRestartNotice
        onReread={() => {
          refreshCatalog();
          refreshCalendar();
          refreshSlots();
          lastRejectedSlot.current = undefined;
          setRefreshQuoteOnReady(true);
        }}
      />
      <Notice
        tone="error"
        message={
          Option.isSome(selection) && quoteRead.kind === "failed"
            ? bookingQueryMessage(quoteRead.error, locale)
            : undefined
        }
      />
      <BookingReadView
        read={catalog}
        loading={<TeamTableSkeleton date={date} seats={draft.seats} />}
        onRetry={refreshCatalog}
        retryOnRefreshFailure
      >
        {() => (
          <>
            <TeamTableIllustration placement="hero" />
            <BookingSectionHeading
              first
              title={m.booking_office_people_heading({}, { locale })}
              aside={m.booking_office_people_of(
                {
                  count: tableHeadcount(draft.people),
                  maximum: maxSeats,
                },
                { locale }
              )}
            />
            <TeamTablePeopleList
              contact={contact}
              locale={locale}
              people={draft.people}
              maximumSeats={maxSeats}
              errors={invitations.errors}
              onChange={(people) => {
                const nextSeats = Math.max(2, tableHeadcount(people));
                setDraft((previous) =>
                  nextSeats === previous.seats
                    ? { ...previous, people }
                    : {
                        ...previous,
                        people,
                        seats: nextSeats,
                        startTime: undefined,
                        endTime: undefined,
                      }
                );
              }}
            />
            {offering === undefined ? (
              <Notice
                tone="warning"
                message={m.booking_error_offering_unavailable({}, { locale })}
              />
            ) : (
              <View style={tracks && chooseStyles.row}>
                <View style={tracks && chooseStyles.calendar}>
                  <BookingSectionHeading title={dateLabel} />
                  <BookingReadView
                    read={calendarRead}
                    loading={
                      <MonthCalendarSkeleton
                        locale={locale}
                        date={date}
                        label={m.account_loading({}, { locale })}
                      />
                    }
                    onRetry={refreshCalendar}
                    retryOnRefreshFailure
                  >
                    {() =>
                      dates !== undefined && (
                        <>
                          <MonthCalendar
                            stretch={tracks}
                            label={dateLabel}
                            locale={locale}
                            dates={
                              dates.earliest >= today
                                ? dates
                                : { ...dates, earliest: today }
                            }
                            today={today}
                            selected={date}
                            onSelect={(nextDate) =>
                              setDraft((previous) =>
                                previous.date === nextDate
                                  ? previous
                                  : {
                                      ...previous,
                                      date: nextDate,
                                      startTime: undefined,
                                      endTime: undefined,
                                    }
                              )
                            }
                            previousMonthLabel={m.booking_calendar_previous_month(
                              {},
                              { locale }
                            )}
                            nextMonthLabel={m.booking_calendar_next_month(
                              {},
                              { locale }
                            )}
                            unavailableLabel={m.booking_calendar_unavailable_day(
                              {},
                              { locale }
                            )}
                          />
                          {date !== undefined && !canReadSlots && (
                            <Notice
                              tone="warning"
                              message={m.booking_team_table_date_unavailable(
                                {},
                                { locale }
                              )}
                            />
                          )}
                        </>
                      )
                    }
                  </BookingReadView>
                </View>
                <View style={[styles.details, tracks && chooseStyles.track]}>
                  {calendarRead.kind === "loading" && hasDateToCheck && (
                    <TeamTableTimesSkeleton />
                  )}
                  {canReadSlots && (
                    <BookingReadView
                      read={slotsRead}
                      loading={<TeamTableTimesSkeleton />}
                      onRetry={refreshSlots}
                      retryOnRefreshFailure
                    >
                      {() =>
                        model.starts.length === 0 ? (
                          <Notice
                            tone="warning"
                            message={m.booking_team_table_no_times(
                              {},
                              { locale }
                            )}
                          />
                        ) : (
                          <View style={styles.times}>
                            <TeamTableTimeField
                              key={`start:${draft.seats}:${date}`}
                              label={m.booking_team_table_start({}, { locale })}
                              locale={locale}
                              times={model.starts}
                              selected={draft.startTime}
                              onSelect={(startTime) =>
                                setDraft((previous) =>
                                  previous.startTime === startTime
                                    ? previous
                                    : {
                                        ...previous,
                                        startTime,
                                        endTime: undefined,
                                      }
                                )
                              }
                            />
                            <TeamTableTimeField
                              key={`end:${draft.seats}:${date}:${draft.startTime}`}
                              label={m.booking_team_table_end({}, { locale })}
                              locale={locale}
                              times={model.ends}
                              startTime={draft.startTime}
                              selected={draft.endTime}
                              onSelect={(endTime) =>
                                setDraft((previous) => ({
                                  ...previous,
                                  endTime,
                                }))
                              }
                            />
                          </View>
                        )
                      }
                    </BookingReadView>
                  )}
                </View>
              </View>
            )}
          </>
        )}
      </BookingReadView>
      <Dialog
        visible={accessCodeModalOpen}
        title={m.booking_team_table_access_code_modal_title({}, { locale })}
        body={m.booking_team_table_unemailed_note(
          { count: invitations.unemailed },
          { locale }
        )}
        onDismiss={() => setAccessCodeModalOpen(false)}
        actions={
          <>
            <Button
              variant="secondary"
              label={m.navigation_back({}, { locale })}
              onPress={() => setAccessCodeModalOpen(false)}
            />
            <Button
              label={m.booking_team_table_access_acknowledge({}, { locale })}
              disabled={Option.isNone(checkout)}
              onPress={() => {
                setAccessCodeModalOpen(false);
                openCheckout();
              }}
            />
          </>
        }
      />
    </BookingStepLayout>
  );
}

function TeamTableRestartNotice({
  onReread,
}: {
  readonly onReread: () => void;
}) {
  return (
    <RestartNotice
      reason={useRestartReason(onReread, { refreshOnOpen: true })}
    />
  );
}

function useTeamTableContact() {
  return Option.flatMap(
    AsyncResult.value(useAtomValue(accountAtom)),
    reservationBookingContactOf
  );
}

function TeamTableSkeleton({
  date,
  seats,
}: {
  readonly seats: number;
  readonly date: PragueDate | undefined;
}) {
  const locale = useAppLocale();
  const tracks = useChooseTracks(2);
  const label = m.account_loading({}, { locale });
  const contact = useTeamTableContact();
  return (
    <>
      <TeamTableIllustration placement="hero" />
      <BookingSectionHeading
        first
        title={m.booking_office_people_heading({}, { locale })}
      />
      <TeamTablePeopleSkeleton
        contact={contact}
        locale={locale}
        seats={seats}
      />
      <View style={tracks && chooseStyles.row}>
        <View style={tracks && chooseStyles.calendar}>
          <BookingSectionHeading
            title={m.booking_date_heading({}, { locale })}
          />
          <MonthCalendarSkeleton locale={locale} label={label} date={date} />
        </View>
        <View style={[styles.details, tracks && chooseStyles.track]}>
          {date !== undefined && <TeamTableTimesSkeleton />}
        </View>
      </View>
    </>
  );
}

function TeamTableTimesSkeleton() {
  const locale = useAppLocale();
  return (
    <SkeletonGroup label={m.account_loading({}, { locale })}>
      <View style={styles.times}>
        {[
          m.booking_team_table_start({}, { locale }),
          m.booking_team_table_end({}, { locale }),
        ].map((label) => (
          <View key={label} style={fieldColumnStyle}>
            <FieldLabel label={label} />
            <Skeleton
              width="100%"
              height={fieldFrameStyles.base.minHeight}
              radius={radius.field}
            />
          </View>
        ))}
      </View>
    </SkeletonGroup>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  details: { paddingTop: space.lg },
  billingNote: { paddingTop: space.sm },
  times: { gap: space.md },
});
