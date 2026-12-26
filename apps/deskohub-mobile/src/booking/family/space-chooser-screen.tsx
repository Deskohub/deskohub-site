import { useAtomValue } from "@effect/atom-react";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { PassOfferCards } from "../../passes/pass-offer-cards";
import { passCatalogAtom } from "../../passes/pass-reads";
import { Masthead } from "../../ui/masthead";
import { ScrollScreen } from "../../ui/scroll-screen";
import {
  bookingDatePreselectionOf,
  teamTableBookingHref,
} from "../booking-preselection";
import { teamTableOfferingsAtom } from "../data/booking-queries";
import {
  defaultCoworkDraft,
  selectCoworkDate,
} from "../selection/cowork-selection";
import { type PragueDate, pragueToday } from "../selection/prague-date";
import { bookingClockAtom } from "./booking-clock";
import { BookingGate } from "./booking-gate";
import { BookingOfferingsView } from "./booking-offerings-view";
import {
  includesDay,
  SpaceCards,
  SpaceCardsSkeleton,
  spaceDates,
} from "./space-cards";
import { type SpaceCard, spaceCardHref, spaceCards } from "./space-chooser";

/**
 * The Book tab's root: under its masthead, a card for each space the
 * catalog offers, with today's advertised "from" price, for an account that
 * can book.
 */
export function SpaceChooserScreen() {
  const locale = useAppLocale();
  const router = useRouter();
  const passes = useAtomValue(passCatalogAtom);
  const passOfferCatalog = AsyncResult.isSuccess(passes)
    ? passes.value
    : undefined;
  const teamTable = useAtomValue(teamTableOfferingsAtom(locale));
  const now = useAtomValue(bookingClockAtom);
  const today = pragueToday(now);
  const team = AsyncResult.isSuccess(teamTable) ? teamTable.value : undefined;
  const chosenDate = Option.getOrUndefined(
    bookingDatePreselectionOf(useLocalSearchParams())
  );
  const spacesOnDate = (cards: ReadonlyArray<SpaceCard>) => {
    const date =
      chosenDate && includesDay(spaceDates(today, cards, team), chosenDate)
        ? chosenDate
        : today;
    return {
      date,
      spaces: (
        <SpaceCards
          cards={cards}
          locale={locale}
          today={today}
          date={date}
          onDateChange={(date) => router.setParams({ date })}
          readCoworkAvailability
          onOpen={(card, date) => router.push(spaceCardHref(card, date))}
          teamTable={team}
          onOpenTeamTable={(date) => router.push(teamTableBookingHref(date))}
        />
      ),
    };
  };
  return (
    <ScrollScreen
      overlap={false}
      contentWidth="wide"
      masthead={
        <Masthead
          contentWidth="wide"
          title={m.navigation_reserve({}, { locale })}
          branded
        />
      }
    >
      <BookingGate
        loading={
          <SpaceCardsSkeleton
            locale={locale}
            label={m.account_loading({}, { locale })}
            offerCatalog={passOfferCatalog}
          />
        }
      >
        <BookingOfferingsView
          loading={
            <SpaceCardsSkeleton
              locale={locale}
              label={m.account_loading({}, { locale })}
              offerCatalog={passOfferCatalog}
            />
          }
          failedTitle={m.booking_spaces_load_failed({}, { locale })}
          withoutCatalog={
            team?.offerings.length ? spacesOnDate([]).spaces : null
          }
        >
          {(catalog) => {
            const { date, spaces } = spacesOnDate(
              spaceCards(catalog.offerings)
            );
            return (
              <>
                {spaces}
                {AsyncResult.isSuccess(passes) && (
                  <PassOfferCards
                    catalog={passes.value}
                    draft={selectCoworkDate(
                      defaultCoworkDraft(catalog.offerings),
                      date
                    )}
                    today={today}
                    heading={m.passes_offers_heading({}, { locale })}
                  />
                )}
              </>
            );
          }}
        </BookingOfferingsView>
      </BookingGate>
    </ScrollScreen>
  );
}

export function TodaySpaces({ today }: { readonly today: PragueDate }) {
  const locale = useAppLocale();
  const router = useRouter();
  const teamTable = useAtomValue(teamTableOfferingsAtom(locale));
  const team = AsyncResult.isSuccess(teamTable) ? teamTable.value : undefined;
  const spaces = (cards: ReadonlyArray<SpaceCard>) => (
    <SpaceCards
      cards={cards}
      locale={locale}
      today={today}
      date={today}
      readCoworkAvailability
      onOpen={(card, day) => router.push(spaceCardHref(card, day))}
      teamTable={team}
      onOpenTeamTable={(day) => router.push(teamTableBookingHref(day))}
    />
  );
  return (
    <BookingOfferingsView
      loading={
        <SpaceCardsSkeleton
          label={m.account_loading({}, { locale })}
          locale={locale}
          showDates={false}
        />
      }
      failedTitle={m.booking_spaces_load_failed({}, { locale })}
      withoutCatalog={team?.offerings.length ? spaces([]) : null}
    >
      {(catalog) => spaces(spaceCards(catalog.offerings))}
    </BookingOfferingsView>
  );
}
