import type { DotyposReservation, DotyposTable } from "@deskohub/dotypos";

/** The assigned table's name, or its ID when the table has no name. */
export const getAssignedTableName = (
  reservation: Pick<DotyposReservation, "_tableId">,
  tables: readonly DotyposTable[]
) => {
  const tableId = reservation._tableId;
  if (!tableId) return undefined;

  const tableName = tables.find((table) => table.id === tableId)?.name?.trim();

  return tableName || tableId;
};
