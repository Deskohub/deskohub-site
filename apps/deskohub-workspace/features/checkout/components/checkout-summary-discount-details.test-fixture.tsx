import { Schema } from "effect";
import { createRoot } from "react-dom/client";
import { discountIdSchema } from "@/features/discounts/contracts";
import { Button } from "@/shared/components/ui/button";
import { CheckoutSummaryDiscountDetails } from "./checkout-summary-discount-details";

function Fixture() {
  return (
    <div className="fixture-stage">
      <Button type="button">Before</Button>
      <CheckoutSummaryDiscountDetails
        discounts={[
          {
            amount: { currency: "CZK", exponent: 2, value: 27_500 },
            discount: {
              adjustment: { basisPoints: 5000, kind: "percentage" },
              id: Schema.decodeUnknownSync(discountIdSchema)("summer-sale"),
              label: "Summer sale",
            },
          },
        ]}
        locale="en-US"
        productLabel="Reserved Desk"
      />
    </div>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<Fixture />);
