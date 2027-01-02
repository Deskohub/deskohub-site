import type { ReactNode } from "react";
import { cn } from "@/shared/utils";

export function AdministrationPage({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <div className="@container">
      <main
        id="main-content"
        tabIndex={-1}
        className={cn(
          // Any long word breaks instead of leaving its box on a narrow screen.
          // With large text on a phone the boxes may also get narrower than
          // their longest word, so the page never scrolls sideways. Tables
          // scroll in their own frame and keep their words whole.
          "wrap-break-word mx-auto w-full max-w-368 px-4 py-7 sm:px-6 lg:px-8 lg:py-9 @max-[15rem]:wrap-anywhere @max-[15rem]:[&_table]:wrap-break-word",
          className
        )}
      >
        {children}
      </main>
    </div>
  );
}

export function AdministrationPageHeader({
  actions,
  description,
  eyebrow,
  title,
}: {
  readonly actions?: ReactNode;
  readonly description?: string;
  readonly eyebrow?: string;
  readonly title: string;
}) {
  return (
    <div className="mb-7 flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between">
      <div className="min-w-0 sm:flex-[1_1_24rem]">
        {eyebrow && (
          <p className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-burned-orange-ink">
            {eyebrow}
          </p>
        )}
        <h1 className="text-3xl leading-tight tracking-[-0.025em] wrap-anywhere sm:text-4xl">
          {title}
        </h1>
        {description && (
          <p className="mt-2 max-w-2xl text-sm leading-6 text-navy-blue/62 wrap-anywhere">
            {description}
          </p>
        )}
      </div>
      {actions}
    </div>
  );
}
