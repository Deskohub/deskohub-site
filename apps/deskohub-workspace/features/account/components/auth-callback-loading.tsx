import {
  AuthCard,
  AuthPageShell,
} from "@/features/account/components/auth-card";
import { getAccountPath } from "@/features/account/routes";
import type { Locale } from "@/features/i18n";
import { m } from "@/features/i18n";
import { ShapedSkeleton } from "@/shared/components/ui/shaped-skeleton";
import { Skeleton } from "@/shared/components/ui/skeleton";

/**
 * The callback card while the sign-in continues. Before the session is known
 * it is a skeleton; once this browser is signed in (`signedIn`) it says so and
 * where the tab goes next, because a link signs in only the browser that
 * opened it, which may not be the one the visitor started in.
 */
export function AuthCallbackLoading({
  locale,
  signedIn,
}: {
  readonly locale: Locale;
  readonly signedIn?: { readonly returning: boolean };
}) {
  return (
    <AuthPageShell>
      <AuthCard
        aria-busy="true"
        aria-label={m.accountSignInLoading({}, { locale })}
        className="w-full"
        data-slot="auth-callback-loading"
        role="status"
      >
        {signedIn ? (
          <>
            <h1 className="text-3xl text-navy-blue">
              {m.accountCallbackSignedInTitle({}, { locale })}
            </h1>
            <p className="mt-4 leading-7 text-navy-blue/68">
              {signedIn.returning
                ? m.accountCallbackSignedInReturning({}, { locale })
                : m.accountCallbackSignedInAccount({}, { locale })}
            </p>
          </>
        ) : (
          <div aria-hidden="true" className="space-y-5">
            <ShapedSkeleton className="h-4 w-32" shape="line" />
            <ShapedSkeleton className="h-10 w-4/5" shape="panel" />
            <div className="space-y-3">
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-11/12" />
            </div>
            <div className="space-y-2">
              <ShapedSkeleton className="h-4 w-20" shape="line" />
              <ShapedSkeleton className="h-13 w-full" shape="control" />
            </div>
            <ShapedSkeleton className="h-10 w-48" shape="line" tone="accent" />
          </div>
        )}
        <noscript>
          <a href={getAccountPath(locale)}>{m.accountTitle({}, { locale })}</a>
        </noscript>
      </AuthCard>
    </AuthPageShell>
  );
}
