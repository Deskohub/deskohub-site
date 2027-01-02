let revision = 0;

/** Counts the reservation writes this process has sent to Dotypos. */
export const currentReservationRevision = (): number => revision;

/** Makes later browsing reads in this process skip reservations read before now. */
export const advanceReservationRevision = (): void => {
  revision += 1;
};
