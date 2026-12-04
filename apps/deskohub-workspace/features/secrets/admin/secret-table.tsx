"use client";

import { Check, Copy, Eye, EyeOff } from "lucide-react";
import { useEffect, useState } from "react";
import {
  AdministrationDataTable,
  type AdministrationDataTableColumn,
} from "@/features/administration/components";
import { m } from "@/features/administration/i18n";
import { Button } from "@/shared/components/ui/button";
import { StatusBadge } from "@/shared/components/ui/status-badge";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import type { SecretEntry } from "./secrets.server";

const MASK = "••••••••••••";

/** Named secrets with masked values that can be revealed or copied. */
export function SecretTable({
  secrets,
}: {
  readonly secrets: readonly SecretEntry[];
}) {
  const locale = useRouteLocale();
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());

  const toggle = (name: string) =>
    setRevealed((current) => {
      const next = new Set(current);
      if (!next.delete(name)) next.add(name);
      return next;
    });

  const columns: AdministrationDataTableColumn<SecretEntry>[] = [
    {
      accessorKey: "name",
      header: m.secretsColumnName({}, { locale }),
      cell: ({ row }) => (
        <code className="font-mono text-sm font-medium">
          {row.original.name}
        </code>
      ),
    },
    {
      id: "value",
      header: m.secretsColumnValue({}, { locale }),
      enableSorting: false,
      cell: ({ row }) => {
        const secret = row.original;
        if (secret.state !== "set") {
          return (
            <StatusBadge tone="attention">
              {(secret.state === "unset"
                ? m.secretsStateUnset
                : m.secretsStateEmpty)({}, { locale })}
            </StatusBadge>
          );
        }
        return (
          <code
            className="break-all font-mono text-sm ph-no-capture"
            data-ph-mask=""
            data-ph-no-capture=""
          >
            {revealed.has(secret.name) ? secret.value : MASK}
          </code>
        );
      },
    },
  ];

  return (
    <AdministrationDataTable
      actionsLabel={m.secretsColumnActions({}, { locale })}
      ariaLabel={m.secretsListLabel({}, { locale })}
      columns={columns}
      data={[...secrets]}
      getRowId={(secret) => secret.name}
      renderActions={(secret) => {
        if (secret.state !== "set") return null;
        const isRevealed = revealed.has(secret.name);
        const toggleLabel = (isRevealed ? m.secretsHide : m.secretsReveal)(
          { name: secret.name },
          { locale }
        );
        return (
          <div className="flex justify-end gap-1">
            <Button
              aria-label={toggleLabel}
              aria-pressed={isRevealed}
              onClick={() => toggle(secret.name)}
              size="icon-sm"
              title={toggleLabel}
              type="button"
              variant="ghost"
            >
              {isRevealed ? (
                <EyeOff aria-hidden className="size-4" />
              ) : (
                <Eye aria-hidden className="size-4" />
              )}
            </Button>
            <SecretCopyButton name={secret.name} value={secret.value} />
          </div>
        );
      }}
    />
  );
}

function SecretCopyButton({
  name,
  value,
}: {
  readonly name: string;
  readonly value: string;
}) {
  const locale = useRouteLocale();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const label = copied
    ? m.secretsCopied({}, { locale })
    : m.secretsCopy({ name }, { locale });

  return (
    <Button
      aria-label={label}
      onClick={() => {
        void navigator.clipboard
          ?.writeText(value)
          .then(() => setCopied(true))
          .catch(() => undefined);
      }}
      size="icon-sm"
      title={label}
      type="button"
      variant="ghost"
    >
      {copied ? (
        <Check aria-hidden className="size-4" />
      ) : (
        <Copy aria-hidden className="size-4" />
      )}
    </Button>
  );
}
