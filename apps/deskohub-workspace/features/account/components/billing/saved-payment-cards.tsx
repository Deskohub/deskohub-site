"use client";

import type { NexiPaymentCircuit } from "@deskohub/nexi";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  CreditCard,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { Suspense, use, useEffect, useId, useState } from "react";
import type {
  CustomerSavedCards,
  SavedCardView,
} from "@/features/account/contracts";
import {
  parseSavedCardFlow,
  type SavedCardFlow,
  savedCardFlowParam,
} from "@/features/account/routes";
import {
  removeSavedCard,
  startSavedCardEnrollment,
} from "@/features/account/saved-card-actions";
import { type Locale, m } from "@/features/i18n";
import { Button } from "@/shared/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/shared/components/ui/dialog";
import { Skeleton } from "@/shared/components/ui/skeleton";
import { cn } from "@/shared/utils";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";

/*
 * The billing section's saved payment methods: the account's saved cards by
 * their brand mark and masked suffix, each removable after a confirmation,
 * and an action that opens Nexi's hosted card verification to add one. The
 * cards stream in after the page behind row-shaped skeletons. One message at
 * a time reports how a returned card verification ended (the billing URL's
 * `cardFlow`) or what the last action did. Every control is type="button",
 * since the section renders inside the caller's profile form.
 */

type SavedPaymentCardsProps = {
  /** The cards, loaded apart from the page so they stream in on their own. */
  readonly cards: Promise<CustomerSavedCards>;
  readonly locale: Locale;
};

type NoticeTone = "success" | "pending" | "error";

type NoticeState = {
  readonly text: string;
  readonly tone: NoticeTone;
};

const noticeToneClasses = {
  success:
    "border-aquamarine-green/35 bg-aquamarine-green/12 text-aquamarine-ink",
  pending: "border-sunset-yellow/35 bg-sunset-yellow/15 text-sunset-yellow-ink",
  error: "border-account-danger/25 bg-account-danger/8 text-account-danger",
} as const satisfies Record<NoticeTone, string>;

const noticeToneIcons = {
  success: <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" />,
  pending: <Clock aria-hidden className="mt-0.5 size-4 shrink-0" />,
  error: <AlertCircle aria-hidden className="mt-0.5 size-4 shrink-0" />,
} as const satisfies Record<NoticeTone, React.ReactNode>;

const flowNoticeTone = {
  confirmed: "success",
  pending: "pending",
  cancelled: "error",
  failed: "error",
} as const satisfies Record<SavedCardFlow, NoticeTone>;

