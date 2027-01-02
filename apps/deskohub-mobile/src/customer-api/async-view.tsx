import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import Hourglass from "lucide-react-native/icons/hourglass";
import type { ReactElement, ReactNode } from "react";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { ErrorState, RefreshingIndicator } from "../ui/async-states";
import { Notice } from "../ui/notice";
import {
  type CustomerRequestFailure,
  CustomerViewError,
  isPassingViewError,
  viewErrorOf,
} from "./customer-view-error";
import { sharedViewErrorMessage } from "./customer-view-error-message";

export { viewErrorOf } from "./customer-view-error";

/**
 * Renders a screen's async data the same way everywhere: the screen's own
 * placeholder while it first loads, the content (with a
 * quiet refreshing line while it reloads), and on failure the mapped message with "Try again" when asking again can help.
 * A failure after a success keeps the last content on screen under a notice;
 * without one, `fallback` shows what the app already knows, under the retry card.
 */
export function AsyncView<A, E extends CustomerRequestFailure>({
  result,
  onRetry,
  errorMessage,
  errorTitle,
  loading,
  fallback,
  children,
}: {
  readonly result: AsyncResult.AsyncResult<A, E>;
  readonly onRetry: () => void;
  /** Copy for failures only this screen can explain. */
  readonly errorMessage?: (error: CustomerViewError) => string | undefined;
  /** Names what didn't load, above the message, on the retry card. */
  readonly errorTitle?: string;
  /** Reserve the space of the loaded content, including its responsive layout. */
  readonly loading: ReactElement;
  /** What the app knows without the answer, for a first load that failed. */
  readonly fallback?: ReactNode;
  readonly children: (value: A) => ReactNode;
}) {
  const locale = useAppLocale();
  const failure = AsyncResult.isFailure(result)
    ? viewErrorOf(result.cause)
    : undefined;
  const message =
    failure === undefined
      ? undefined
      : (errorMessage?.(failure) ??
        sharedViewErrorMessage(failure, locale) ??
        m.account_error_unexpected({}, { locale }));
  const shown = AsyncResult.value(result);
  // A first load that failed in a way retrying can help gets the full retry
  // state; any other failure is a notice above whatever is on screen.
  const canRetry = failure !== undefined && isPassingViewError(failure);
  const retryState = canRetry && Option.isNone(shown);
  return (
    <>
      <RefreshingIndicator
        refreshing={!AsyncResult.isInitial(result) && result.waiting}
        label={m.account_refreshing({}, { locale })}
      />
      {/* Kept mounted so assistive tech announces each change. */}
      <Notice
        tone="error"
        message={retryState ? undefined : message}
        action={
          canRetry
            ? { label: m.account_retry({}, { locale }), onPress: onRetry }
            : undefined
        }
      />
      {AsyncResult.isInitial(result) && loading}
      {retryState && (
        <ErrorState
          title={errorTitle}
          message={message ?? ""}
          retryLabel={m.account_retry({}, { locale })}
          onRetry={onRetry}
          retrying={result.waiting}
          // The server answered, so the connection is fine.
          icon={
            CustomerViewError.$is("RateLimited")(failure)
              ? Hourglass
              : undefined
          }
        />
      )}
      {failure !== undefined && Option.isNone(shown) && fallback}
      {Option.isSome(shown) && children(shown.value)}
    </>
  );
}
