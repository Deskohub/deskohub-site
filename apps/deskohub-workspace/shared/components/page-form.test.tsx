import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  act,
  type ReactNode,
  Suspense,
  startTransition,
  use,
  useEffect,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { Controller, useForm } from "react-hook-form";
import { elementOf, isLocked } from "@/shared/testing/dom-element.test-utils";
import { PageForm } from "./page-form";
import { Input } from "./ui/input";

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

test("a form that waits can't be edited until the page is ready", async () => {
  const input = (form: HTMLFormElement) =>
    elementOf(form.querySelector("input"), HTMLInputElement);
  const states: boolean[] = [];
  const form = await hydrateAfter(
    <PageForm className="space-y-4" waitsUntilReady>
      <Input aria-label="count" defaultValue="2" />
    </PageForm>,
    (early) => {
      states.push(isLocked(input(early)));
    }
  );
  states.push(isLocked(input(form)));

  expect(states).toEqual([true, false]);
});

/** Like the unlimited pass: its choice is state, and a request starts on load. */
function ChoiceForm({ request }: { readonly request: Promise<void> }) {
  const [choice, setChoice] = useState("first");
  const [pending, setPending] = useState<Promise<void>>();
  const [, setFetching] = useState(false);
  useEffect(() => {
    startTransition(() => setPending(request));
    const timer = setTimeout(() => flushSync(() => setFetching(true)));
    return () => clearTimeout(timer);
  }, [request]);
  if (pending) use(pending);
  return (
    <PageForm
      earlyFields={["choice"]}
      onEarlyEntries={(entries) => setChoice(String(entries.get("choice")))}
    >
      {["first", "second"].map((value) => (
        <input
          checked={choice === value}
          key={value}
          name="choice"
          onChange={() => setChoice(value)}
          type="radio"
          value={value}
        />
      ))}
    </PageForm>
  );
}

