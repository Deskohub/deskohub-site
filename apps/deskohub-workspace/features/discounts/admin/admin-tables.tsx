"use client";

import { formatCurrencyName } from "@deskohub/i18n/currency";
import { Option } from "effect";
import { ArrowUpRight, Pencil, Plus, Save } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { useFormContext, useWatch } from "react-hook-form";
import { AdministrationLink as Link } from "@/features/administration/admin-link";
import {
  type AdministrationHref,
  administrationHref,
  localizeAdministrationHref,
} from "@/features/administration/administration-href";
import {
  AdministrationDataTable,
  type AdministrationDataTableColumn,
} from "@/features/administration/data-table";
import { m } from "@/features/administration/i18n";
import { MoneyInput } from "@/features/administration/money-input";
import {
  AdminUnsavedChangesScopeProvider,
  useAdminUnsavedChanges,
  useAdminUnsavedChangesScope,
} from "@/features/administration/use-admin-unsaved-changes";
import type { DiscountAdjustment } from "@/features/discounts/contracts";
import {
  type DiscountLabels,
  discountLabelFor,
} from "@/features/discounts/discount-label";
import type {
  DiscountCodeId,
  StoredDiscountId,
  VoucherId,
} from "@/features/discounts/persistence-contracts";
import type { WorkspaceProductTarget } from "@/features/discounts/product-target";
import { generatePromotionCode } from "@/features/discounts/promotion-code";
import type { Locale } from "@/features/i18n";
import type { DotyposCustomerId } from "@/features/reservation/dotypos-customer";
import { FormDateTimeInput } from "@/shared/components/date-time/form-fields";
import { Button } from "@/shared/components/ui/button";
import { Checkbox } from "@/shared/components/ui/checkbox";
import { ChoiceCard } from "@/shared/components/ui/choice-card";
import { DisclosureButton } from "@/shared/components/ui/disclosure-button";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/shared/components/ui/form";
import { Input } from "@/shared/components/ui/input";
import { StatusBadge } from "@/shared/components/ui/status-badge";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import {
  findWorkspaceCurrencyDefinition,
  unitOf,
  workspaceCurrencyDefinitions,
} from "@/shared/money/currencies";
import { formatMoney, type Money } from "@/shared/money/money";
import { cn } from "@/shared/utils";
import { formatCount } from "@/shared/utils/number";
import {
  findCalendarSaleDiscount,
  getCalendarSaleDiscountLabel,
  getCalendarStatusLabel,
} from "./calendar-sale-display";
import type {
  DiscountAdminMutation,
  DiscountAdminMutationRequest,
} from "./contracts";
import type { AdminCalendarSale } from "./discount-administration.service";
import {
  discountCodeFormDefaults,
  discountDefinitionFormDefaults,
  voucherFormDefaults,
} from "./form-defaults";
import {
  toCreateDiscountInput,
  toDiscountCodeUpdateInput,
  toVoucherConfigurationInput,
  toVoucherCreditInput,
} from "./form-input";
import {
  createDiscountCodeFormSchema,
  createDiscountDefinitionFormSchema,
  createVoucherFormSchema,
  type DiscountCodeConfigurationFormValues,
  type DiscountCodeFormValues,
  type DiscountDefinitionFormValues,
  type VoucherFormValues,
} from "./form-schemas";
import { ConfirmedMutationButton, MutationForm } from "./mutation-controls";
import {
  discountProductTargetOptions,
  formatDiscountProductTargets,
  getDiscountProductTargetLabel,
} from "./product-target-options";
import { PromotionCustomersPanel } from "./promotion-customers";
import { DiscountCodeServiceDateFields } from "./service-date-fields";
import { formatDiscountUsageLimit } from "./usage-limit";

export type DiscountTableItem = {
  readonly id: StoredDiscountId;
  readonly labels: DiscountLabels;
  readonly adjustment: DiscountAdjustment;
  readonly products: readonly WorkspaceProductTarget[];
  readonly codeCount: number;
};

export type DiscountCodeTableItem = {
  readonly id: DiscountCodeId;
  readonly discountId: StoredDiscountId;
  readonly code: string;
  readonly enabled: boolean;
  readonly validFrom: string | null;
  readonly validUntil: string | null;
  readonly maxUses: number | null;
  readonly maxUsesPerCustomer: number | null;
  readonly serviceDateFrom: string | null;
  readonly serviceDateUntil: string | null;
  /** The reservation dates, already formatted on the server. */
  readonly serviceDates: string;
  readonly audienceSize: number;
  readonly audienceCustomerIds: readonly DotyposCustomerId[];
  readonly reservedUses: number;
  readonly redeemedUses: number;
  readonly remainingUses: number | null;
};

/** A Calendar sale with its dates already formatted on the server. */
export type CalendarSaleTableItem = AdminCalendarSale & {
  readonly dates: string;
};

export type VoucherTableItem = {
  readonly id: VoucherId;
  readonly code: string;
  readonly issuedCredit: Money;
  readonly remainingCredit: Money;
  readonly enabled: boolean;
  readonly validFrom: string | null;
  readonly validUntil: string | null;
  readonly audienceSize: number;
  readonly audienceCustomerIds: readonly DotyposCustomerId[];
  readonly reservedUses: number;
  readonly redeemedUses: number;
};

const getCodeBenefitLabel = (
  code: DiscountCodeTableItem,
  discountLabels: ReadonlyMap<StoredDiscountId, string>
) => discountLabels.get(code.discountId) ?? code.discountId;

const getStatusLabel = (enabled: boolean, locale: Locale) =>
  enabled
    ? m.discountsStatusEnabled({}, { locale })
    : m.discountsStatusDisabled({}, { locale });

