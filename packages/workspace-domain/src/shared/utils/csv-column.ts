export type CsvCell = string | number | null | undefined;

/** One CSV column: its header and how a row fills its cell. */
export type CsvColumn<Row> = {
  readonly header: string;
  readonly value: (row: Row) => CsvCell;
};
