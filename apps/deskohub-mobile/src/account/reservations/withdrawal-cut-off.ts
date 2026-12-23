import type { CustomerReservationOrderId } from "@deskohub/workspace-customer-api";
import { Option } from "effect";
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

/** The withdrawal on screen, as far as the server has answered. */
interface OpenWithdrawal {
  readonly orderId: CustomerReservationOrderId;
  /** The language the customer reads it in. */
  readonly locale: AppLocale;
  /** Whether the server may hold it by the last settled confirmation. */
  readonly settledUnknown: boolean;
  /** The same, counting a confirmation still on its way. */
  readonly unknown: boolean;
}

// Outside React, since the screen unmounts as its session ends. In memory
// only: it names an order, and nothing shows it.
let openWithdrawal: OpenWithdrawal | undefined;

/** Whether the server may hold the withdrawal; none once it is received. */
const standing = (
  state: WithdrawalScreenState,
  settledUnknown: boolean
): Option.Option<Pick<OpenWithdrawal, "settledUnknown" | "unknown">> => {
  const settled = (unknown: boolean) =>
    Option.some({ settledUnknown: unknown, unknown });
  switch (state._tag) {
    case "Received":
    case "Recorded":
      return Option.none();
    case "Refused":
      return state.reason === "already_withdrawn"
        ? Option.none()
        : settled(settledUnknown);
    case "NotReceived":
      return settled(false);
    case "Statement": {
      if (state.pending) return Option.some({ settledUnknown, unknown: true });
      const failure = Option.getOrUndefined(state.failure)?._tag;
      if (failure === "NotReceived") return settled(false);
      return settled(settledUnknown || failure === "Unconfirmed");
    }
    case "Loading":
    case "QuoteFailed":
      return settled(settledUnknown);
  }
};

/** Remembers the withdrawal on screen while the screen is mounted. */
export const useOpenWithdrawal = (
  orderId: CustomerReservationOrderId,
  locale: AppLocale,
  state: WithdrawalScreenState
) => {
  useLayoutEffect(() => {
    const before =
      openWithdrawal?.orderId === orderId && openWithdrawal.settledUnknown;
    openWithdrawal = Option.getOrUndefined(
      Option.map(standing(state, before), (known) => ({
        orderId,
        locale,
        ...known,
      }))
    );
  });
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
  /** Nobody knows whether the server received it; otherwise it didn't. */
  readonly unknown: boolean;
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
          orderId: openWithdrawal.orderId,
          locale: openWithdrawal.locale,
          unknown: openWithdrawal.unknown,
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
