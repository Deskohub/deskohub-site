let revision = 0;

/** Counts the occupancy changes this process has sent to Dotypos. */
export const currentOccupancyRevision = (): number => revision;

/** Makes later browsing reads in this process skip occupancy read before now. */
export const advanceOccupancyRevision = (): void => {
  revision += 1;
};
