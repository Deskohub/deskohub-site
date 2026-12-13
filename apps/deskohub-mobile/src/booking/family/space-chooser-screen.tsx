import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useRouter } from "expo-router";
import { useState } from "react";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { PassOfferCards } from "../../passes/pass-offer-cards";
import { passCatalogAtom } from "../../passes/pass-reads";
import { Masthead } from "../../ui/masthead";
import { ScrollScreen } from "../../ui/scroll-screen";
import { teamTableBookingHref } from "../booking-preselection";
import { teamTableOfferingsAtom } from "../data/booking-queries";
import {
  defaultCoworkDraft,
  selectCoworkDate,
} from "../selection/cowork-selection";
import { type PragueDate, pragueToday } from "../selection/prague-date";
import { bookingClockAtom } from "./booking-clock";
import { BookingGate } from "./booking-gate";
import { BookingOfferingsView } from "./booking-offerings-view";
import { SpaceCards, SpaceCardsSkeleton } from "./space-cards";
import { spaceCardHref, spaceCards } from "./space-chooser";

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
  const [chosenDate, onDateChange] = useState<PragueDate>();
  const date =
    chosenDate !== undefined && chosenDate >= today ? chosenDate : today;
  return (
    <ScrollScreen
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
            label={m.account_loading({}, { locale })}
            offerCatalog={passOfferCatalog}
          />
        }
      >
        <BookingOfferingsView
          loading={
            <SpaceCardsSkeleton
              label={m.account_loading({}, { locale })}
              offerCatalog={passOfferCatalog}
            />
          }
          failedTitle={m.booking_spaces_load_failed({}, { locale })}
        >
          {(catalog) => (
            <>
              <SpaceCards
                cards={spaceCards(catalog.offerings)}
                locale={locale}
                today={today}
                date={date}
                onDateChange={onDateChange}
                readCoworkAvailability
                onOpen={(card, date) => router.push(spaceCardHref(card, date))}
                teamTable={
                  AsyncResult.isSuccess(teamTable) ? teamTable.value : undefined
                }
                onOpenTeamTable={(date) =>
                  router.push(teamTableBookingHref(date))
                }
              />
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
          )}
        </BookingOfferingsView>
      </BookingGate>
    </ScrollScreen>
  );
}