const getAudienceLabel = (audienceSize: number, locale: Locale) =>
  audienceSize === 0
    ? m.discountsAudienceUnrestricted({}, { locale })
    : m.discountsAudienceCustomerCount({ count: audienceSize }, { locale });

export function DiscountCodesAdminTable({
  codes,
  discounts,
}: {
  readonly codes: readonly DiscountCodeTableItem[];
  readonly discounts: readonly DiscountTableItem[];
}) {
  const locale = useRouteLocale();
  const [expandedId, setExpandedId] = useState<DiscountCodeId | null>(null);
  const { scope, confirmDiscard } = useAdminUnsavedChangesScope();
  const toggleExpanded = (codeId: DiscountCodeId, expanded: boolean) => {
    const nextId = expanded ? null : codeId;
    if (expandedId !== null && expandedId !== nextId && !confirmDiscard()) {
      return;
    }
    setExpandedId(nextId);
  };
  const discountLabels = useMemo(
    () =>
      new Map(
        discounts.map((discount) => [
          discount.id,
          discountLabelFor(discount.labels, locale),
        ])
      ),
    [discounts, locale]
  );
  const discountProducts = useMemo(
    () =>
      new Map(
        discounts.map((discount) => [
          discount.id,
          formatDiscountProductTargets(discount.products, locale),
        ])
      ),
    [discounts, locale]
  );
  const columns = useMemo<
    AdministrationDataTableColumn<DiscountCodeTableItem>[]
  >(
    () => [
      {
        accessorKey: "code",
        header: m.discountsColumnCode({}, { locale }),
        cell: ({ row }) => (
          <Link
            className="font-mono font-semibold underline decoration-navy-blue/25 underline-offset-4 hover:decoration-navy-blue"
            href={administrationHref("/[locale]/admin/codes/[codeId]", {
              codeId: row.original.id,
            })}
          >
            {row.original.code}
          </Link>
        ),
      },
      {
        accessorFn: (code) => getCodeBenefitLabel(code, discountLabels),
        id: "benefit",
        header: m.discountsColumnBenefit({}, { locale }),
      },
      {
        accessorFn: (code) => discountProducts.get(code.discountId) ?? "",
        id: "products",
        header: m.discountsColumnProducts({}, { locale }),
      },
      {
        accessorFn: (code) => code.serviceDateFrom ?? "",
        id: "serviceDates",
        header: m.discountsColumnServiceDates({}, { locale }),
        cell: ({ row }) => row.original.serviceDates,
      },
      {
        accessorFn: (code) => getStatusLabel(code.enabled, locale),
        id: "status",
        header: m.discountsColumnStatus({}, { locale }),
        cell: ({ row }) => (
          <StatusBadge tone={row.original.enabled ? "positive" : "neutral"}>
            {getStatusLabel(row.original.enabled, locale)}
          </StatusBadge>
        ),
      },
      {
        accessorKey: "audienceSize",
        header: m.discountsColumnAudience({}, { locale }),
        cell: ({ row }) => getAudienceLabel(row.original.audienceSize, locale),
      },
      {
        accessorKey: "reservedUses",
        header: m.discountsColumnReserved({}, { locale }),
        cell: ({ row }) => formatCount(row.original.reservedUses, locale),
      },
      {
        accessorKey: "redeemedUses",
        header: m.discountsColumnRedeemed({}, { locale }),
        cell: ({ row }) => formatCount(row.original.redeemedUses, locale),
      },
      {
        accessorFn: (code) => code.remainingUses ?? Number.POSITIVE_INFINITY,
        id: "remaining",
        header: m.discountsColumnRemainingGlobally({}, { locale }),
        cell: ({ row }) =>
          formatDiscountUsageLimit(row.original.remainingUses, locale),
      },
      {
        accessorFn: (code) =>
          code.maxUsesPerCustomer ?? Number.POSITIVE_INFINITY,
        id: "maxUsesPerCustomer",
        header: m.discountsColumnUsesPerCustomer({}, { locale }),
        cell: ({ row }) =>
          formatDiscountUsageLimit(row.original.maxUsesPerCustomer, locale),
      },
    ],
    [discountLabels, discountProducts, locale]
  );

  return (
    <AdministrationDataTable
      ariaLabel={m.discountsCodesTableLabel({}, { locale })}
      columns={columns}
      data={codes}
      expandedId={expandedId}
      getRowId={(code) => code.id}
      onRowActivate={(code, expanded) => toggleExpanded(code.id, expanded)}
      renderActions={(code, expanded) => (
        <RowActions
          confirmation={m.discountsCodeDeleteConfirmation(
            { code: code.code },
            { locale }
          )}
          deleteLabel={m.discountsDeleteItemLabel(
            { name: code.code },
            { locale }
          )}
          editLabel={m.discountsEditItemLabel({ name: code.code }, { locale })}
          expanded={expanded}
          keepDeleteVisible
          deletion={{ kind: "delete-code", id: code.id }}
          onEdit={() => toggleExpanded(code.id, expanded)}
        />
      )}
      renderExpanded={(code) => (
        <AdminUnsavedChangesScopeProvider value={scope}>
          <div className="grid gap-7">
            <CodeAndDiscountEditor
              code={code}
              discount={discounts.find(({ id }) => id === code.discountId)}
              discounts={discounts}
              onDeleted={() => setExpandedId(null)}
            />
            <PromotionCustomersPanel
              audienceCustomerIds={code.audienceCustomerIds}
              code={code.code}
              promotion={{ kind: "discount-code", id: code.id }}
            />
          </div>
        </AdminUnsavedChangesScopeProvider>
      )}
    />
  );
}

