import type { CustomerReservationOrderId } from "@deskohub/workspace-customer-api";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import type { AuthSessionState } from "../../auth/auth-session-state";
import type { AppLocale } from "../../i18n/app-locale";
import type { WithdrawalScreenState } from "./withdrawal-screen-state";

/** The page outside the signed-in screens that tells of a cut-off. */
export const withdrawalCutOffHref = "/withdrawal-by-email";

/** The withdrawal on screen, unless the server is known to have it. */
interface OpenWithdrawal {
  readonly orderId: CustomerReservationOrderId;
  /** The language the customer reads it in. */
  readonly locale: AppLocale;
}

// Outside React, since the screen unmounts as its session ends. In memory
// only: it names an order, and nothing shows it.
let openWithdrawal: OpenWithdrawal | undefined;

const isReceived = (state: WithdrawalScreenState) =>
  state._tag === "Received" ||
  state._tag === "Recorded" ||
  (state._tag === "Refused" && state.reason === "already_withdrawn");

/** Remembers the withdrawal on screen while the screen is mounted. */
export const useOpenWithdrawal = (
  orderId: CustomerReservationOrderId,
  locale: AppLocale,
  state: WithdrawalScreenState
) => {
  const received = isReceived(state);
  useLayoutEffect(() => {
    openWithdrawal = received ? undefined : { orderId, locale };
  }, [orderId, locale, received]);
  useEffect(
    () => () => {
      openWithdrawal = undefined;
    },
    []
  );
};

/** A withdrawal the end of its session cut off. */
export interface WithdrawalCutOff {
  readonly accountId: string;
  readonly orderId: CustomerReservationOrderId;
  readonly locale: AppLocale;
  /** The page has told the customer; from then on sign-in is next. */
  readonly told: boolean;
}

interface WithdrawalCutOffControls {
  readonly cutOff: WithdrawalCutOff | undefined;
  readonly markTold: () => void;
  readonly forget: () => void;
}

/**
 * Follows the session at the root: when it ends under a withdrawal the
 * customer has open, that withdrawal was cut off, until they are back at its
 * reservation. Another account signing in drops it.
 */
export const useWithdrawalCutOffState = (
  session: AuthSessionState
): WithdrawalCutOffControls => {
  const accountId =
    session.status === "signed-in" ? session.user.id : undefined;
  const [lastAccountId, setLastAccountId] = useState(accountId);
  const [cutOff, setCutOff] = useState<WithdrawalCutOff>();
  if (accountId !== lastAccountId) {
    setLastAccountId(accountId);
    if (accountId === undefined && lastAccountId !== undefined) {
      setCutOff(
        openWithdrawal && {
          accountId: lastAccountId,
          ...openWithdrawal,
          told: false,
        }
      );
    } else if (cutOff !== undefined && cutOff.accountId !== accountId) {
      setCutOff(undefined);
    }
  }
  const markTold = useCallback(
    () => setCutOff((current) => current && { ...current, told: true }),
    []
  );
  const forget = useCallback(() => setCutOff(undefined), []);
  return useMemo(
    () => ({ cutOff, markTold, forget }),
    [cutOff, markTold, forget]
  );
};

export const WithdrawalCutOffContext = createContext<WithdrawalCutOffControls>({
  cutOff: undefined,
  markTold: () => undefined,
  forget: () => undefined,
});

/**
 * The reservation whose withdrawal was cut off, once, for the first screen
 * after the same account signed in again.
 */
export const useCutOffReservation = () => {
  const { cutOff, forget } = useContext(WithdrawalCutOffContext);
  const [orderId] = useState(cutOff?.orderId);
  useEffect(forget, [forget]);
  return orderId;
};
