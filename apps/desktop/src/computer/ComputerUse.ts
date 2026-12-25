import type { ComputerAutomationActionBatchInput } from "@t3tools/contracts/computerActions";
import type { ComputerAutomationObservationOptions } from "@t3tools/contracts/computerCaptureOptions";
import type {
  ComputerAutomationActionResult,
  ComputerAutomationSnapshot,
} from "@t3tools/contracts/computerCaptureResult";
import {
  ComputerAutomationInputCleanup,
  type ComputerAutomationStatus,
} from "@t3tools/contracts/computerStatus";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

const ComputerUseOperation = Schema.Literals([
  "status",
  "requestView",
  "requestControl",
  "rememberView",
  "rememberControl",
  "requestAvailability",
  "releaseAvailability",
  "snapshot",
  "act",
  "release",
  "forget",
]);
type ComputerUseOperation = typeof ComputerUseOperation.Type;

/** Adds batch progress to one failed desktop action. */
export class ComputerUseActionError extends Schema.TaggedError<ComputerUseActionError>()(
  "ComputerUseActionError",
  {
    actionIndex: Schema.Int,
    completedActionCount: Schema.Int,
    actionType: Schema.String,
    cause: Schema.Defect(),
    cleanup: Schema.optional(ComputerAutomationInputCleanup),
  },
) {
  override get message(): string {
    return `desktop action ${this.actionIndex} (${this.actionType}) failed.`;
  }
}

/** Adds operation context to an unexpected desktop failure. */
export class ComputerUseOperationError extends Schema.TaggedError<ComputerUseOperationError>()(
  "ComputerUseOperationError",
  {
    operation: ComputerUseOperation,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `desktop computer-use operation ${this.operation} failed.`;
  }
}

/** Reports an invalid or conflicting logical lease above the native session. */
export class ComputerUseLeaseError extends Schema.TaggedError<ComputerUseLeaseError>()(
  "ComputerUseLeaseError",
  {
    code: Schema.Literals([
      "desktop-busy",
      "desktop-lease-required",
      "desktop-target-mismatch",
      "request-cancelled",
      "permission-denied",
    ]),
    cause: Schema.String,
  },
) {
  override get message(): string {
    return this.cause;
  }
}

export const ComputerUseError = Schema.Union([
  ComputerUseActionError,
  ComputerUseOperationError,
  ComputerUseLeaseError,
]);
export type ComputerUseError = typeof ComputerUseError.Type;
export interface ComputerUseShape {
  readonly status: Effect.Effect<ComputerAutomationStatus>;
  readonly requestView: Effect.Effect<ComputerAutomationStatus, ComputerUseError>;
  readonly requestControl: Effect.Effect<ComputerAutomationStatus, ComputerUseError>;
  readonly rememberView: Effect.Effect<ComputerAutomationStatus, ComputerUseError>;
  readonly rememberControl: Effect.Effect<ComputerAutomationStatus, ComputerUseError>;
  readonly requestAvailability: Effect.Effect<ComputerAutomationStatus, ComputerUseError>;
  readonly releaseAvailability: Effect.Effect<ComputerAutomationStatus, ComputerUseError>;
  readonly snapshot: (
    input: ComputerAutomationObservationOptions,
  ) => Effect.Effect<ComputerAutomationSnapshot, ComputerUseError>;
  readonly act: (
    input: ComputerAutomationActionBatchInput,
    beforeAction?: Effect.Effect<void, ComputerUseError>,
  ) => Effect.Effect<ReadonlyArray<ComputerAutomationActionResult>, ComputerUseError>;
  readonly releaseInputs: Effect.Effect<void, ComputerUseError>;
  readonly cancelPendingAccess: Effect.Effect<void, ComputerUseError>;
  readonly release: Effect.Effect<void, ComputerUseError>;
  readonly forget: Effect.Effect<void, ComputerUseError>;
}

export class ComputerUse extends Context.Service<ComputerUse, ComputerUseShape>()(
  "@t3tools/desktop/computer/ComputerUse",
) {}