export function VouchersAdminTable({
  vouchers: items,
}: {
  readonly vouchers: readonly VoucherTableItem[];
}) {
  const locale = useRouteLocale();
  const [expandedId, setExpandedId] = useState<VoucherId | null>(null);
  const { scope, confirmDiscard } = useAdminUnsavedChangesScope();
  const toggleExpanded = (voucherId: VoucherId, expanded: boolean) => {
    const nextId = expanded ? null : voucherId;
    if (expandedId !== null && expandedId !== nextId && !confirmDiscard()) {
      return;
    }
    setExpandedId(nextId);
  };
  const columns = useMemo<AdministrationDataTableColumn<VoucherTableItem>[]>(
    () => [
      {
        accessorKey: "code",
        header: m.discountsColumnVoucher({}, { locale }),
        cell: ({ row }) => (
          <Link
            className="font-mono font-semibold underline decoration-navy-blue/25 underline-offset-4 hover:decoration-navy-blue"
            href={administrationHref("/[locale]/admin/vouchers/[voucherId]", {
              voucherId: row.original.id,
            })}
          >
            {row.original.code}
          </Link>
        ),
      },
      {
        accessorFn: (voucher) => voucher.issuedCredit.value,
        id: "issuedCredit",
        header: m.discountsColumnIssued({}, { locale }),
        cell: ({ row }) => formatMoney(row.original.issuedCredit, locale),
      },
      {
        accessorFn: (voucher) => voucher.remainingCredit.value,
        id: "remainingCredit",
        header: m.discountsColumnRemaining({}, { locale }),
        cell: ({ row }) => formatMoney(row.original.remainingCredit, locale),
      },
      {
        accessorFn: (voucher) => getStatusLabel(voucher.enabled, locale),
        id: "status",
        header: m.discountsColumnStatus({}, { locale }),
        cell: ({ row }) => (
          <StatusBadge tone={row.original.enabled ? "positive" : "neutral"}>
            {getStatusLabel(row.original.enabled, locale)}
          </StatusBadge>
        ),
      },
      {
        accessorKey: "audienceSize",
        header: m.discountsColumnAudience({}, { locale }),
        cell: ({ row }) => getAudienceLabel(row.original.audienceSize, locale),
      },
      {
        accessorKey: "redeemedUses",
        header: m.discountsColumnRedemptions({}, { locale }),
        cell: ({ row }) => formatCount(row.original.redeemedUses, locale),
      },
    ],
    [locale]
  );

  return (
    <AdministrationDataTable
      ariaLabel={m.discountsVouchersTitle({}, { locale })}
      columns={columns}
      data={items}
      expandedId={expandedId}
      getRowId={(voucher) => voucher.id}
      onRowActivate={(voucher, expanded) =>
        toggleExpanded(voucher.id, expanded)
      }
      renderActions={(voucher, expanded) => (
        <RowActions
          confirmation={m.discountsVoucherDeleteConfirmation(
            { code: voucher.code },
            { locale }
          )}
          deleteLabel={m.discountsDeleteItemLabel(
            { name: voucher.code },
            { locale }
          )}
          editLabel={m.discountsEditItemLabel(
            { name: voucher.code },
            { locale }
          )}
          expanded={expanded}
          keepDeleteVisible
          deletion={{ kind: "delete-voucher", id: voucher.id }}
          onEdit={() => toggleExpanded(voucher.id, expanded)}
        />
      )}
      renderExpanded={(voucher) => (
        <AdminUnsavedChangesScopeProvider value={scope}>
          <div className="grid gap-7">
            <VoucherEditor voucher={voucher} />
            <PromotionCustomersPanel
              audienceCustomerIds={voucher.audienceCustomerIds}
              code={voucher.code}
              promotion={{ kind: "voucher", id: voucher.id }}
            />
          </div>
        </AdminUnsavedChangesScopeProvider>
      )}
    />
  );
}

