ALTER TABLE "fio_payment_settlements" DROP CONSTRAINT "fio_payment_settlements_reference_check", ADD CONSTRAINT "fio_payment_settlements_reference_check" CHECK (("order_id" is null) = ("payment_attempt_id" is null)
        and ("disposition" in ('discrepancy', 'refunded') or "order_id" is not null)
        and ("order_id" is null or "variable_symbol" is not null));