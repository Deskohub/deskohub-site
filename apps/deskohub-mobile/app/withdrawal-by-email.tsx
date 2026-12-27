import { WithdrawalCutOffScreen } from "../src/account/reservations/withdrawal-cut-off-screen";

// Outside the signed-in guard: the session has ended, and the customer must
// still be able to read where to send the withdrawal it cut off.
export default function WithdrawalByEmailRoute() {
  return <WithdrawalCutOffScreen />;
}
