"use client";

import { ChevronDown, Menu, UserRound, X } from "lucide-react";
import { usePathname } from "next/navigation";
import { Suspense, use, useEffect, useRef, useState } from "react";
import type { LocalePreferenceSaving } from "@/features/account/switch-locale";
import type { Locale } from "@/features/i18n";
import { LanguageMenu } from "@/features/site-chrome/locale-switcher";
import {
  AdministratorEntryButton,
  AdministratorEntryMenuButton,
} from "@/features/site-chrome/site-header-administrator-entry";
import type {
  SiteHeaderAccountEntry,
  SiteHeaderAdministratorEntry,
} from "@/features/site-chrome/site-header-config";
import type {
  SiteHeaderLink,
  SiteHeaderMenuItem,
} from "@/features/site-chrome/site-header-links";
import { SiteHeaderLogo } from "@/features/site-chrome/site-header-logo";
import { GuardedLink as Link } from "@/shared/components/guarded-link";
import { Button } from "@/shared/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuHeaderTrigger,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/shared/components/ui/dropdown-menu";
import { NavItem } from "@/shared/components/ui/nav-item";
import { cn } from "@/shared/utils";

type SiteHeaderProps = {
  account?: SiteHeaderAccountEntry;
  administrator?: SiteHeaderAdministratorEntry;
  currentLocale: Locale;
  localePreference?: LocalePreferenceSaving;
  links: SiteHeaderMenuItem[];
  contactLabel: string;
  contactHref: string;
  closeNavigationMenuLabel: string;
  languageMenuTriggerLabel: string;
  mobilePrimaryNavigationLabel: string;
  openNavigationMenuLabel: string;
  primaryNavigationLabel: string;
};

type AccountLinkProps = {
  readonly active?: boolean;
  readonly href: string;
  readonly label: string;
  readonly mobile?: boolean;
  readonly onClick?: () => void;
};

function AccountLink({
  active = false,
  href,
  label,
  mobile = false,
  onClick,
}: AccountLinkProps) {
  return (
    <NavItem
      active={active}
      asChild
      caps={mobile}
      // Phones reach the account from the menu, which lists it first, so the
      // bar keeps room for the language menu.
      className={mobile ? undefined : "hidden sm:inline-flex"}
      layout={mobile ? "row" : "icon"}
      tone="inverse"
    >
      <Link
        href={href}
        aria-label={mobile ? undefined : label}
        title={mobile ? undefined : label}
        onClick={onClick}
      >
        <UserRound aria-hidden />
        {mobile && label}
      </Link>
    </NavItem>
  );
}

type AccountEntryLinkProps = Omit<
  AccountLinkProps,
  "active" | "href" | "label"
> & {
  readonly entry: SiteHeaderAccountEntry;
};

function ResolvedAccountLink({ entry, ...props }: AccountEntryLinkProps) {
  const href = use(entry.href);
  const pathname = usePathname();
  return (
    <AccountLink
      {...props}
      href={href}
      label={entry.label}
      active={pathname === href}
    />
  );
}

function AccountEntryLink(props: AccountEntryLinkProps) {
  return (
    <Suspense
      fallback={
        <AccountLink
          {...props}
          href={props.entry.signInHref}
          label={props.entry.label}
        />
      }
    >
      <ResolvedAccountLink {...props} />
    </Suspense>
  );
}

type NavigationLinkProps = {
  readonly active?: boolean;
  readonly href: string;
  readonly label: string;
  readonly mobile?: boolean;
  readonly onClick?: () => void;
};

function NavigationLink({
  active = false,
  href,
  label,
  mobile = false,
  onClick,
}: NavigationLinkProps) {
  if (mobile) {
    return (
      <NavItem active={active} asChild caps tone="inverse">
        <Link href={href} onClick={onClick}>
          {label}
        </Link>
      </NavItem>
    );
  }

  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className="whitespace-nowrap text-sm uppercase tracking-[0.08em] text-white/76 transition-colors hover:text-sunset-yellow xl:max-2xl:text-xs xl:max-2xl:normal-case xl:max-2xl:tracking-normal"
      onClick={onClick}
    >
      {label}
    </Link>
  );
}

