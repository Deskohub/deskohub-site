import {
  AuthCard,
  AuthPageShell,
} from "@/features/account/components/auth-card";
import type { Locale } from "@/features/i18n";
import { m } from "@/features/i18n";
import { ShapedSkeleton } from "@/shared/components/ui/shaped-skeleton";
import { Skeleton } from "@/shared/components/ui/skeleton";

export function SignInLoading({ locale }: { readonly locale: Locale }) {
  return (
    <AuthPageShell>
      <SignInCardSkeleton locale={locale} />
    </AuthPageShell>
  );
}

/** The sign-in card's loading state, on the page and in the modal. */
export function SignInCardSkeleton({ locale }: { readonly locale: Locale }) {
  return (
    <AuthCard
      aria-busy="true"
      aria-label={m.accountSignInLoading({}, { locale })}
      className="w-full"
      data-slot="sign-in-loading"
      role="status"
    >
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
    </AuthCard>
  );
}
