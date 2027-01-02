import "@/shared/testing/workspace-test-env";
import { describe, expect, test } from "bun:test";
import { entryPackCoffeePrice } from "@deskohub/workspace-domain/features/passes/entry-pack-discovery";
import { Effect } from "effect";
import { entryPackOffers } from "@/features/passes/pass-offer";
import { formatMoney } from "@/shared/money/money";
import { showBookingResultSchema } from "./show-booking.schema";

const { customerAgentCatalog } = await import(
  "@deskohub/workspace-backend/features/agent-tools/customer-agent-catalog"
);
const { CallableAgentTools } = await import(
  "@deskohub/workspace-backend/features/agent-tools/agent-tool"
);
const {
  agentToolResultOf,
  makeAgentToolTestServices,
  unreadCustomerAgentToolServices,
} = await import("./agent-tools.test-utils");

const clients = ["chatgpt", "claude", "other"] as const;

const toNames = (tools: ReadonlyArray<{ readonly name: string }>) =>
  tools.map(({ name }) => name);

/** Every tool name the catalog lists to any client. */
const customerToolNames = new Set(
  clients.flatMap((client) =>
    toNames(customerAgentCatalog.forClient(client).tools)
  )
);

type ListedTool = ReturnType<
  typeof customerAgentCatalog.forClient
>["tools"][number];

/** What a directory reviews of a tool, without its implementation. */
const toListedCopy = ({
  name,
  title,
  description,
  access,
  readOnly,
  view,
}: ListedTool) => ({ name, title, description, access, readOnly, view });

describe("customerAgentCatalog", () => {
  test.each(clients)(
    "lists the customer tools available to %s in order",
    (client) => {
      expect(toNames(customerAgentCatalog.forClient(client).tools)).toEqual([
        "list_offerings",
        "check_availability",
        "get_quote",
        "show_booking",
        "start_reservation",
        "get_reservation_status",
        "list_my_reservations",
        ...(client === "chatgpt"
          ? []
          : [
              "open_subscription",
              "open_billing",
              "open_account_action",
              "open_reservation_action",
              "open_booking_action",
            ]),
      ]);
    }
  );

  test("lists no administration tool to any client or in llms.txt", () => {
    for (const tool of [
      ...clients.flatMap(
        (client) => customerAgentCatalog.forClient(client).tools
      ),
      ...customerAgentCatalog.published.tools,
    ]) {
      expect(tool.access).not.toBe("administration");
      expect(tool.name.startsWith("admin_")).toBe(false);
    }
  });

  test.each(["claude", "other"] as const)(
    "gives %s the published tools, with the start_reservation that books",
    (client) => {
      const { tools } = customerAgentCatalog.forClient(client);

      expect(toNames(tools)).toEqual(
        toNames(customerAgentCatalog.published.tools)
      );
      expect(
        tools.find(({ name }) => name === "start_reservation")
      ).toMatchObject({
        access: "signed-in",
        scope: "reservations:create",
        readOnly: false,
      });
    }
  );

  test("gives ChatGPT a start_reservation that books nothing and needs no sign-in", () => {
    const { tools } = customerAgentCatalog.forClient("chatgpt");
    const checkoutTools = customerAgentCatalog.forClient("other").tools;
    const startReservation = tools.find(
      ({ name }) => name === "start_reservation"
    );

    expect(startReservation).toMatchObject({
      access: "public",
      readOnly: true,
    });
    expect(startReservation?.destructive ?? false).toBe(false);
    // Only start_reservation is listed differently; the signed-in reads stay.
    expect(
      tools
        .filter(
          (tool, index) =>
            !Bun.deepEquals(
              toListedCopy(tool),
              checkoutTools[index] && toListedCopy(checkoutTools[index])
            )
        )
        .map(({ name }) => name)
    ).toEqual(["start_reservation"]);
  });

  test("publishes the retryable pass checkout only to clients that admit it", () => {
    const { tools, instructions } = customerAgentCatalog.forClient(
      "chatgpt",
      true
    );
    expect(toNames(tools)).toContain("list_passes");
    expect(toNames(tools)).not.toContain("start_pass_purchase");
    expect(instructions).not.toMatch(/start_pass_purchase|pay_url|status_url/);
    expect(
      customerAgentCatalog
        .forClient("claude", true)
        .tools.find(({ name }) => name === "start_pass_purchase")
    ).toMatchObject({
      access: "signed-in",
      scope: "passes:manage",
      idempotent: true,
    });
  });

  test("tells an assistant a pack's validity and coffee price before it starts a purchase", () => {
    const description = customerAgentCatalog
      .forClient("claude", true)
      .tools.find(({ name }) => name === "start_pass_purchase")?.description;
    for (const { product, validityMonths } of entryPackOffers) {
      expect(description).toContain(
        `${product.size} entries are valid for ${validityMonths} months`
      );
    }
    expect(description).toContain(formatMoney(entryPackCoffeePrice, "en-US"));
  });

  test.each(clients)(
    "names a customer tool in %s's instructions only when it lists the tool",
    (client) => {
      const { tools, instructions } = customerAgentCatalog.forClient(client);
      const named = [...customerToolNames].filter((name) =>
        new RegExp(`\\b${name}\\b`).test(instructions)
      );

      expect(named.length).toBeGreaterThan(0);
      expect(toNames(tools)).toEqual(expect.arrayContaining(named));
    }
  );

  test("gives llms.txt the guidance a client admitting checkout is given", () => {
    const { guidance } = customerAgentCatalog.published;

    expect(guidance).not.toBe("");
    for (const client of ["claude", "other"] as const) {
      expect(customerAgentCatalog.forClient(client).instructions).toContain(
        guidance
      );
    }
    expect(
      customerAgentCatalog.forClient("chatgpt").instructions
    ).not.toContain(guidance);
  });

  test.each([
    ["chatgpt", "reservation_page"],
    ["claude", "reserve"],
    ["other", "reserve"],
  ] as const)(
    "lets %s's booking view, for a caller who may start a booking, finish as %s",
    async (client, mode) => {
      const showBooking = customerAgentCatalog
        .forClient(client)
        .tools.find(({ name }) => name === "show_booking");
      if (showBooking === undefined) throw new Error("No show_booking");
      const result = await showBooking
        .call({})
        .pipe(
          Effect.provideService(
            CallableAgentTools,
            new Set(["show_booking", "start_reservation"])
          ),
          Effect.provide(makeAgentToolTestServices().layer),
          // show_booking reads only the public services the test layer has.
          Effect.provide(unreadCustomerAgentToolServices),
          Effect.runPromise
        )
        .then(agentToolResultOf(showBookingResultSchema));

      expect(result.booking_mode).toBe(mode);
    }
  );
});
