// Typed failure contract.
//
// Every failure boundary in the application produces a code plus a message
// that is already fit for the user. Callers switch on the code; they never
// inspect message text (the old UI matched `message.startsWith("16-bit")`).

export type ViceErrorCode =
  /** File could not be decoded or is refused by the full-depth path. */
  | "decode"
  /** The requested scale/mode is not supported for this source. */
  | "capability"
  /** The measured byte model refuses this job on this device. */
  | "admission"
  /** The engine returned an error or a worker failed. */
  | "engine"
  /** Export encoder refused or the result exceeds canvas limits. */
  | "export"
  /** Run was cancelled by the user or superseded. */
  | "cancelled"
  /** The workspace was unmounted mid-run. */
  | "unmounted";

export class ViceError extends Error {
  readonly code: ViceErrorCode;

  constructor(code: ViceErrorCode, message: string) {
    super(message);
    this.name = "ViceError";
    this.code = code;
  }
}

/** Wrap an unknown thrown value in the contract, keeping actionable text. */
export function asViceError(e: unknown, code: ViceErrorCode, fallback: string): ViceError {
  if (e instanceof ViceError) return e;
  if (e instanceof Error && e.message) return new ViceError(code, e.message);
  return new ViceError(code, fallback);
}

/** Cancellation/unmount are control flow, not user-facing failures. */
export function isRunAbandoned(e: unknown): boolean {
  return e instanceof ViceError && (e.code === "cancelled" || e.code === "unmounted");
}
