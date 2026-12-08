"use client";

import type { NexiPaymentCircuit } from "@deskohub/nexi";
import { CreditCard, Plus, Trash2, X } from "lucide-react";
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
 * their masked label, each removable after a confirmation, and a tile that
 * opens Nexi's hosted card verification to add one. The cards stream in
 * after the page behind row-shaped skeletons. One message at a time reports
 * how a returned card verification ended (the billing URL's `cardFlow`) or
 * what the last action did. Every control is type="button", since the
 * section renders inside the caller's profile form.
 */

type SavedPaymentCardsProps = {
  /** The cards, loaded apart from the page so they stream in on their own. */
  readonly cards: Promise<CustomerSavedCards>;
  readonly locale: Locale;
};

export function SavedPaymentCards({ cards, locale }: SavedPaymentCardsProps) {
  const titleId = useId();
  const [flow, setFlow] = useState<SavedCardFlow>();
  const [notice, setNotice] = useState<string | null>(null);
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
  // offers the tile again.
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
      setNotice(
        error.serverError ?? m.accountSavedCardGenericError({}, { locale })
      );
    },
  });

  const flowMessage =
    flow &&
    {
      confirmed: m.accountSavedCardFlowConfirmed,
      pending: m.accountSavedCardFlowPending,
      cancelled: m.accountSavedCardFlowCancelled,
      failed: m.accountSavedCardFlowFailed,
    }[flow]({}, { locale });
  const message = notice ?? flowMessage;

  const dismiss = () => {
    setNotice(null);
    setFlow(undefined);
  };

  const adding = opening || enrollment.isPending;

  return (
    <section aria-labelledby={titleId} className="min-w-0">
      <h3
        className="break-words text-account-section-title font-bold uppercase tracking-[0.075em] text-ink"
        id={titleId}
      >
        {m.accountBillingPaymentMethodsTitle({}, { locale })}
      </h3>
      <div
        className={cn(
          "flex min-w-0 items-start gap-2",
          message &&
            "mt-4 rounded-xl border border-line bg-surface-mist py-2 pr-2 pl-4"
        )}
        data-slot="saved-card-notice"
      >
        <div
          aria-live="polite"
          className="min-w-0 flex-1 text-sm leading-6 text-navy-blue"
          role="status"
        >
          {message && <p className="break-words py-1">{message}</p>}
        </div>
        {message && (
          <Button
            aria-label={m.accountSavedCardFeedbackDismiss({}, { locale })}
            className="shrink-0"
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
          cards={cards}
          locale={locale}
          onRemove={setRemoving}
          titleId={titleId}
        />
      </Suspense>
      <div className="mt-4 grid min-w-0 gap-4 @xl:grid-cols-2">
        <Button
          data-slot="saved-card-add"
          disabled={adding}
          onClick={() => {
            dismiss();
            enrollment.execute({});
          }}
          type="button"
          variant="tile"
        >
          <Plus
            aria-hidden="true"
            className="size-5 shrink-0 text-account-icon-muted"
          />
          <span className="min-w-0 max-w-full break-words">
            {adding
              ? m.accountSavedCardAdding({}, { locale })
              : m.accountBillingAddPaymentCard({}, { locale })}
          </span>
        </Button>
      </div>
      <SavedCardRemoveDialog
        card={removing}
        locale={locale}
        onClose={() => setRemoving(null)}
        onRemoved={() => {
          setRemoving(null);
          setFlow(undefined);
          setNotice(m.accountSavedCardRemoved({}, { locale }));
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

function SavedCardList({
  cards,
  locale,
  onRemove,
  titleId,
}: SavedPaymentCardsProps & {
  readonly onRemove: (card: SavedCardView) => void;
  readonly titleId: string;
}) {
  const loaded = use(cards);
  if (loaded.kind === "failed") {
    return (
      <p
        className="mt-4 rounded-xl border border-line px-4 py-5 text-sm leading-6 text-navy-blue/68"
        data-slot="saved-cards-unavailable"
      >
        {m.accountSavedCardListUnavailable({}, { locale })}
      </p>
    );
  }
  if (loaded.cards.length === 0) {
    return (
      <p
        className="mt-4 rounded-xl border border-dashed border-line-dashed bg-surface-mist px-4 py-5 text-sm leading-6 text-navy-blue/68"
        data-slot="saved-cards-empty"
      >
        {m.accountSavedCardListEmpty({}, { locale })}
      </p>
    );
  }
  return (
    <ul
      aria-labelledby={titleId}
      className="mt-4 min-w-0 divide-y divide-line-soft rounded-xl border border-line"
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
 * One saved card: its masked label takes the row's width, wrapping rather
 * than truncating, and Remove shrinks to its icon in a narrow slot.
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
  return (
    <li
      className="flex min-w-0 items-center gap-2 py-3 pr-2 pl-4 @xl:gap-4 @xl:p-4"
      data-slot="saved-card"
    >
      <span className="hidden size-10 shrink-0 items-center justify-center rounded-xl bg-surface-sand text-navy-blue @xl:flex">
        <CreditCard aria-hidden className="size-5" />
      </span>
      <p
        className="min-w-0 flex-1 break-words font-semibold text-navy-blue"
        id={labelId}
      >
        {savedCardLabel(card, locale)}
      </p>
      <Button
        aria-describedby={labelId}
        aria-label={m.accountBillingRemovePaymentCard({}, { locale })}
        className="shrink-0"
        onClick={onRemove}
        shape="rounded"
        size="sm"
        tone="danger"
        type="button"
        variant="ghost"
      >
        <Trash2 aria-hidden className="size-4" />
        <span className="hidden @xl:inline">
          {m.accountBillingRemovePaymentCard({}, { locale })}
        </span>
      </Button>
    </li>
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
      className="mt-4 min-w-0 divide-y divide-line-soft rounded-xl border border-line"
      data-slot="saved-cards-skeleton"
    >
      {[0, 1].map((row) => (
        <li className="flex items-center gap-4 py-3 pr-2 pl-4" key={row}>
          <Skeleton className="h-5 w-48 max-w-full flex-1" />
          <div className="size-9 shrink-0 overflow-hidden rounded-xl">
            <Skeleton className="h-full" />
          </div>
        </li>
      ))}
    </ul>
  );
}
