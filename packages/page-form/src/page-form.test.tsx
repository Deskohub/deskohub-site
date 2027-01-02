import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode, useState } from "react";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { Controller, useForm } from "react-hook-form";
import { PageForm } from "./page-form";

// The DOM must exist before React DOM loads so its event system binds to it.
GlobalRegistrator.register();
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const { hydrateRoot } = await import("react-dom/client");

const EMAIL = testEmailAddress("early");

let unmount = () => {};
afterEach(() => {
  act(() => unmount());
  document.body.replaceChildren();
});
afterAll(() => GlobalRegistrator.unregister());

/** Renders on the server, lets a visitor act, and then runs the scripts. */
const hydrateAfter = async (
  content: ReactNode,
  visit: (form: HTMLFormElement) => void
) => {
  const container = document.createElement("div");
  container.innerHTML = renderToString(content);
  document.body.append(container);
  const form = container.querySelector("form");
  if (!form) throw new Error("The form did not render.");
  visit(form);
  await act(async () => {
    const root = hydrateRoot(container, content);
    unmount = () => root.unmount();
  });
  return form;
};

const field = (form: HTMLFormElement, name: string) => {
  const found = form.querySelector<HTMLInputElement>(`[name="${name}"]`);
  if (!found) throw new Error(`No field ${name}.`);
  return found;
};

test("without an action, the server HTML asks the browser not to navigate", () => {
  const html = renderToStaticMarkup(<PageForm onSubmit={() => {}} />);

  expect(html).toContain('method="dialog"');
  expect(html).not.toContain("action=");
});

test("a filter keeps its GET address", () => {
  const html = renderToStaticMarkup(<PageForm action="/orders" method="get" />);

  expect(html).toContain('action="/orders"');
  expect(html).toContain('method="get"');
});

type Values = { readonly name: string; readonly email: string };

function ContactForm({
  onValues,
}: {
  readonly onValues: (values: Values) => void;
}) {
  const form = useForm<Values>({
    defaultValues: { name: "", email: "" },
    values: { name: "", email: "" },
  });
  return (
    <PageForm onSubmit={form.handleSubmit(onValues)}>
      <input {...form.register("name")} />
      <Controller
        control={form.control}
        name="email"
        render={({ field }) => <input {...field} />}
      />
    </PageForm>
  );
}

test("registered and controlled fields keep and submit what was typed early", async () => {
  const onValues = mock((_values: Values) => {});
  const form = await hydrateAfter(
    <ContactForm onValues={(values) => onValues(values)} />,
    (early) => {
      field(early, "name").value = "Test Person";
      field(early, "email").value = EMAIL;
    }
  );

  expect(field(form, "name").value).toBe("Test Person");
  expect(field(form, "email").value).toBe(EMAIL);
  await act(async () => form.requestSubmit());
  expect(onValues.mock.calls).toEqual([
    [{ name: "Test Person", email: EMAIL }],
  ]);
});

function Choices() {
  const [choice, setChoice] = useState({
    consent: false,
    months: "1",
    size: "5",
    tier: "open",
  });
  return (
    <PageForm data-choice={JSON.stringify(choice)}>
      {["5", "10", "20"].map((size) => (
        <input
          checked={choice.size === size}
          key={size}
          name="size"
          onChange={() => setChoice({ ...choice, size })}
          type="radio"
          value={size}
        />
      ))}
      {["open", "private"].map((tier) => (
        <input
          checked={choice.tier === tier}
          key={tier}
          name="tier"
          onChange={() => setChoice({ ...choice, tier })}
          type="radio"
          value={tier}
        />
      ))}
      <input
        checked={choice.consent}
        name="consent"
        onChange={(event) =>
          setChoice({ ...choice, consent: event.target.checked })
        }
        type="checkbox"
      />
      <select
        name="months"
        onChange={(event) =>
          setChoice({ ...choice, months: event.target.value })
        }
        value={choice.months}
      >
        <option value="1">1</option>
        <option value="3">3</option>
      </select>
    </PageForm>
  );
}

const choiceOf = (form: HTMLFormElement) =>
  JSON.parse(form.dataset.choice ?? "null");

test("every choice made early reaches the form's state", async () => {
  const form = await hydrateAfter(<Choices />, (early) => {
    const check = (selector: string) => {
      const input = early.querySelector<HTMLInputElement>(selector);
      if (input) input.checked = true;
    };
    check('[name="size"][value="20"]');
    check('[name="tier"][value="private"]');
    check('[name="consent"]');
    field(early, "months").value = "3";
  });

  expect(choiceOf(form)).toEqual({
    consent: true,
    months: "3",
    size: "20",
    tier: "private",
  });
  expect(
    Array.from(
      form.querySelectorAll<HTMLInputElement>(":checked"),
      (input) => input.value
    )
  ).toContain("20");

  // The replay leaves the group working: the first choice can be taken back.
  await act(async () =>
    form.querySelector<HTMLInputElement>('[name="size"][value="5"]')?.click()
  );
  expect(choiceOf(form).size).toBe("5");
});

test("an untouched form fires no change", async () => {
  const onInput = mock(() => {});
  await hydrateAfter(
    <PageForm onBlur={onInput} onChange={onInput}>
      <input defaultValue="kept" name="name" />
      <input defaultChecked name="size" type="radio" value="5" />
      <input name="size" type="radio" value="10" />
      <select defaultValue="3" name="months">
        <option value="1">1</option>
        <option value="3">3</option>
      </select>
    </PageForm>,
    () => {}
  );

  expect(onInput).not.toHaveBeenCalled();
});
