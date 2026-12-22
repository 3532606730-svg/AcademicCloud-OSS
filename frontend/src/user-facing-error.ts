// ERR-BOUNDARY01: the only uncoded Error whose message the UI may show
// verbatim. Product code that composes an already-localized, user-actionable
// sentence throws this; every other uncoded Error (browser TypeError,
// provider exception, internal invariant) is rendered through the localized
// catalog in i18n.ts and never leaks its raw message.
export class UserFacingError extends Error {
  readonly userFacing = true;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "UserFacingError";
  }
}

export function isUserFacingError(error: unknown): error is UserFacingError {
  return error instanceof Error && (error as { userFacing?: unknown }).userFacing === true;
}