function ActiveNavigationLink(props: Omit<NavigationLinkProps, "active">) {
  const pathname = usePathname();
  return <NavigationLink {...props} active={pathname === props.href} />;
}

function CurrentPageNavigationLink(props: Omit<NavigationLinkProps, "active">) {
  return (
    <Suspense fallback={<NavigationLink {...props} />}>
      <ActiveNavigationLink {...props} />
    </Suspense>
  );
}

type NavigationGroupMenuProps = {
  readonly active?: boolean;
  readonly activeHref?: string;
  readonly items: readonly SiteHeaderLink[];
  readonly label: string;
};

function NavigationGroupMenu({
  active = false,
  activeHref,
  items,
  label,
}: NavigationGroupMenuProps) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <DropdownMenuHeaderTrigger active={active}>
          <span>{label}</span>
          <ChevronDown className="size-3.5 shrink-0 opacity-75" aria-hidden />
        </DropdownMenuHeaderTrigger>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        sideOffset={14}
        tone="header"
        className="min-w-48"
      >
        {items.map((item) => (
          <DropdownMenuItem key={item.id} asChild tone="header">
            <Link
              href={item.href}
              aria-current={activeHref === item.href ? "page" : undefined}
            >
              {item.label}
            </Link>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ActiveNavigationGroupMenu(
  props: Omit<NavigationGroupMenuProps, "active" | "activeHref">
) {
  const pathname = usePathname();
  const active = props.items.some((item) => item.href === pathname);
  return (
    <NavigationGroupMenu {...props} active={active} activeHref={pathname} />
  );
}

function CurrentPageNavigationGroupMenu(
  props: Omit<NavigationGroupMenuProps, "active" | "activeHref">
) {
  return (
    <Suspense fallback={<NavigationGroupMenu {...props} />}>
      <ActiveNavigationGroupMenu {...props} />
    </Suspense>
  );
}

export function SiteHeader({
  account,
  administrator,
  currentLocale,
  localePreference,
  links,
  contactLabel,
  contactHref,
  closeNavigationMenuLabel,
  languageMenuTriggerLabel,
  mobilePrimaryNavigationLabel,
  openNavigationMenuLabel,
  primaryNavigationLabel,
}: SiteHeaderProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const headerRef = useRef<HTMLElement>(null);
  const mobileMenuToggleRef = useRef<HTMLButtonElement>(null);

  const closeMenu = () => setMobileMenuOpen(false);

  useEffect(() => {
    if (!mobileMenuOpen) return;

    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (headerRef.current?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest("[data-locale-switcher]")
      ) {
        return;
      }
      setMobileMenuOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector("[data-locale-switcher]")) return;
      setMobileMenuOpen(false);
      mobileMenuToggleRef.current?.focus();
    };

    document.addEventListener("focusin", handleFocusIn);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("focusin", handleFocusIn);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [mobileMenuOpen]);

  return (
    <header
      ref={headerRef}
      className="@container fixed inset-x-0 top-0 z-50 h-(--site-header-height) border-b border-white/10 bg-navy-blue/92 text-white backdrop-blur-md"
    >
      <div className="mx-auto flex size-full max-w-9xl items-center justify-between gap-3 px-3 sm:gap-4 sm:px-6 lg:px-8 xl:gap-2 xl:px-4 2xl:gap-3 2xl:px-6 min-[1728px]:gap-6 min-[1728px]:px-8">
        <Link
          href={`/${currentLocale}`}
          aria-label="Deskohub Workspace"
          className="shrink-0"
          onClick={closeMenu}
        >
          <SiteHeaderLogo sharesBarWithNavigation />
        </Link>

        <nav
          aria-label={primaryNavigationLabel}
          className="hidden items-center gap-2.5 xl:flex xl:max-2xl:gap-[clamp(0.75rem,calc(0.75rem+(100vw-80rem)*0.06),1.5rem)] 2xl:gap-[clamp(1.25rem,calc(1.25rem+(100vw-96rem)*0.06),2.5rem)]"
        >
          {links.map((link) =>
            "items" in link ? (
              <CurrentPageNavigationGroupMenu
                key={link.id}
                items={link.items}
                label={link.label}
              />
            ) : (
              <CurrentPageNavigationLink
                key={link.id}
                href={link.href}
                label={link.label}
              />
            )
          )}
        </nav>

        <div className="flex shrink-0 items-center gap-2 sm:gap-3 xl:gap-2 2xl:gap-3">
          <Button
            asChild
            variant="secondary"
            tone="inverse"
            size="sm"
            caps
            className="hidden shrink-0 @[22.5rem]:inline-flex"
          >
            <Link href={contactHref} onClick={closeMenu}>
              {contactLabel}
            </Link>
          </Button>

          {administrator !== undefined && (
            <AdministratorEntryButton
              entry={administrator}
              onNavigate={closeMenu}
            />
          )}

          {account !== undefined && (
            <AccountEntryLink entry={account} onClick={closeMenu} />
          )}

          <LanguageMenu
            locale={currentLocale}
            triggerLabel={languageMenuTriggerLabel}
            tone="inverse"
            sharesBarWithNavigation
            localePreference={localePreference}
          />

          <Button
            ref={mobileMenuToggleRef}
            type="button"
            variant="ghost"
            tone="inverse"
            size="icon"
            className="xl:hidden"
            aria-expanded={mobileMenuOpen}
            aria-controls="site-header-mobile-menu"
            aria-label={
              mobileMenuOpen
                ? closeNavigationMenuLabel
                : openNavigationMenuLabel
            }
            onClick={() => setMobileMenuOpen((open) => !open)}
          >
            {mobileMenuOpen ? (
              <X className="size-5" />
            ) : (
              <Menu className="size-5" />
            )}
          </Button>
        </div>
      </div>

      <div
        id="site-header-mobile-menu"
        aria-hidden={!mobileMenuOpen || undefined}
        inert={!mobileMenuOpen}
        className={cn(
          "bg-navy-blue/98 transition-[max-height,visibility] duration-300 motion-reduce:transition-none xl:hidden",
          mobileMenuOpen
            ? "visible max-h-[calc(100dvh-var(--site-header-height))] overflow-y-auto overscroll-contain border-t border-white/10"
            : "pointer-events-none invisible max-h-0 overflow-hidden"
        )}
      >
        <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-5 @max-[18rem]:px-2 sm:px-6 lg:px-8">
          {/* Narrow viewports and large text move the booking button into the menu. */}
          <Button
            asChild
            variant="secondary"
            tone="inverse"
            size="sm"
            caps
            wrap
            fullWidth
            className="@[22.5rem]:hidden"
          >
            <Link href={contactHref} onClick={closeMenu}>
              {contactLabel}
            </Link>
          </Button>
          {administrator !== undefined && (
            <AdministratorEntryMenuButton
              entry={administrator}
              onNavigate={closeMenu}
            />
          )}
          <nav
            aria-label={mobilePrimaryNavigationLabel}
            className="grid grid-cols-1 gap-2"
          >
            {account !== undefined && (
              <AccountEntryLink entry={account} mobile onClick={closeMenu} />
            )}
            {links.flatMap((link) =>
              "items" in link
                ? link.items.map((child) => (
                    <CurrentPageNavigationLink
                      key={child.id}
                      href={child.href}
                      label={child.label}
                      mobile
                      onClick={closeMenu}
                    />
                  ))
                : [
                    <CurrentPageNavigationLink
                      key={link.id}
                      href={link.href}
                      label={link.label}
                      mobile
                      onClick={closeMenu}
                    />,
                  ]
            )}
          </nav>
        </div>
      </div>
    </header>
  );
}
