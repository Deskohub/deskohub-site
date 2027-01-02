"use client";

import {
  DotyposCustomerIdSchema,
  type DotyposDiscountGroupId,
  DotyposDiscountGroupIdSchema,
} from "@deskohub/dotypos/types";
import { Option, Schema } from "effect";
import { Minus, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useFormContext } from "react-hook-form";
import {
  type AdministrationHref,
  localizeAdministrationHref,
} from "@/features/administration/administration-href";
import { AdministrationDialogContent } from "@/features/administration/dialog-content";
import { m } from "@/features/administration/i18n";
import { formatDiscountAdjustment } from "@/features/checkout/format-discount-adjustment";
import type {
  DiscountCodeId,
  VoucherId,
} from "@/features/discounts/persistence-contracts";
import type { Locale } from "@/features/i18n";
import type { DotyposCustomerId } from "@/features/reservation/dotypos-customer";
import { Button } from "@/shared/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/shared/components/ui/dialog";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/shared/components/ui/form";
import { Input } from "@/shared/components/ui/input";
import { Label } from "@/shared/components/ui/label";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import { mutateDiscountAdmin } from "./actions";
import type { DiscountAdminMutation } from "./contracts";
import {
  type CustomerPromotionCode,
  type CustomerPromotionCodeMutations,
  type CustomerPromotionDialogMode,
  type CustomerPromotionEligibilityCopy,
  customerPromotionCodeMutations,
  customerPromotionDialogConfirmation,
  customerPromotionDialogMode,
  customerPromotionDialogText,
  customerPromotionEligibilityCopy,
} from "./customer-promotion-dialog";
import type { AdminDiscountGroup } from "./discount-administration.service";
import {
  createCustomerCodeAudienceFormSchema,
  customerDiscountGroupFormSchema,
} from "./form-schemas";
import { MutationForm } from "./mutation-controls";

const selectClassName =
  "flex min-h-10 w-full rounded-lg border border-navy-blue/20 bg-white px-3 py-2 text-sm outline-none transition focus:border-burned-orange focus:ring-2 focus:ring-burned-orange/20";

const decodeDotyposDiscountGroupId = Schema.decodeUnknownSync(
  DotyposDiscountGroupIdSchema
);
const decodeDotyposCustomerId = Schema.decodeUnknownSync(
  DotyposCustomerIdSchema
);

const formatDiscountGroupPercentage = (basisPoints: number, locale: Locale) =>
  formatDiscountAdjustment({ kind: "percentage", basisPoints }, locale);

