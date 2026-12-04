"use client";

import { Check, Copy, Eye, EyeOff, X } from "lucide-react";
import { createContext, use, useState } from "react";
import {
  AdministrationDataTable,
  type AdministrationDataTableColumn,
} from "@/features/administration/components";
import { m } from "@/features/administration/i18n";
import { useClipboardCopy } from "@/shared/browser/use-clipboard-copy";
import { Button } from "@/shared/components/ui/button";
import { StatusBadge } from "@/shared/components/ui/status-badge";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import type { SecretEntry } from "./secrets.server";

const MASK = "••••••••••••";

/**
 * The names whose values show. The table keeps its cells across renders, so
 * the value cell subscribes to this context instead of reading component
 * state through its column closure.
 */
const RevealedSecrets = createContext<ReadonlySet<string>>(new Set());

function SecretValue({
  name,
  value,
}: {
  readonly name: string;
  readonly value: string;
}) {
  const revealed = use(RevealedSecrets).has(name);
  return (
    <code
      className="break-all font-mono text-sm ph-no-capture"
      data-ph-mask=""
      data-ph-no-capture=""
    >
      {revealed ? value : MASK}
    </code>
  );
}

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
              {m.secretsStateUnset({}, { locale })}
            </StatusBadge>
          );
        }
        return <SecretValue name={secret.name} value={secret.value} />;
      },
    },
  ];

  return (
    <RevealedSecrets value={revealed}>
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
    </RevealedSecrets>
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
  const clipboard = useClipboardCopy();
  const label = {
    copied: m.secretsCopied({}, { locale }),
    failed: m.secretsCopyFailed({}, { locale }),
    idle: m.secretsCopy({ name }, { locale }),
  }[clipboard.status];
  const Icon = { copied: Check, failed: X, idle: Copy }[clipboard.status];

  return (
    <Button
      aria-label={label}
      onClick={() => void clipboard.copy(value)}
      size="icon-sm"
      title={label}
      type="button"
      variant="ghost"
    >
      <Icon aria-hidden className="size-4" />
    </Button>
  );
}
