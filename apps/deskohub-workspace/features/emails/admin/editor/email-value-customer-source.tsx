"use client";

import type { EmailCustomerField } from "@deskohub/workspace-admin-api";
import { m } from "@/features/administration/i18n";
import { Checkbox } from "@/shared/components/ui/checkbox";
import { CompactLabel } from "@/shared/components/ui/compact-field-controls";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import type {
  EmailDraftValueDefinition,
  EmailDraftValueSource,
} from "./email-draft-form";
import {
  EmailFieldProblems,
  useEmailFieldProblems,
} from "./email-editor-context";
import { emailEditorFieldIds } from "./email-editor-field-ids";
import {
  type EmailCustomerFieldPath,
  emailCustomerFieldPathLabel,
  emailCustomerScalarPaths,
  selectedEmailCustomerField,
  selectedEmailCustomerFieldPaths,
} from "./email-value-options";

const pathKey = (path: EmailCustomerFieldPath) => JSON.stringify(path);

type CustomerRecordField = Extract<EmailCustomerField, { kind: "record" }>;

/** The fields of a record, or of a list's records, that the value includes. */
function EmailValueRecordFields({
  definition,
  index,
  item,
  onChange,
  source,
}: {
  readonly definition: EmailDraftValueDefinition;
  readonly index: number;
  readonly item: CustomerRecordField;
  readonly onChange: (source: EmailDraftValueSource) => void;
  readonly source: EmailDraftValueSource;
}) {
  const locale = useRouteLocale();
  const fieldsId = emailEditorFieldIds.valueSetting(index, "fields");
  const fieldsProblems = useEmailFieldProblems(fieldsId);
  const fieldPaths = emailCustomerScalarPaths(item);
  const chosen = new Set(
    selectedEmailCustomerFieldPaths(definition).map(pathKey)
  );

  const toggleField = (path: EmailCustomerFieldPath, include: boolean) => {
    const next = new Set(chosen);
    if (include) next.add(pathKey(path));
    else next.delete(pathKey(path));
    const fields = fieldPaths.filter((option) => next.has(pathKey(option)));
    const { fields: _fields, ...rest } = source;
    onChange({
      ...rest,
      ...(fields.length > 0 && { fields: fields.map((path) => [...path]) }),
    });
  };

  return (
    <fieldset
      id={fieldsId}
      tabIndex={-1}
      className="space-y-2 outline-none"
      aria-describedby={fieldsProblems.describedBy}
    >
      <legend className="font-medium text-sm leading-none">
        {m.emailsEditorValuesFieldsLabel({}, { locale })}
      </legend>
      <p className="text-navy-blue/55 text-xs">
        {m.emailsEditorValuesFieldsHint({}, { locale })}
      </p>
      <div className="grid gap-x-4 gap-y-1.5 sm:grid-cols-2">
        {fieldPaths.map((path, position) => {
          const checkboxId = `${fieldsId}-${position}`;
          return (
            <div key={pathKey(path)} className="flex items-center gap-2">
              <Checkbox
                id={checkboxId}
                className="size-5"
                checked={chosen.has(pathKey(path))}
                {...fieldsProblems.controlProps}
                onCheckedChange={(checked) =>
                  toggleField(path, checked === true)
                }
              />
              <CompactLabel
                htmlFor={checkboxId}
                className="min-w-0"
                tone="code"
              >
                {emailCustomerFieldPathLabel(path)}
              </CompactLabel>
            </div>
          );
        })}
      </div>
      <EmailFieldProblems fieldId={fieldsId} />
    </fieldset>
  );
}

/** Which fields a customer value that is a record, or a list of records, includes. */
export function EmailValueCustomerSource({
  definition,
  index,
  onChange,
}: {
  readonly definition: EmailDraftValueDefinition;
  readonly index: number;
  readonly onChange: (source: EmailDraftValueSource) => void;
}) {
  const field = selectedEmailCustomerField(definition);
  const source = definition.source;
  if (!field || !source) return;
  const item = field.kind === "list" ? field.element : field;
  if (item.kind !== "record") return;
  return (
    <EmailValueRecordFields
      definition={definition}
      index={index}
      item={item}
      onChange={onChange}
      source={source}
    />
  );
}