/** The Dotypos ID field of a form that adds one customer to a promotion. */
function CustomerIdField({ id }: { readonly id: string }) {
  const locale = useRouteLocale();
  const { control } =
    useFormContext<
      ReturnType<typeof createCustomerCodeAudienceFormSchema>["Encoded"]
    >();
  return (
    <FormField
      control={control}
      name="customerId"
      render={({ field, fieldState }) => (
        <FormItem className="grid gap-1.5">
          <FormLabel htmlFor={id}>
            {m.discountsDotyposCustomerIdLabel({}, { locale })}
          </FormLabel>
          <FormControl>
            <Input
              {...field}
              autoComplete="off"
              id={id}
              required
              variant={fieldState.error ? "error" : "default"}
            />
          </FormControl>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

export function AddCodeCustomerForm({
  codeId,
}: {
  readonly codeId: DiscountCodeId;
}) {
  const locale = useRouteLocale();
  return (
    <MutationForm
      buildMutation={(values) =>
        Option.some({
          kind: "add-code-customer",
          codeId,
          customerId: decodeDotyposCustomerId(values.customerId.trim()),
        })
      }
      compact
      defaultValues={{ customerId: "" }}
      schema={createCustomerCodeAudienceFormSchema(locale)}
      submitLabel={m.discountsAddCustomer({}, { locale })}
    >
      <CustomerIdField id={`audience-customer-${codeId}`} />
    </MutationForm>
  );
}

export function AddVoucherCustomerForm({
  voucherId,
}: {
  readonly voucherId: VoucherId;
}) {
  const locale = useRouteLocale();
  return (
    <MutationForm
      buildMutation={(values) =>
        Option.some({
          kind: "add-voucher-customer",
          voucherId,
          customerId: decodeDotyposCustomerId(values.customerId.trim()),
        })
      }
      compact
      defaultValues={{ customerId: "" }}
      schema={createCustomerCodeAudienceFormSchema(locale)}
      submitLabel={m.discountsAddCustomer({}, { locale })}
    >
      <CustomerIdField id={`voucher-audience-customer-${voucherId}`} />
    </MutationForm>
  );
}

export function CustomerDiscountGroupForm({
  customerId,
  currentGroupId,
  discountGroups,
}: {
  readonly customerId: DotyposCustomerId;
  readonly currentGroupId: DotyposDiscountGroupId | null;
  readonly discountGroups: readonly AdminDiscountGroup[];
}) {
  const locale = useRouteLocale();
  return (
    <MutationForm
      buildMutation={(values) =>
        Option.some({
          kind: "set-customer-discount-group",
          customerId,
          discountGroupId:
            values.discountGroupId === ""
              ? null
              : decodeDotyposDiscountGroupId(values.discountGroupId),
        })
      }
      compact
      defaultValues={{ discountGroupId: currentGroupId ?? "" }}
      resetOnSuccessTo="submitted"
      schema={customerDiscountGroupFormSchema}
      submitLabel={m.discountsSaveGroup({}, { locale })}
    >
      <CustomerDiscountGroupField
        currentGroupId={currentGroupId}
        discountGroups={discountGroups}
        id={`discount-group-${customerId}`}
      />
    </MutationForm>
  );
}

function CustomerDiscountGroupField({
  currentGroupId,
  discountGroups,
  id,
}: {
  readonly currentGroupId: DotyposDiscountGroupId | null;
  readonly discountGroups: readonly AdminDiscountGroup[];
  readonly id: string;
}) {
  const locale = useRouteLocale();
  const { register } =
    useFormContext<typeof customerDiscountGroupFormSchema.Encoded>();
  const currentIsAvailable =
    currentGroupId === null ||
    discountGroups.some(({ id: groupId }) => groupId === currentGroupId);

  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>
        {m.discountsCustomerDiscountGroupTitle({}, { locale })}
      </Label>
      <select
        className={selectClassName}
        id={id}
        {...register("discountGroupId")}
      >
        <option value="">{m.discountsDiscountGroupNone({}, { locale })}</option>
        {!currentIsAvailable && currentGroupId && (
          <option value={currentGroupId}>
            {m.discountsDiscountGroupUnavailable(
              { groupId: currentGroupId },
              { locale }
            )}
          </option>
        )}
        {discountGroups.map((group) => (
          <option key={group.id} value={group.id}>
            {`${group.name} (${formatDiscountGroupPercentage(group.basisPoints, locale)})`}
          </option>
        ))}
      </select>
    </div>
  );
}

/**
 * Adds a customer to a code or voucher, or removes them, after a dialog that
 * explains how the change moves the promotion's audience.
 */
export function CustomerPromotionCodeAction({
  audienceSize,
  code,
  customerId,
  customerName,
  deleteRedirect,
  eligible,
  labeled = false,
  promotion,
}: {
  readonly audienceSize: number;
  readonly code: string;
  readonly customerId: DotyposCustomerId;
  readonly customerName: string;
  /** Where to go after the dialog deletes the promotion whose page is open. */
  readonly deleteRedirect?: AdministrationHref;
  readonly eligible: boolean;
  /** Shows the action's verb beside its icon instead of the icon alone. */
  readonly labeled?: boolean;
  readonly promotion: CustomerPromotionCode;
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mutations = customerPromotionCodeMutations(promotion, customerId);
  const { execute, isExecuting } = useWorkspaceAction(mutateDiscountAdmin, {
    onSuccess: ({ input }) => {
      setOpen(false);
      if (deleteRedirect && input.kind === mutations.delete.kind) {
        router.push(localizeAdministrationHref(deleteRedirect, locale));
        return;
      }
      router.refresh();
    },
    onError: ({ error: actionError }) =>
      setError(
        actionError.serverError ?? m.discountsSaveFailed({}, { locale })
      ),
    onTransportError: () =>
      setError(m.discountsSaveFailedRetry({}, { locale })),
  });

  const copy = customerPromotionEligibilityCopy(promotion.kind);
  const names = { code, customerName };
  const label = (eligible ? copy.removeLabel : copy.addLabel)(names, {
    locale,
  });
  const Icon = eligible ? Minus : Plus;
  const mode = customerPromotionDialogMode(eligible, audienceSize);
  const dialogText = customerPromotionDialogText(mode, {
    audienceSize,
    copy,
    locale,
    names,
  });

  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        setError(null);
        setOpen(nextOpen);
      }}
      open={open}
    >
      <DialogTrigger asChild>
        <Button
          aria-label={label}
          className="relative z-10"
          size={labeled ? "sm" : "icon-sm"}
          title={label}
          variant={labeled ? "secondary" : "ghost"}
        >
          <Icon aria-hidden className="size-4" />
          {labeled &&
            (eligible
              ? m.discountsRemove({}, { locale })
              : m.discountsAdd({}, { locale }))}
        </Button>
      </DialogTrigger>
      <AdministrationDialogContent locale={locale}>
        <DialogHeader>
          <DialogTitle>{dialogText.title}</DialogTitle>
          <DialogDescription>{dialogText.description}</DialogDescription>
        </DialogHeader>
        {error && (
          <p
            className="mt-4 text-sm font-semibold text-burned-orange-ink"
            role="alert"
          >
            {error}
          </p>
        )}
        <DialogFooter>
          <CustomerPromotionDialogActions
            copy={copy}
            execute={execute}
            isExecuting={isExecuting}
            locale={locale}
            mode={mode}
            mutations={mutations}
          />
        </DialogFooter>
      </AdministrationDialogContent>
    </Dialog>
  );
}

function CustomerPromotionDialogActions({
  copy,
  execute,
  isExecuting,
  locale,
  mode,
  mutations,
}: {
  readonly copy: CustomerPromotionEligibilityCopy;
  readonly execute: (mutation: DiscountAdminMutation) => void;
  readonly isExecuting: boolean;
  readonly locale: Locale;
  readonly mode: CustomerPromotionDialogMode;
  readonly mutations: CustomerPromotionCodeMutations;
}) {
  if (mode === "remove-only-customer") {
    return (
      <>
        <Button
          disabled={isExecuting}
          onClick={() => execute(mutations.delete)}
          type="button"
          variant="secondary"
          wrap
        >
          {copy.deleteLabel({}, { locale })}
        </Button>
        <Button
          disabled={isExecuting}
          onClick={() => execute(mutations.makeUnrestricted)}
          tone="burned-orange-ink"
          type="button"
          wrap
        >
          {m.discountsMakeAvailableToAll({}, { locale })}
        </Button>
      </>
    );
  }
  const confirmation = customerPromotionDialogConfirmation[mode];
  return (
    <>
      <DialogClose asChild>
        <Button type="button" variant="secondary" wrap>
          {confirmation.cancelLabel({}, { locale })}
        </Button>
      </DialogClose>
      <Button
        disabled={isExecuting}
        onClick={() => execute(mutations[confirmation.mutation])}
        tone="burned-orange-ink"
        type="button"
        wrap
      >
        {confirmation.confirmLabel({}, { locale })}
      </Button>
    </>
  );
}