export function VoucherEditor({
  deletable = false,
  deleteRedirect,
  voucher,
}: {
  readonly deletable?: boolean;
  readonly deleteRedirect?: AdministrationHref;
  readonly voucher: VoucherTableItem;
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  return (
    <div>
      <p className="mb-5 break-all font-mono text-xs text-navy-blue/70">
        {voucher.id}
      </p>
      <MutationForm
        buildMutation={(values) =>
          Option.map(
            toVoucherCreditInput(values),
            (credit): DiscountAdminMutationRequest => ({
              kind: "update-voucher",
              voucher: {
                id: voucher.id,
                ...toVoucherConfigurationInput(values),
                credit,
              },
            })
          )
        }
        defaultValues={voucherFormDefaults(voucher)}
        resetOnSuccessTo="submitted"
        deleteControl={
          deletable ? (
            <DeleteButton
              confirmation={m.discountsVoucherDeleteConfirmation(
                { code: voucher.code },
                { locale }
              )}
              label={m.discountsDeleteItemLabel(
                { name: voucher.code },
                { locale }
              )}
              mutation={{ kind: "delete-voucher", id: voucher.id }}
              onDeleted={
                deleteRedirect
                  ? () => {
                      router.push(
                        localizeAdministrationHref(deleteRedirect, locale)
                      );
                    }
                  : undefined
              }
            />
          ) : undefined
        }
        requireDirty
        schema={createVoucherFormSchema(locale)}
        submitLabel={m.discountsVoucherSave({}, { locale })}
        submitIcon={<Save aria-hidden className="size-4" />}
      >
        <div className="grid gap-5">
          <VoucherCreditFields credit={voucher.issuedCredit} />
          <DiscountCodeConfigurationFields code={voucher} promotion="voucher" />
        </div>
      </MutationForm>
    </div>
  );
}

function CodeAndDiscountEditor({
  code,
  discount,
  discounts,
  onDeleted,
}: {
  readonly code: DiscountCodeTableItem;
  readonly discount?: DiscountTableItem;
  readonly discounts: readonly DiscountTableItem[];
  readonly onDeleted: () => void;
}) {
  const locale = useRouteLocale();
  return (
    <div className="grid gap-7">
      <section>
        <h3 className="mb-4 font-semibold">
          {m.discountsCodeHeading({}, { locale })}
        </h3>
        <DiscountCodeEditor code={code} discounts={discounts} />
      </section>
      {discount && (
        <section className="border-t border-navy-blue/10 pt-6">
          <h3 className="mb-4 font-semibold">
            {m.discountsDiscountLabel({}, { locale })}
          </h3>
          <DiscountEditor
            deletable={false}
            discount={discount}
            onDeleted={onDeleted}
          />
        </section>
      )}
    </div>
  );
}

export function CalendarSalesAdminTable({
  discounts,
  events,
}: {
  readonly discounts: readonly DiscountTableItem[];
  readonly events: readonly CalendarSaleTableItem[];
}) {
  const locale = useRouteLocale();
  const [expandedReference, setExpandedReference] = useState<string | null>(
    null
  );
  const { scope, confirmDiscard } = useAdminUnsavedChangesScope();
  const toggleExpanded = (reference: string, expanded: boolean) => {
    const nextReference = expanded ? null : reference;
    if (
      expandedReference !== null &&
      expandedReference !== nextReference &&
      !confirmDiscard()
    ) {
      return;
    }
    setExpandedReference(nextReference);
  };
  const discountsById = useMemo(
    () => new Map(discounts.map((discount) => [discount.id, discount])),
    [discounts]
  );
  const columns = useMemo<
    AdministrationDataTableColumn<CalendarSaleTableItem>[]
  >(
    () => [
      {
        accessorKey: "title",
        header: m.discountsColumnEvent({}, { locale }),
        cell: ({ row }) => (
          <>
            <p className="font-semibold">{row.original.title}</p>
            <code className="mt-1 block max-w-64 truncate text-xs text-navy-blue/65">
              {row.original.description ||
                m.discountsCalendarEmptyDescription({}, { locale })}
            </code>
          </>
        ),
      },
      {
        accessorKey: "start",
        header: m.discountsColumnDates({}, { locale }),
        cell: ({ row }) => row.original.dates,
        meta: {
          cellClassName: "whitespace-nowrap text-sm text-navy-blue/70",
        },
      },
      {
        accessorKey: "status",
        header: m.discountsColumnCalendarStatus({}, { locale }),
        cell: ({ row }) => (
          <StatusBadge tone="neutral">
            {getCalendarStatusLabel(row.original.status, locale)}
          </StatusBadge>
        ),
      },
      {
        accessorFn: (event) =>
          event.association.kind === "associated"
            ? getCalendarSaleDiscountLabel(
                event.association,
                discountsById,
                locale
              )
            : event.association.kind,
        id: "association",
        header: m.discountsColumnAssociation({}, { locale }),
        cell: ({ row }) => (
          <CalendarAssociationBadge
            association={row.original.association}
            discountsById={discountsById}
          />
        ),
      },
      {
        accessorFn: (event) => {
          const discount = findCalendarSaleDiscount(
            event.association,
            discountsById
          );
          return discount
            ? formatDiscountProductTargets(discount.products, locale)
            : "";
        },
        id: "products",
        header: m.discountsColumnProducts({}, { locale }),
      },
    ],
    [discountsById, locale]
  );
  const getRowReference = (event: CalendarSaleTableItem, index: number) =>
    event.eventReference ?? `${event.start}:${event.title}:${index}`;
  const getDiscount = (event: CalendarSaleTableItem) =>
    findCalendarSaleDiscount(event.association, discountsById);

  return (
    <AdministrationDataTable
      ariaLabel={m.discountsCalendarSalesTitle({}, { locale })}
      canRowActivate={(event) => Boolean(getDiscount(event))}
      columns={columns}
      data={events}
      expandedId={expandedReference}
      getRowId={getRowReference}
      onRowActivate={(event, expanded) =>
        toggleExpanded(getRowReference(event, events.indexOf(event)), expanded)
      }
      renderActions={(event, expanded) => {
        const discount = getDiscount(event);
        return (
          <div className="flex justify-end gap-1">
            <Button asChild size="icon" variant="ghost">
              <a
                aria-label={m.discountsCalendarOpenEvent(
                  { title: event.title },
                  { locale }
                )}
                href={event.eventUrl}
                rel="noreferrer"
                target="_blank"
              >
                <ArrowUpRight aria-hidden className="size-4" />
              </a>
            </Button>
            {discount && (
              <DisclosureButton
                aria-label={m.discountsCalendarEditDiscount(
                  { title: event.title },
                  { locale }
                )}
                expanded={expanded}
                onClick={() =>
                  toggleExpanded(
                    getRowReference(event, events.indexOf(event)),
                    expanded
                  )
                }
                size="icon"
                type="button"
                variant="ghost"
              >
                <Pencil aria-hidden className="size-4" />
              </DisclosureButton>
            )}
          </div>
        );
      }}
      renderExpanded={(event) => {
        const discount = getDiscount(event);
        return discount ? (
          <AdminUnsavedChangesScopeProvider value={scope}>
            <DiscountEditor
              deletable={false}
              discount={discount}
              onDeleted={() => setExpandedReference(null)}
            />
          </AdminUnsavedChangesScopeProvider>
        ) : null;
      }}
      tableClassName="min-w-[760px]"
    />
  );
}

function CalendarAssociationBadge({
  association,
  discountsById,
}: {
  readonly association: AdminCalendarSale["association"];
  readonly discountsById: ReadonlyMap<StoredDiscountId, DiscountTableItem>;
}) {
  const locale = useRouteLocale();
  if (association.kind === "associated") {
    return (
      <div>
        {association.withheldFromCustomers ? (
          <StatusBadge tone="attention">
            {m.discountsCalendarWithheld({}, { locale })}
          </StatusBadge>
        ) : (
          <StatusBadge tone="positive">
            {m.discountsCalendarAssociated({}, { locale })}
          </StatusBadge>
        )}
        <p className="mt-1 max-w-48 truncate text-xs text-navy-blue/70">
          {getCalendarSaleDiscountLabel(association, discountsById, locale)}
        </p>
        {association.withheldFromCustomers && (
          <p className="mt-1 max-w-48 text-xs text-navy-blue/70">
            {m.discountsCalendarWithheldHint({}, { locale })}
          </p>
        )}
      </div>
    );
  }
  if (association.kind === "missing-discount") {
    return (
      <StatusBadge tone="attention">
        {m.discountsCalendarDiscountNotFound({}, { locale })}
      </StatusBadge>
    );
  }
  if (association.kind === "invalid-description") {
    return (
      <StatusBadge tone="attention">
        {m.discountsCalendarInvalidDescription({}, { locale })}
      </StatusBadge>
    );
  }
  return (
    <StatusBadge tone="neutral">
      {m.discountsCalendarMissingDiscountId({}, { locale })}
    </StatusBadge>
  );
}

export function CreateDiscountForm({
  onCreated,
}: {
  readonly onCreated?: (message: string) => void;
} = {}) {
  const locale = useRouteLocale();
  return (
    <MutationForm
      buildMutation={(values) =>
        Option.map(
          toCreateDiscountInput(values),
          (discount): DiscountAdminMutation => ({
            kind: "create-discount",
            discount,
          })
        )
      }
      defaultValues={discountDefinitionFormDefaults()}
      onSuccess={onCreated}
      schema={createDiscountDefinitionFormSchema(locale)}
      submitLabel={m.discountsDiscountCreateSubmit({}, { locale })}
      submitIcon={<Plus aria-hidden className="size-4" />}
    >
      <DiscountDefinitionFields />
    </MutationForm>
  );
}

export function CreateVoucherForm({
  customer,
  onCreated,
}: {
  /** Restricts the new voucher to this customer's audience. */
  readonly customer?: {
    readonly id: DotyposCustomerId;
    readonly displayName: string;
  };
  readonly onCreated?: (message: string) => void;
} = {}) {
  const locale = useRouteLocale();
  return (
    <MutationForm
      buildMutation={(values) =>
        Option.map(
          toVoucherCreditInput(values),
          (credit): DiscountAdminMutationRequest => {
            const voucher = { ...toVoucherConfigurationInput(values), credit };
            return customer
              ? {
                  kind: "create-customer-voucher",
                  voucher: { customerId: customer.id, ...voucher },
                }
              : { kind: "create-voucher", voucher };
          }
        )
      }
      defaultValues={voucherFormDefaults()}
      onSuccess={onCreated}
      schema={createVoucherFormSchema(locale)}
      submitLabel={m.discountsVoucherCreateSubmit({}, { locale })}
      submitIcon={<Plus aria-hidden className="size-4" />}
    >
      <div className="grid gap-5">
        {customer && (
          <div className="rounded-xl bg-aquamarine-green/12 px-4 py-3 text-sm text-aquamarine-ink">
            {m.discountsVoucherCustomerRestriction(
              { customerName: customer.displayName },
              { locale }
            )}
          </div>
        )}
        <VoucherCreditFields />
        <DiscountCodeConfigurationFields promotion="voucher" />
      </div>
    </MutationForm>
  );
}

function RowActions({
  confirmation,
  deleteLabel,
  deletion,
  editLabel,
  expanded,
  onEdit,
  keepDeleteVisible = false,
}: {
  readonly confirmation: string;
  readonly deleteLabel: string;
  readonly editLabel: string;
  readonly expanded: boolean;
  readonly deletion: DiscountAdminMutation;
  readonly onEdit: () => void;
  readonly keepDeleteVisible?: boolean;
}) {
  return (
    <div className="flex justify-end gap-1">
      {(!expanded || keepDeleteVisible) && (
        <DeleteButton
          confirmation={confirmation}
          iconOnly
          label={deleteLabel}
          mutation={deletion}
        />
      )}
      <DisclosureButton
        aria-label={editLabel}
        expanded={expanded}
        onClick={onEdit}
        size="icon"
        variant="ghost"
      >
        <Pencil aria-hidden className="size-4" />
      </DisclosureButton>
    </div>
  );
}

function DiscountEditor({
  deletable = true,
  discount,
  onDeleted,
}: {
  readonly deletable?: boolean;
  readonly discount: DiscountTableItem;
  readonly onDeleted: () => void;
}) {
  const locale = useRouteLocale();
  return (
    <div>
      <div className="mb-5 rounded-xl bg-navy-blue/[0.045] px-3 py-2">
        <p className="text-xs font-semibold text-navy-blue/70">
          {m.discountsCalendarIdLabel({}, { locale })}
        </p>
        <code className="mt-1 block break-all text-xs">{discount.id}</code>
      </div>
      <MutationForm
        buildMutation={(values) =>
          Option.map(
            toCreateDiscountInput(values),
            (definition): DiscountAdminMutation => ({
              kind: "update-discount",
              discount: { id: discount.id, ...definition },
            })
          )
        }
        defaultValues={discountDefinitionFormDefaults(discount)}
        resetOnSuccessTo="submitted"
        deleteControl={
          deletable ? (
            <DeleteButton
              confirmation={m.discountsDiscountDeleteConfirmation(
                { label: discountLabelFor(discount.labels, locale) },
                { locale }
              )}
              label={m.discountsDeleteItemLabel(
                { name: discountLabelFor(discount.labels, locale) },
                { locale }
              )}
              mutation={{ kind: "delete-discount", id: discount.id }}
              onDeleted={onDeleted}
            />
          ) : undefined
        }
        requireDirty
        schema={createDiscountDefinitionFormSchema(locale)}
        submitLabel={m.discountsDiscountSave({}, { locale })}
        submitIcon={<Save aria-hidden className="size-4" />}
      >
        <DiscountDefinitionFields discount={discount} />
      </MutationForm>
    </div>
  );
}

function DiscountCodeEditor({
  code,
  discounts,
}: {
  readonly code: DiscountCodeTableItem;
  readonly discounts: readonly DiscountTableItem[];
}) {
  const locale = useRouteLocale();
  return (
    <div>
      <p className="mb-5 break-all font-mono text-xs text-navy-blue/70">
        {code.id}
      </p>
      <MutationForm
        buildMutation={(values) =>
          Option.some({
            kind: "update-code",
            code: {
              id: code.id,
              ...toDiscountCodeUpdateInput(values, code),
            },
          })
        }
        defaultValues={discountCodeFormDefaults(code)}
        resetOnSuccessTo="submitted"
        requireDirty
        schema={createDiscountCodeFormSchema(locale)}
        submitLabel={m.discountsCodeSave({}, { locale })}
        submitIcon={<Save aria-hidden className="size-4" />}
      >
        <DiscountCodeFields code={code} discounts={discounts} />
      </MutationForm>
    </div>
  );
}

function DeleteButton({
  confirmation,
  iconOnly = false,
  label,
  mutation,
  onDeleted,
}: {
  readonly confirmation: string;
  readonly iconOnly?: boolean;
  readonly label: string;
  readonly mutation: DiscountAdminMutation;
  readonly onDeleted?: () => void;
}) {
  const locale = useRouteLocale();
  return (
    <ConfirmedMutationButton
      confirmation={confirmation}
      label={label}
      mutation={mutation}
      onSuccess={onDeleted}
      purpose="delete"
      size={iconOnly ? "icon" : "default"}
    >
      {iconOnly ? undefined : m.discountsDelete({}, { locale })}
    </ConfirmedMutationButton>
  );
}

export function DiscountDefinitionFields({
  discount,
}: {
  readonly discount?: DiscountTableItem;
}) {
  const locale = useRouteLocale();
  const { control } = useFormContext<DiscountDefinitionFormValues>();
  const kind = useWatch({ control, name: "adjustmentKind" });
  const fixedCurrency = useWatch({ control, name: "fixedAmountCurrency" });
  const existingFixedCurrency =
    discount?.adjustment.kind === "fixed"
      ? discount.adjustment.amount.currency
      : undefined;

  return (
    <div className="grid gap-7">
      <fieldset className="grid gap-4 md:grid-cols-2">
        <legend className="mb-3 text-sm font-semibold">
          {m.discountsCustomerLabelsLegend({}, { locale })}
        </legend>
        <FormField
          control={control}
          name="labelEn"
          render={({ field, fieldState }) => (
            <FormItem>
              <FormLabel htmlFor={fieldId("labelEn", discount?.id)}>
                {m.discountsLabelEnglish({}, { locale })}
              </FormLabel>
              <FormControl>
                <Input
                  {...field}
                  id={fieldId("labelEn", discount?.id)}
                  required
                  variant={fieldState.error ? "error" : "default"}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={control}
          name="labelCs"
          render={({ field, fieldState }) => (
            <FormItem>
              <FormLabel htmlFor={fieldId("labelCs", discount?.id)}>
                {m.discountsLabelCzech({}, { locale })}
              </FormLabel>
              <FormControl>
                <Input
                  {...field}
                  id={fieldId("labelCs", discount?.id)}
                  required
                  variant={fieldState.error ? "error" : "default"}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </fieldset>

      <fieldset>
        <legend className="mb-3 text-sm font-semibold">
          {m.discountsAdjustmentLegend({}, { locale })}
        </legend>
        <div className="grid gap-4 md:grid-cols-2">
          <FormField
            control={control}
            name="adjustmentKind"
            render={({ field }) => (
              <FormItem>
                <FormLabel htmlFor={fieldId("adjustmentKind", discount?.id)}>
                  {m.discountsAdjustmentKindLabel({}, { locale })}
                </FormLabel>
                <FormControl>
                  <select
                    {...field}
                    className={selectClassName}
                    id={fieldId("adjustmentKind", discount?.id)}
                  >
                    <option value="percentage">
                      {m.discountsAdjustmentKindPercentage({}, { locale })}
                    </option>
                    <option value="fixed">
                      {m.discountsAdjustmentKindFixed({}, { locale })}
                    </option>
                  </select>
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          {kind === "percentage" ? (
            <FormField
              control={control}
              name="percentage"
              render={({ field, fieldState }) => (
                <FormItem>
                  <FormLabel htmlFor={fieldId("percentage", discount?.id)}>
                    {m.discountsPercentageLabel({}, { locale })}
                  </FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      id={fieldId("percentage", discount?.id)}
                      max={100}
                      min={0.01}
                      required
                      step={0.01}
                      type="number"
                      variant={fieldState.error ? "error" : "default"}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          ) : (
            <>
              <FormField
                control={control}
                name="fixedAmountValue"
                render={({ field, fieldState }) => (
                  <FormItem>
                    <FormLabel
                      htmlFor={fieldId("fixedAmountValue", discount?.id)}
                    >
                      {m.discountsFixedValueLabel({}, { locale })}
                    </FormLabel>
                    <FormControl>
                      <MoneyInput
                        {...field}
                        id={fieldId("fixedAmountValue", discount?.id)}
                        required
                        unit={Option.getOrUndefined(unitOf(fixedCurrency))}
                        variant={fieldState.error ? "error" : "default"}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={control}
                name="fixedAmountCurrency"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel
                      htmlFor={fieldId("fixedAmountCurrency", discount?.id)}
                    >
                      {m.discountsCurrencyLabel({}, { locale })}
                    </FormLabel>
                    <FormControl>
                      <select
                        {...field}
                        className={selectClassName}
                        id={fieldId("fixedAmountCurrency", discount?.id)}
                        required
                      >
                        {existingFixedCurrency &&
                          !findWorkspaceCurrencyDefinition(
                            existingFixedCurrency
                          ) && (
                            <option value={existingFixedCurrency}>
                              {m.discountsCurrencyUnsupported(
                                { currency: existingFixedCurrency },
                                { locale }
                              )}
                            </option>
                          )}
                        {workspaceCurrencyDefinitions.map((currency) => (
                          <option key={currency.code} value={currency.code}>
                            {currency.code} —{" "}
                            {formatCurrencyName({
                              currency: currency.code,
                              locale,
                            })}
                          </option>
                        ))}
                      </select>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </>
          )}
        </div>
      </fieldset>

      <FormField
        control={control}
        name="products"
        render={({ field, fieldState }) => (
          <FormItem>
            <fieldset aria-invalid={Boolean(fieldState.error)}>
              <legend className="mb-3 text-sm font-semibold">
                {m.discountsEligibleProductsLegend({}, { locale })}
              </legend>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {discountProductTargetOptions.map((option) => (
                  <ChoiceCard align="center" key={option.key}>
                    <Checkbox
                      checked={field.value.includes(option.key)}
                      name={field.name}
                      onBlur={field.onBlur}
                      onCheckedChange={(checked) =>
                        field.onChange(
                          checked === true
                            ? [...field.value, option.key]
                            : field.value.filter((key) => key !== option.key)
                        )
                      }
                      value={option.key}
                    />
                    <span className="text-sm font-medium">
                      {getDiscountProductTargetLabel(option.target, locale)}
                    </span>
                  </ChoiceCard>
                ))}
              </div>
            </fieldset>
            <FormMessage />
          </FormItem>
        )}
      />
    </div>
  );
}

function DiscountCodeFields({
  code,
  discounts,
}: {
  readonly code?: DiscountCodeTableItem;
  readonly discounts: readonly DiscountTableItem[];
}) {
  const locale = useRouteLocale();
  const { control } = useFormContext<DiscountCodeFormValues>();

  return (
    <div className="grid gap-5">
      <FormField
        control={control}
        name="discountId"
        render={({ field }) => (
          <FormItem>
            <FormLabel htmlFor={fieldId("discountId", code?.id)}>
              {m.discountsDiscountLabel({}, { locale })}
            </FormLabel>
            <FormControl>
              <select
                {...field}
                className={selectClassName}
                id={fieldId("discountId", code?.id)}
                required
              >
                {discounts.map((discount) => (
                  <option key={discount.id} value={discount.id}>
                    {discountLabelFor(discount.labels, locale)}
                  </option>
                ))}
              </select>
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <DiscountCodeConfigurationFields code={code} />
    </div>
  );
}

/**
 * The code value, switch, and redemption window every promotion has, plus a
 * discount code's usage limits and reservation dates.
 */
export function DiscountCodeConfigurationFields({
  code,
  promotion = "discount-code",
}: {
  readonly code?: DiscountCodeTableItem | VoucherTableItem;
  readonly promotion?: "discount-code" | "voucher";
}) {
  const showMaxUses = promotion === "discount-code";
  const locale = useRouteLocale();
  const { control, setValue } =
    useFormContext<DiscountCodeConfigurationFormValues>();
  const codeInputId = fieldId("code", code?.id);
  const partialDatesRef = useRef({ validFrom: false, validUntil: false });
  const [hasPartialDate, setHasPartialDate] = useState(false);
  const reportPartialDate = (
    field: "validFrom" | "validUntil",
    partial: boolean
  ) => {
    if (partialDatesRef.current[field] === partial) return;
    partialDatesRef.current = { ...partialDatesRef.current, [field]: partial };
    setHasPartialDate(
      partialDatesRef.current.validFrom || partialDatesRef.current.validUntil
    );
  };
  useAdminUnsavedChanges({
    dirty: hasPartialDate,
    isDirty: () =>
      partialDatesRef.current.validFrom || partialDatesRef.current.validUntil,
    onDiscard: () => {
      partialDatesRef.current = { validFrom: false, validUntil: false };
      setHasPartialDate(false);
    },
  });

  return (
    <div className="grid gap-5">
      <div className="grid gap-4 md:grid-cols-2">
        <FormField
          control={control}
          name="code"
          render={({ field, fieldState }) => (
            <FormItem>
              <FormLabel htmlFor={codeInputId}>
                {m.discountsCodeLabel({}, { locale })}
              </FormLabel>
              {/* Codes read as monospace; the field inherits the font. */}
              <div className="font-mono">
                <FormControl>
                  <Input
                    {...field}
                    autoCapitalize="characters"
                    id={codeInputId}
                    maxLength={64}
                    minLength={3}
                    required
                    spellCheck={false}
                    variant={fieldState.error ? "error" : "default"}
                  />
                </FormControl>
              </div>
              {code ? null : (
                <Button
                  className="mt-3"
                  onClick={() => setValue("code", generatePromotionCode())}
                  type="button"
                  variant="secondary"
                >
                  {m.discountsGenerateCode({}, { locale })}
                </Button>
              )}
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={control}
          name="enabled"
          render={({ field }) => (
            <ChoiceCard align="center" className="self-end">
              <Checkbox
                checked={field.value}
                name={field.name}
                onBlur={field.onBlur}
                onCheckedChange={(checked) => field.onChange(checked === true)}
                ref={field.ref}
              />
              <span className="text-sm font-semibold">
                {m.discountsEnabledLabel({}, { locale })}
              </span>
            </ChoiceCard>
          )}
        />
      </div>
      <div
        className={cn(
          "grid gap-4 md:grid-cols-2",
          showMaxUses && "lg:grid-cols-4"
        )}
      >
        {/* The redemption window stays one pair side by side at every width;
            each date-time stacks its date and time inside its half. The usage
            limits join its row only where four columns leave the dates room. */}
        <div className="grid min-w-0 grid-cols-2 items-start gap-4 md:col-span-2">
          <FormField
            control={control}
            name="validFrom"
            render={({ field }) => (
              <FormItem className="min-w-0">
                <FormLabel>
                  {m.discountsValidFromLabel({}, { locale })}
                </FormLabel>
                <FormDateTimeInput
                  {...field}
                  dateLabel={m.discountsValidFromLabel({}, { locale })}
                  displayValue={false}
                  onPartialDraftChange={(partial) =>
                    reportPartialDate("validFrom", partial)
                  }
                  timeLabel={m.discountsValidFromTimeLabel({}, { locale })}
                />
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={control}
            name="validUntil"
            render={({ field }) => (
              <FormItem className="min-w-0">
                <FormLabel>
                  {m.discountsValidUntilLabel({}, { locale })}
                </FormLabel>
                <FormDateTimeInput
                  {...field}
                  dateLabel={m.discountsValidUntilLabel({}, { locale })}
                  displayValue={false}
                  onPartialDraftChange={(partial) =>
                    reportPartialDate("validUntil", partial)
                  }
                  timeLabel={m.discountsValidUntilTimeLabel({}, { locale })}
                />
                <FormMessage />
              </FormItem>
            )}
          />
        </div>
        {showMaxUses && (
          <>
            <FormField
              control={control}
              name="maxUses"
              render={({ field, fieldState }) => (
                <FormItem>
                  <FormLabel htmlFor={fieldId("maxUses", code?.id)}>
                    {m.discountsMaxUsesLabel({}, { locale })}
                  </FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      id={fieldId("maxUses", code?.id)}
                      min={1}
                      placeholder={m.discountsUnlimited({}, { locale })}
                      type="number"
                      variant={fieldState.error ? "error" : "default"}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={control}
              name="maxUsesPerCustomer"
              render={({ field, fieldState }) => (
                <FormItem>
                  <FormLabel htmlFor={fieldId("maxUsesPerCustomer", code?.id)}>
                    {m.discountsMaxUsesPerCustomerLabel({}, { locale })}
                  </FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      id={fieldId("maxUsesPerCustomer", code?.id)}
                      min={1}
                      placeholder={m.discountsUnlimited({}, { locale })}
                      type="number"
                      variant={fieldState.error ? "error" : "default"}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </>
        )}
      </div>
      <p className="text-xs leading-5 text-navy-blue/70">
        {m.discountsValidityHint({}, { locale })}
      </p>
      {promotion === "discount-code" && <DiscountCodeServiceDateFields />}
    </div>
  );
}

function VoucherCreditFields(_props: { readonly credit?: Money | null }) {
  const locale = useRouteLocale();
  const { control } = useFormContext<VoucherFormValues>();
  const currency = useWatch({ control, name: "voucherCurrency" });

  return (
    <fieldset>
      <legend className="mb-3 text-sm font-semibold">
        {m.discountsVoucherCreditLegend({}, { locale })}
      </legend>
      <div className="grid gap-4 md:grid-cols-2">
        <FormField
          control={control}
          name="voucherValue"
          render={({ field, fieldState }) => (
            <FormItem>
              <FormLabel htmlFor="voucherValue">
                {m.discountsVoucherValueLabel({}, { locale })}
              </FormLabel>
              <FormControl>
                <MoneyInput
                  {...field}
                  id="voucherValue"
                  required
                  unit={Option.getOrUndefined(unitOf(currency))}
                  variant={fieldState.error ? "error" : "default"}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={control}
          name="voucherCurrency"
          render={({ field }) => (
            <FormItem>
              <FormLabel htmlFor="voucherCurrency">
                {m.discountsCurrencyLabel({}, { locale })}
              </FormLabel>
              <FormControl>
                <select
                  {...field}
                  className={selectClassName}
                  id="voucherCurrency"
                  required
                >
                  {workspaceCurrencyDefinitions.map((currency) => (
                    <option key={currency.code} value={currency.code}>
                      {currency.code} —{" "}
                      {formatCurrencyName({ currency: currency.code, locale })}
                    </option>
                  ))}
                </select>
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </div>
      <p className="mt-3 text-xs leading-5 text-navy-blue/70">
        {m.discountsVoucherCreditHint({}, { locale })}
      </p>
    </fieldset>
  );
}

const fieldId = (name: string, id?: string) => (id ? `${name}-${id}` : name);

const selectClassName =
  "min-h-12 w-full rounded-field border border-navy-blue/12 bg-white px-4 py-3 text-base outline-none focus-visible:border-burned-orange focus-visible:ring-4 focus-visible:ring-burned-orange/10";