export function SavedPaymentCards({ cards, locale }: SavedPaymentCardsProps) {
  const titleId = useId();
  const [flow, setFlow] = useState<SavedCardFlow>();
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [removing, setRemoving] = useState<SavedCardView | null>(null);
  const [opening, setOpening] = useState(false);

  // A returned card verification's outcome is reported once: it is taken
  // from the URL after the status region painted empty, so screen readers
  // announce it, and dropped from the URL without a server round trip, so a
  // reload or another visit doesn't report it again.
  useEffect(() => {
    const returned = parseSavedCardFlow(
      new URL(window.location.href).searchParams.get(savedCardFlowParam)
    );
    if (returned === undefined) return;
    const frame = requestAnimationFrame(() => {
      setFlow(returned);
      const url = new URL(window.location.href);
      url.searchParams.delete(savedCardFlowParam);
      window.history.replaceState(
        null,
        "",
        `${url.pathname}${url.search}${url.hash}`
      );
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  // A page restored from the back-forward cache after leaving for Nexi
  // offers the add action again.
  useEffect(() => {
    const reopen = (event: PageTransitionEvent) => {
      if (event.persisted) setOpening(false);
    };
    window.addEventListener("pageshow", reopen);
    return () => window.removeEventListener("pageshow", reopen);
  }, []);

  const enrollment = useWorkspaceAction(startSavedCardEnrollment, {
    onSuccess: ({ data }) => {
      setOpening(true);
      window.location.assign(data.hostedPage);
    },
    onError: ({ error }) => {
      setNotice({
        text:
          error.serverError ?? m.accountSavedCardGenericError({}, { locale }),
        tone: "error",
      });
    },
  });

  const flowNotice: NoticeState | undefined = flow && {
    text: {
      confirmed: m.accountSavedCardFlowConfirmed,
      pending: m.accountSavedCardFlowPending,
      cancelled: m.accountSavedCardFlowCancelled,
      failed: m.accountSavedCardFlowFailed,
    }[flow]({}, { locale }),
    tone: flowNoticeTone[flow],
  };
  const activeNotice = notice ?? flowNotice;

  const dismiss = () => {
    setNotice(null);
    setFlow(undefined);
  };

  const adding = opening || enrollment.isPending;

  const handleAdd = () => {
    dismiss();
    enrollment.execute({});
  };

  return (
    <section aria-labelledby={titleId} className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <h3
          className="min-w-0 break-words text-lg font-semibold text-ink"
          id={titleId}
        >
          {m.accountBillingPaymentMethodsTitle({}, { locale })}
        </h3>
        <Suspense fallback={null}>
          <SavedCardHeaderAddAction
            adding={adding}
            cards={cards}
            locale={locale}
            onAdd={handleAdd}
          />
        </Suspense>
      </div>
      <div
        className={cn(
          "flex min-w-0 items-start gap-2.5",
          activeNotice &&
            cn(
              "mt-4 rounded-xl border py-2.5 pr-2 pl-3.5",
              noticeToneClasses[activeNotice.tone]
            )
        )}
        data-slot="saved-card-notice"
      >
        {activeNotice && noticeToneIcons[activeNotice.tone]}
        <div
          aria-live="polite"
          className="min-w-0 flex-1 text-sm leading-6"
          role="status"
        >
          {activeNotice && <p className="break-words">{activeNotice.text}</p>}
        </div>
        {activeNotice && (
          <Button
            aria-label={m.accountSavedCardFeedbackDismiss({}, { locale })}
            className="-my-1 shrink-0"
            onClick={dismiss}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <X aria-hidden className="size-4" />
          </Button>
        )}
      </div>
      <div className="sr-only" role="status">
        <Suspense fallback={m.accountSavedCardLoading({}, { locale })}>
          <SavedCardsLoaded cards={cards} />
        </Suspense>
      </div>
      <Suspense fallback={<SavedCardRowsSkeleton />}>
        <SavedCardList
          adding={adding}
          cards={cards}
          locale={locale}
          onAdd={handleAdd}
          onRemove={setRemoving}
          titleId={titleId}
        />
      </Suspense>
      <SavedCardRemoveDialog
        card={removing}
        locale={locale}
        onClose={() => setRemoving(null)}
        onRemoved={() => {
          setRemoving(null);
          setFlow(undefined);
          setNotice({
            text: m.accountSavedCardRemoved({}, { locale }),
            tone: "success",
          });
        }}
      />
    </section>
  );
}

/** Empties the loading announcement once the cards have loaded. */
function SavedCardsLoaded({ cards }: Pick<SavedPaymentCardsProps, "cards">) {
  use(cards);
  return null;
}

/**
 * Header-aligned Add button shown when cards exist or when the list failed
 * to load; the empty state carries its own primary Add button instead.
 */
function SavedCardHeaderAddAction({
  adding,
  cards,
  locale,
  onAdd,
}: SavedPaymentCardsProps & {
  readonly adding: boolean;
  readonly onAdd: () => void;
}) {
  const loaded = use(cards);
  if (loaded.kind === "loaded" && loaded.cards.length === 0) return null;
  return (
    <Button
      className="shrink-0"
      data-slot="saved-card-add"
      disabled={adding}
      onClick={onAdd}
      shape="rounded"
      size="sm"
      type="button"
      variant="secondary"
    >
      <Plus aria-hidden="true" className="size-4 shrink-0" />
      <span>
        {adding
          ? m.accountSavedCardAdding({}, { locale })
          : m.accountBillingAddPaymentCard({}, { locale })}
      </span>
    </Button>
  );
}

function SavedCardList({
  adding,
  cards,
  locale,
  onAdd,
  onRemove,
  titleId,
}: SavedPaymentCardsProps & {
  readonly adding: boolean;
  readonly onAdd: () => void;
  readonly onRemove: (card: SavedCardView) => void;
  readonly titleId: string;
}) {
  const loaded = use(cards);
  if (loaded.kind === "failed") {
    return (
      <p
        className="mt-4 rounded-xl border border-line bg-surface-mist/50 px-4 py-5 text-sm leading-6 text-navy-blue/68"
        data-slot="saved-cards-unavailable"
      >
        {m.accountSavedCardListUnavailable({}, { locale })}
      </p>
    );
  }
  if (loaded.cards.length === 0) {
    return (
      <div
        className="mt-4 flex flex-col items-center rounded-xl border border-line bg-surface-mist/60 px-6 py-8 text-center"
        data-slot="saved-cards-empty"
      >
        <span className="flex size-12 items-center justify-center rounded-2xl bg-white text-burned-orange shadow-empty-state-icon">
          <CreditCard aria-hidden className="size-6" />
        </span>
        <p className="mt-4 max-w-sm text-sm font-medium leading-6 text-navy-blue/75">
          {m.accountSavedCardListEmpty({}, { locale })}
        </p>
        <Button
          className="mt-5"
          data-slot="saved-card-add"
          disabled={adding}
          onClick={onAdd}
          shape="rounded"
          size="md"
          type="button"
        >
          <Plus aria-hidden="true" className="size-4 shrink-0" />
          <span>
            {adding
              ? m.accountSavedCardAdding({}, { locale })
              : m.accountBillingAddPaymentCard({}, { locale })}
          </span>
        </Button>
      </div>
    );
  }
  return (
    <ul
      aria-labelledby={titleId}
      className="mt-4 min-w-0 divide-y divide-line-soft overflow-hidden rounded-xl border border-line bg-white"
    >
      {loaded.cards.map((card) => (
        <SavedCardRow
          card={card}
          key={card.contractId}
          locale={locale}
          onRemove={() => onRemove(card)}
        />
      ))}
    </ul>
  );
}

/**
 * One saved card: a crisp card-brand badge, scannable brand + tabular masked
 * suffix (with the full localized sentence preserved for screen readers),
 * and a calm Remove button that shifts to destructive tone on hover/focus.
 */
function SavedCardRow({
  card,
  locale,
  onRemove,
}: {
  readonly card: SavedCardView;
  readonly locale: Locale;
  readonly onRemove: () => void;
}) {
  const labelId = useId();
  const hasCircuitAndSuffix = Boolean(card.circuit && card.suffix);

  return (
    <li
      className="flex min-w-0 items-center gap-2 py-3 pr-1 pl-3 transition-colors hover:bg-surface-mist/50 @xl:gap-4 @xl:px-4 @xl:py-3.5"
      data-slot="saved-card"
    >
      <CardBrandBadge circuit={card.circuit} />
      {hasCircuitAndSuffix ? (
        <p className="min-w-0 flex-1" id={labelId}>
          <span className="sr-only">{savedCardLabel(card, locale)}</span>
          <span
            aria-hidden="true"
            className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5"
          >
            <span className="min-w-0 break-words text-sm font-semibold text-navy-blue">
              {circuitName(card.circuit ?? "")}
            </span>
            <span className="shrink-0 text-sm font-medium tabular-nums tracking-wider text-navy-blue/60">
              •••• {card.suffix}
            </span>
          </span>
        </p>
      ) : (
        <p
          className="min-w-0 flex-1 break-words text-sm font-semibold text-navy-blue"
          id={labelId}
        >
          {savedCardLabel(card, locale)}
        </p>
      )}
      <Button
        aria-describedby={labelId}
        aria-label={m.accountBillingRemovePaymentCard({}, { locale })}
        className="shrink-0"
        data-slot="saved-card-remove"
        onClick={onRemove}
        shape="rounded"
        size="sm"
        tone="muted"
        type="button"
        variant="ghost"
      >
        <Trash2 aria-hidden className="size-4" />
        <span className="hidden @xl:inline">
          {m.accountSavedCardRemoveConfirmAction({}, { locale })}
        </span>
      </Button>
    </li>
  );
}

/**
 * Miniature card-proportioned scheme badge with clean brand marks for known
 * Nexi circuits and a quiet card icon fallback for unknown or absent schemes.
 */
function CardBrandBadge({ circuit }: { readonly circuit?: string }) {
  const base =
    "flex h-7 w-9 shrink-0 select-none items-center justify-center rounded-lg border @xl:h-8 @xl:w-12";

  if (circuit === "VISA") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          base,
          "border-navy-blue/15 bg-navy-blue/6 text-xs font-extrabold italic tracking-tight text-navy-blue"
        )}
      >
        VISA
      </span>
    );
  }

  if (circuit === "MC") {
    return (
      <span aria-hidden="true" className={cn(base, "border-line bg-white")}>
        <svg
          aria-hidden="true"
          className="h-4 w-6 @xl:h-5 @xl:w-7"
          viewBox="0 0 28 18"
        >
          <circle className="fill-burned-orange" cx="10.5" cy="9" r="6.5" />
          <circle
            className="fill-sunset-yellow opacity-90"
            cx="17.5"
            cy="9"
            r="6.5"
          />
        </svg>
      </span>
    );
  }

  if (circuit === "AMEX") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          base,
          "border-nexi/20 bg-nexi/10 text-xs font-extrabold tracking-tight text-nexi"
        )}
      >
        AMEX
      </span>
    );
  }

  if (circuit === "MAESTRO") {
    return (
      <span aria-hidden="true" className={cn(base, "border-line bg-white")}>
        <svg
          aria-hidden="true"
          className="h-4 w-6 @xl:h-5 @xl:w-7"
          viewBox="0 0 28 18"
        >
          <circle className="fill-burned-orange" cx="10.5" cy="9" r="6.5" />
          <circle
            className="fill-navy-blue opacity-85"
            cx="17.5"
            cy="9"
            r="6.5"
          />
        </svg>
      </span>
    );
  }

  if (circuit === "DINERS") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          base,
          "border-navy-blue/15 bg-surface-mist text-xs font-bold tracking-tight text-navy-blue"
        )}
      >
        DC
      </span>
    );
  }

  if (circuit === "APPLE_PAY") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          base,
          "border-navy-blue/20 bg-navy-blue text-xs font-semibold tracking-tight text-white"
        )}
      >
        Pay
      </span>
    );
  }

  if (circuit === "GOOGLE_PAY") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          base,
          "border-line bg-white text-xs font-semibold tracking-tight text-navy-blue"
        )}
      >
        GPay
      </span>
    );
  }

  if (circuit === "BANCOMAT_PAY") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          base,
          "border-navy-blue/15 bg-surface-mist text-xs font-bold tracking-tight text-navy-blue"
        )}
      >
        BPAY
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className={cn(base, "border-line-soft bg-surface-sand text-navy-blue/75")}
    >
      <CreditCard className="size-4" />
    </span>
  );
}

