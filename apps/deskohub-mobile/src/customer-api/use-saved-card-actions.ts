import type { CustomerLocale } from "@deskohub/workspace-customer-api";
import { useAtomSet } from "@effect/atom-react";
import { Effect, Exit } from "effect";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { bookingServicesLayer } from "../booking/data/booking-services-layer";
import { useAppLocale } from "../i18n/locale-context";
import { customerDataRuntime } from "./customer-data-runtime";
import { refreshAfterWrite } from "./customer-request";
import {
  enrollSavedCard,
  removeSavedCardAtom,
  type SavedCardEnrollmentOutcome,
  savedCardsAtom,
  verifySavedCardAtom,
} from "./saved-cards";

const enrollSavedCardAtom = customerDataRuntime.fn(
  (locale: CustomerLocale, get) =>
    enrollSavedCard(locale).pipe(
      Effect.provide(get(bookingServicesLayer)),
      refreshAfterWrite(get, [savedCardsAtom])
    )
);

export const useSavedCardActions = (
  onReturn: (outcome: SavedCardEnrollmentOutcome) => void
) => {
  const locale = useAppLocale();
  const start = useAtomSet(enrollSavedCardAtom, { mode: "promiseExit" });
  const removeCard = useAtomSet(removeSavedCardAtom, { mode: "promiseExit" });
  const verify = useAtomSet(verifySavedCardAtom, { mode: "promiseExit" });
  const active = useRef(false);
  const [busy, setBusy] = useState(false);
  const { enrollment, cancelled } = useLocalSearchParams();
  const handled = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (
      typeof enrollment !== "string" ||
      !/^dhcard[0-9a-f]{12}$/.test(enrollment) ||
      handled.current === enrollment
    )
      return;
    handled.current = enrollment;
    router.setParams({ enrollment: undefined, cancelled: undefined });
    // An open native auth session verifies its original order itself.
    if (active.current) return;
    active.current = true;
    setBusy(true);
    void verify({ orderId: enrollment, cancelled: cancelled === "1" }).then(
      (exit) => {
        active.current = false;
        setBusy(false);
        onReturn(Exit.isSuccess(exit) ? exit.value : "failed");
      }
    );
  }, [enrollment, cancelled, onReturn, verify]);

  const run = async <A>(
    operation: () => Promise<A>,
    fallback: A
  ): Promise<A> => {
    if (active.current) return fallback;
    active.current = true;
    setBusy(true);
    try {
      return await operation();
    } finally {
      active.current = false;
      setBusy(false);
    }
  };
  return {
    busy,
    enroll: () =>
      run<SavedCardEnrollmentOutcome>(async () => {
        const result = await start(locale);
        return Exit.isSuccess(result) ? result.value : "failed";
      }, "failed"),
    remove: (contractId: string) =>
      run(async () => {
        const result = await removeCard(contractId);
        return Exit.isSuccess(result) ? result.value : "failed";
      }, "failed"),
  };
};