test("an early choice stays while a request is running", async () => {
  const request = Promise.withResolvers<void>();
  const form = await hydrateAfter(
    <Suspense>
      <ChoiceForm request={request.promise} />
    </Suspense>,
    (early) => {
      for (const radio of early.querySelectorAll("input")) {
        radio.checked = radio.value === "second";
      }
    }
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

  expect(new FormData(form).get("choice")).toBe("second");
  await act(async () => request.resolve());
  expect(new FormData(form).get("choice")).toBe("second");
});

type Values = {
  readonly name: string;
  readonly email: string;
  readonly kind: string;
  readonly phone?: string;
  readonly billing: { readonly city: string };
};

function ContactForm({
  onValues,
}: {
  readonly onValues: (values: Values) => void;
}) {
  const form = useForm<Values>({
    defaultValues: {
      name: "",
      email: "",
      kind: "old",
      billing: { city: "Praha" },
    },
  });
  return (
    <PageForm
      form={form}
      formFieldOf={(name) => (name === "city" ? "billing.city" : undefined)}
      onSubmit={form.handleSubmit(onValues)}
    >
      <Input {...form.register("name")} />
      <Controller
        control={form.control}
        name="email"
        render={({ field }) => <Input {...field} type="email" />}
      />
      <input type="radio" value="old" {...form.register("kind")} />
      <input type="radio" value="new" {...form.register("kind")} />
      <Input {...form.register("phone")} />
      <Controller
        control={form.control}
        name="billing.city"
        render={({ field }) => <Input {...field} name="city" />}
      />
      <output>{form.watch("name")}</output>
    </PageForm>
  );
}

test("registered and controlled fields keep and submit what was typed early", async () => {
  const onValues = mock((_values: Values) => {});
  const onEvent = mock(() => {});
  const form = await hydrateAfter(
    <ContactForm onValues={(values) => onValues(values)} />,
    (early) => {
      field(early, "name").value = "Test Person";
      field(early, "email").value = EMAIL;
      field(early, "phone").value = "+420 777 000 000";
      field(early, "city").value = "Brno";
      const choice = early.querySelector<HTMLInputElement>('[value="new"]');
      if (choice) choice.checked = true;
      for (const type of ["input", "change", "click", "focusout"]) {
        early.addEventListener(type, onEvent);
      }
    }
  );

  expect(onEvent).not.toHaveBeenCalled();
  expect(field(form, "name").value).toBe("Test Person");
  expect(field(form, "email").value).toBe(EMAIL);
  expect(form.querySelector("output")?.textContent).toBe("Test Person");
  await act(async () => form.requestSubmit());
  expect(onValues.mock.calls[0]?.[0]).toEqual({
    name: "Test Person",
    email: EMAIL,
    kind: "new",
    phone: "+420 777 000 000",
    billing: { city: "Brno" },
  });
});

function Choices() {
  const [size, setSize] = useState("5");
  const [months, setMonths] = useState("1");
  return (
    <PageForm
      data-choice={`${size} ${months}`}
      earlyFields={["size", "months"]}
      onEarlyEntries={(entries) => {
        setSize(String(entries.get("size") ?? size));
        setMonths(String(entries.get("months") ?? months));
      }}
    >
      {["5", "10"].map((option) => (
        <input
          checked={size === option}
          key={option}
          name="size"
          onChange={() => setSize(option)}
          type="radio"
          value={option}
        />
      ))}
      <select
        name="months"
        onChange={(event) => setMonths(event.target.value)}
        value={months}
      >
        <option value="1">1</option>
        <option value="3">3</option>
      </select>
    </PageForm>
  );
}

test("a form with its own state takes over the choices made early", async () => {
  const form = await hydrateAfter(<Choices />, (early) => {
    const choice = early.querySelector<HTMLInputElement>('[value="10"]');
    if (choice) choice.checked = true;
    field(early, "months").value = "3";
  });

  expect(form.dataset.choice).toBe("10 3");
  expect(form.querySelector<HTMLInputElement>(":checked")?.value).toBe("10");
});

test("an untouched form reports nothing", async () => {
  const onEarlyEntries = mock(() => {});
  await hydrateAfter(
    <PageForm
      earlyFields={["name", "size", "months"]}
      onEarlyEntries={onEarlyEntries}
    >
      <Input defaultValue="kept" name="name" />
      <input defaultChecked name="size" type="radio" value="5" />
      <input name="size" type="radio" value="10" />
      <select defaultValue="3" name="months">
        <option value="1">1</option>
        <option value="3">3</option>
      </select>
    </PageForm>,
    () => {}
  );

  expect(onEarlyEntries).not.toHaveBeenCalled();
});

function UnknownFieldForm() {
  const form = useForm({ defaultValues: { name: "", seats: 1 } });
  return (
    <PageForm form={form}>
      <Input {...form.register("name")} />
      <Input aria-label="city" name="city" />
      <Controller
        control={form.control}
        name="seats"
        render={({ field }) => (
          <Input
            {...field}
            onChange={(event) => field.onChange(Number(event.target.value))}
            type="number"
          />
        )}
      />
      <Input name="fixed" readOnly />
      <Input disabled name="closed" />
      <input name="token" type="hidden" />
    </PageForm>
  );
}

test("a field the form can't take over fails outside production", async () => {
  await expect(hydrateAfter(<UnknownFieldForm />, () => {})).rejects.toThrow(
    "in: city, seats."
  );
});

test("a field the form can't take over doesn't break the page in production", async () => {
  const environment = process.env.NODE_ENV;
  Reflect.set(process.env, "NODE_ENV", "production");
  try {
    const form = await hydrateAfter(<UnknownFieldForm />, (early) => {
      field(early, "name").value = "Test Person";
      field(early, "city").value = "Brno";
    });

    expect(field(form, "name").value).toBe("Test Person");
    expect(field(form, "city").value).toBe("Brno");
  } finally {
    Reflect.set(process.env, "NODE_ENV", environment);
  }
});