function SavedCardRemoveDialog({
  card,
  locale,
  onClose,
  onRemoved,
}: {
  /** The card being removed; the dialog is closed while null. */
  readonly card: SavedCardView | null;
  readonly locale: Locale;
  readonly onClose: () => void;
  readonly onRemoved: () => void;
}) {
  const descriptionId = useId();
  const [failure, setFailure] = useState<string | null>(null);
  // Keep the label through the closing animation.
  const [shown, setShown] = useState(card);
  if (card !== null && card !== shown) setShown(card);

  const removal = useWorkspaceAction(removeSavedCard, {
    onSuccess: onRemoved,
    onError: ({ error }) => {
      setFailure(
        error.serverError ?? m.accountSavedCardRemovalFailed({}, { locale })
      );
    },
  });

  const close = (nextOpen: boolean) => {
    if (nextOpen || removal.isPending) return;
    setFailure(null);
    onClose();
  };

  return (
    <Dialog onOpenChange={close} open={card !== null}>
      <DialogContent aria-describedby={descriptionId} locale={locale}>
        <DialogHeader>
          <DialogTitle>
            {m.accountSavedCardRemoveConfirmTitle({}, { locale })}
          </DialogTitle>
          <DialogDescription id={descriptionId}>
            {shown &&
              m.accountSavedCardRemoveConfirmBody(
                { card: savedCardLabel(shown, locale) },
                { locale }
              )}
          </DialogDescription>
        </DialogHeader>
        <div
          aria-live="assertive"
          className="mt-4 min-h-5 text-sm text-account-danger"
        >
          {failure}
        </div>
        <DialogFooter>
          <Button
            disabled={removal.isPending}
            onClick={() => close(false)}
            type="button"
            variant="ghost"
          >
            {m.accountSavedCardRemoveCancelAction({}, { locale })}
          </Button>
          <Button
            data-slot="saved-card-remove-confirm"
            disabled={removal.isPending}
            onClick={() => {
              if (card === null) return;
              setFailure(null);
              removal.execute({ contractId: card.contractId });
            }}
            tone="danger"
            type="button"
          >
            {m.accountSavedCardRemoveConfirmAction({}, { locale })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Card scheme names by Nexi circuit code, every known code named; brand names
 * stay untranslated, and a circuit Nexi may add later keeps its code.
 */
const circuitNames = new Map(
  Object.entries({
    AMEX: "American Express",
    APPLE_PAY: "Apple Pay",
    BANCOMAT_PAY: "Bancomat Pay",
    DINERS: "Diners Club",
    GOOGLE_PAY: "Google Pay",
    MAESTRO: "Maestro",
    MC: "Mastercard",
    VISA: "Visa",
  } satisfies Record<NexiPaymentCircuit, string>)
);

const circuitName = (circuit: string) => circuitNames.get(circuit) ?? circuit;

const savedCardLabel = (card: SavedCardView, locale: Locale) =>
  card.circuit && card.suffix
    ? m.accountSavedCardDisplayWithSuffix(
        {
          circuit: circuitName(card.circuit),
          suffix: card.suffix,
        },
        { locale }
      )
    : m.accountSavedCardDisplayWithoutSuffix({}, { locale });

function SavedCardRowsSkeleton() {
  return (
    <ul
      aria-hidden="true"
      className="mt-4 min-w-0 divide-y divide-line-soft overflow-hidden rounded-xl border border-line bg-white"
      data-slot="saved-cards-skeleton"
    >
      {[0, 1].map((row) => (
        <li
          className="flex items-center gap-2.5 px-3 py-3 @xl:gap-4 @xl:px-4 @xl:py-3.5"
          key={row}
        >
          <div className="h-7 w-10 shrink-0 overflow-hidden rounded-lg @xl:h-8 @xl:w-12">
            <Skeleton className="h-full" />
          </div>
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-4 w-16" />
          </div>
          <div className="size-8 shrink-0 overflow-hidden rounded-xl @xl:w-24">
            <Skeleton className="h-full" />
          </div>
        </li>
      ))}
    </ul>
  );
}
