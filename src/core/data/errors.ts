/** Raised when a compare-and-set moved no rows: someone else changed it first. */
export class ConflictError extends Error {
  constructor() {
    super('conflict');
    this.name = 'ConflictError';
  }
}

/** A confirmed booking already holds one of these tables at that time (enforce_booking_tables). */
export class TableTakenError extends Error {
  constructor(public readonly tables: string) {
    super(`table already booked: ${tables}`);
    this.name = 'TableTakenError';
  }
}
