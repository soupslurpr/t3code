import type { ComputerAutomationActInput } from "@t3tools/contracts/computerActions";
import type {
  ComputerAutomationAccessInput,
  ComputerAutomationObservationOptions,
} from "@t3tools/contracts/computerCaptureOptions";
import {
  type ComputerAutomationActionResult,
  ComputerAutomationObservation,
  ComputerAutomationSnapshot,
} from "@t3tools/contracts/computerCaptureResult";
import type { ComputerDesktopSelector } from "@t3tools/contracts/computerDesktop";
import { ComputerAutomationStatus } from "@t3tools/contracts/computerStatus";
import {
  DesktopComputerAutomationAccessRequestSchema,
  DesktopComputerAutomationActRequestSchema,
  DesktopComputerAutomationAvailabilityRequestSchema,
  type DesktopComputerAutomationResult,
  DesktopComputerAutomationSnapshotRequestSchema,
  DesktopComputerAutomationTargetRequestSchema,
  makeDesktopComputerAutomationResultSchema,
} from "@t3tools/contracts/desktopComputerBridge";
import {
  type DesktopComputerAutomationContext,
  DesktopComputerAutomationContextSchema,
} from "@t3tools/contracts/desktopComputerContext";
import {
  UserDesktopExecutionInput,
  UserDesktopExecutionResult,
} from "@t3tools/contracts/desktopExecution";
import {
  UserDesktopTransferRequest,
  UserDesktopTransferResult,
} from "@t3tools/contracts/desktopTransfer";
import { UserDesktopHostRegistration } from "@t3tools/contracts/userDesktop";
import { toComputerAutomationFailure } from "@t3tools/shared/computerAutomationFailure";
import {
  captureComputerTemporalFrame,
  captureComputerTemporalSequence,
} from "@t3tools/shared/computerTemporalCapture";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ComputerUseCoordinatorShape } from "../../computer/ComputerLeases.ts";
import * as ComputerUse from "../../computer/ComputerUse.ts";
import * as ComputerUseCoordinator from "../../computer/ComputerUseCoordinator.ts";
import * as DesktopScreenPermissions from "../../computer/DesktopScreenPermissions.ts";
import * as UserDesktopIdentity from "../../computer/UserDesktopIdentity.ts";
import { DesktopExecution } from "../../process/DesktopExecution.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const DEFAULT_ACTION_OBSERVATION_DELAY_MS = 250;
const OBSERVATION_FAILURE_DETAIL = "desktop action completed, but its follow-up observation failed";
const LOCAL_RENDERER_CONTROLLER_ID = "local-renderer";
const LOCAL_RENDERER_CONTEXT = {
  controllerId: LOCAL_RENDERER_CONTROLLER_ID,
  controllerKind: "local",
} as const;

type TemporalObservation = NonNullable<ComputerAutomationActInput["temporalObservation"]>;

export const getUserDesktopHost = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_USER_DESKTOP_HOST_CHANNEL,
  result: UserDesktopHostRegistration,
  handler: Effect.fn("desktop.ipc.computer.getUserDesktopHost")(function* () {
    const identity = yield* UserDesktopIdentity.UserDesktopIdentity;
    return identity.registration;
  }),
});

/** Resolves the logical controller used for one context-free local IPC call. */
const requestContext = (
  context: DesktopComputerAutomationContext | void,
): DesktopComputerAutomationContext => context ?? LOCAL_RENDERER_CONTEXT;

/** Converts internal failures to the bounded result allowed across Electron IPC. */
function computerResult<Value, Error, Requirements>(
  effect: Effect.Effect<Value, Error, Requirements>,
): Effect.Effect<DesktopComputerAutomationResult<Value>, never, Requirements> {
  return effect.pipe(
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catch((cause) =>
      Effect.succeed({
        ok: false as const,
        error: toComputerAutomationFailure(cause),
      }),
    ),
  );
}

/** Rejects non-local or Agent targets before touching the local User desktop coordinator. */
const withLocalUserDesktop = Effect.fn("desktop.ipc.computer.withLocalUserDesktop")(function* <
  A,
  E,
  R,
>(
  desktop: ComputerDesktopSelector,
  operation: ComputerUse.ComputerUseOperationError["operation"],
  run: (computer: ComputerUseCoordinatorShape) => Effect.Effect<A, E, R>,
) {
  const identity = yield* UserDesktopIdentity.UserDesktopIdentity;
  if (desktop.kind === "agent") {
    return yield* new ComputerUse.ComputerUseOperationError({
      operation,
      cause: new Error("Agent desktops are owned by the environment server"),
    });
  }
  if (desktop.desktopId !== identity.registration.desktopId) {
    return yield* new ComputerUse.ComputerUseLeaseError({
      code: "desktop-target-mismatch",
      cause: "the requested user desktop does not match this desktop host",
    });
  }
  const computer = yield* ComputerUseCoordinator.ComputerUseCoordinator;
  return yield* run(computer);
});

/** Reconciles status metadata with a display measured by the same observation. */
function statusWithObservedDisplay(
  status: ComputerAutomationStatus,
  snapshot: ComputerAutomationSnapshot,
): ComputerAutomationStatus {
  if (!status.displays.some((display) => display.id === snapshot.display.id)) return status;
  return {
    ...status,
    displays: status.displays.map((display) =>
      display.id === snapshot.display.id ? snapshot.display : display,
    ),
  };
}

/** Captures a best-effort observation after the desktop has settled. */
function observeComputer(
  computer: ComputerUseCoordinatorShape,
  options: ComputerAutomationObservationOptions | false,
  status?: ComputerAutomationStatus,
  context: DesktopComputerAutomationContext = LOCAL_RENDERER_CONTEXT,
): Effect.Effect<ComputerAutomationObservation> {
  if (options === false) {
    return Effect.succeed(status === undefined ? {} : { status });
  }
  return computer.snapshot(context, options).pipe(
    Effect.flatMap((snapshot) => {
      if (status === undefined) return Effect.succeed({ snapshot });
      return computer.status(context).pipe(
        Effect.map((refreshed) => ({
          status: statusWithObservedDisplay(
            {
              ...status,
              ...(refreshed.captureHealth === undefined
                ? {}
                : { captureHealth: refreshed.captureHealth }),
            },
            snapshot,
          ),
          snapshot,
        })),
        Effect.orElseSucceed(() => ({
          status: statusWithObservedDisplay(status, snapshot),
          snapshot,
        })),
      );
    }),
    Effect.orElseSucceed((): ComputerAutomationObservation => ({
      ...(status === undefined ? {} : { status }),
      detail: OBSERVATION_FAILURE_DETAIL,
    })),
  );
}

/** Performs one desktop action and returns its resulting screen observation. */
function actAndObserve(
  computer: ComputerUseCoordinatorShape,
  action: Effect.Effect<
    ReadonlyArray<ComputerAutomationActionResult>,
    ComputerUse.ComputerUseError
  >,
  options: ComputerAutomationObservationOptions | false,
  context: DesktopComputerAutomationContext = LOCAL_RENDERER_CONTEXT,
): Effect.Effect<ComputerAutomationObservation, ComputerUse.ComputerUseError> {
  return action.pipe(
    Effect.zipWith(
      observeComputer(computer, options, undefined, context),
      (actionResults, observation) => ({ ...observation, actionResults }),
    ),
  );
}

/** Builds the screenshot-only request used for one local temporal frame. */
function temporalSnapshotInput(capture: TemporalObservation): ComputerAutomationObservationOptions {
  return {
    ...(capture.displayId === undefined ? {} : { displayId: capture.displayId }),
    includeAccessibility: false,
    screenshot: capture.screenshot ?? {},
  };
}

/** Executes one action and temporal capture inside a single desktop IPC request. */
const actWithTemporalObservation = Effect.fn("desktop.ipc.computer.actWithTemporalObservation")(
  function* (input: {
    readonly computer: ComputerUseCoordinatorShape;
    readonly context: DesktopComputerAutomationContext;
    readonly request: ComputerAutomationActInput;
    readonly observation: ComputerAutomationObservationOptions | false;
  }) {
    const { desktop: _desktop, temporalObservation, ...actionInput } = input.request;
    const action = actAndObserve(
      input.computer,
      input.computer.act(input.context, actionInput),
      input.observation,
      input.context,
    );
    if (temporalObservation === undefined) return yield* action;
    const captureInput = {
      capture: temporalObservation,
      snapshot: input.computer.snapshot(input.context, temporalSnapshotInput(temporalObservation)),
    };
    if ((temporalObservation.start ?? "before-actions") === "after-actions") {
      const observation = yield* action;
      const temporalSequence = yield* captureComputerTemporalSequence(captureInput);
      return { ...observation, temporalSequence };
    }

    const startedAtMs = yield* Clock.currentTimeMillis;
    const firstFrame = yield* captureComputerTemporalFrame({
      ...captureInput,
      index: 0,
      startedAtMs,
    });
    const [observation, temporalSequence] = yield* Effect.all(
      [action, captureComputerTemporalSequence({ ...captureInput, startedAtMs, firstFrame })],
      { concurrency: "unbounded" },
    );
    return { ...observation, temporalSequence };
  },
);

function makeAccessMethod(input: {
  readonly channel: string;
  readonly span: string;
  readonly operation: "requestView" | "requestControl";
  readonly grant: (
    computer: ComputerUseCoordinatorShape,
    context: DesktopComputerAutomationContext,
    request: ComputerAutomationAccessInput,
  ) => Effect.Effect<ComputerAutomationStatus, ComputerUse.ComputerUseError>;
  readonly observation: (
    request: ComputerAutomationAccessInput,
  ) => ComputerAutomationObservationOptions | false;
}) {
  return DesktopIpc.makeIpcMethod({
    channel: input.channel,
    payload: DesktopComputerAutomationAccessRequestSchema,
    result: makeDesktopComputerAutomationResultSchema(ComputerAutomationObservation),
    handler: Effect.fn(input.span)(function* (request) {
      const context = requestContext(request.context);
      return yield* computerResult(
        withLocalUserDesktop(request.input.desktop, input.operation, (computer) =>
          input
            .grant(computer, context, request.input)
            .pipe(
              Effect.flatMap((status) =>
                observeComputer(computer, input.observation(request.input), status, context),
              ),
            ),
        ),
      );
    }),
  });
}

const status = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_STATUS_CHANNEL,
  payload: DesktopComputerAutomationTargetRequestSchema,
  result: makeDesktopComputerAutomationResultSchema(ComputerAutomationStatus),
  handler: Effect.fn("desktop.ipc.computer.status")(function* (request) {
    return yield* computerResult(
      withLocalUserDesktop(request.input.desktop, "status", (computer) =>
        computer.status(requestContext(request.context)),
      ),
    );
  }),
});

const requestAvailability = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_REQUEST_AVAILABILITY_CHANNEL,
  payload: DesktopComputerAutomationAvailabilityRequestSchema,
  result: makeDesktopComputerAutomationResultSchema(ComputerAutomationStatus),
  handler: Effect.fn("desktop.ipc.computer.requestAvailability")(function* (request) {
    return yield* computerResult(
      withLocalUserDesktop(request.input.desktop, "requestAvailability", (computer) =>
        computer.requestAvailability(requestContext(request.context)),
      ),
    );
  }),
});

const releaseAvailability = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_RELEASE_AVAILABILITY_CHANNEL,
  payload: DesktopComputerAutomationAvailabilityRequestSchema,
  result: makeDesktopComputerAutomationResultSchema(ComputerAutomationStatus),
  handler: Effect.fn("desktop.ipc.computer.releaseAvailability")(function* (request) {
    return yield* computerResult(
      withLocalUserDesktop(request.input.desktop, "releaseAvailability", (computer) =>
        computer.releaseAvailability(requestContext(request.context)),
      ),
    );
  }),
});

const requestView = makeAccessMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_REQUEST_VIEW_CHANNEL,
  span: "desktop.ipc.computer.requestView",
  operation: "requestView",
  grant: (computer, context, input) => computer.requestView(context, input),
  observation: (input) => (input.acquireLease === false ? false : (input.observation ?? {})),
});

const requestControl = makeAccessMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_REQUEST_CONTROL_CHANNEL,
  span: "desktop.ipc.computer.requestControl",
  operation: "requestControl",
  grant: (computer, context, input) => computer.requestControl(context, input),
  observation: (input) => (input.acquireLease === false ? false : (input.observation ?? {})),
});

const rememberView = makeAccessMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_REMEMBER_VIEW_CHANNEL,
  span: "desktop.ipc.computer.rememberView",
  operation: "requestView",
  grant: (computer, context) => computer.rememberView(context),
  observation: (input) => input.observation ?? false,
});

const rememberControl = makeAccessMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_REMEMBER_CONTROL_CHANNEL,
  span: "desktop.ipc.computer.rememberControl",
  operation: "requestControl",
  grant: (computer, context) => computer.rememberControl(context),
  observation: (input) => input.observation ?? false,
});

/** Interrupts one agent controller without ending its existing view or availability leases. */
const interrupt = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_INTERRUPT_CHANNEL,
  payload: DesktopComputerAutomationTargetRequestSchema,
  result: makeDesktopComputerAutomationResultSchema(ComputerAutomationStatus),
  handler: Effect.fn("desktop.ipc.computer.interrupt")(function* (request) {
    return yield* computerResult(
      withLocalUserDesktop(request.input.desktop, "release", (computer) =>
        computer.interrupt(requestContext(request.context)),
      ),
    );
  }),
});

const forceRelease = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_FORCE_RELEASE_CHANNEL,
  payload: DesktopComputerAutomationTargetRequestSchema,
  result: makeDesktopComputerAutomationResultSchema(ComputerAutomationStatus),
  handler: Effect.fn("desktop.ipc.computer.forceRelease")(function* (request) {
    return yield* computerResult(
      withLocalUserDesktop(request.input.desktop, "release", (computer) =>
        computer.forceRelease(requestContext(request.context)),
      ),
    );
  }),
});

const forceForgetControl = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_FORCE_FORGET_CONTROL_CHANNEL,
  payload: DesktopComputerAutomationTargetRequestSchema,
  result: makeDesktopComputerAutomationResultSchema(Schema.Void),
  handler: Effect.fn("desktop.ipc.computer.forceForgetControl")(function* (request) {
    return yield* computerResult(
      withLocalUserDesktop(request.input.desktop, "forget", (computer) =>
        computer.forceForget(requestContext(request.context)),
      ),
    );
  }),
});

const snapshot = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_SNAPSHOT_CHANNEL,
  payload: DesktopComputerAutomationSnapshotRequestSchema,
  result: makeDesktopComputerAutomationResultSchema(ComputerAutomationSnapshot),
  handler: Effect.fn("desktop.ipc.computer.snapshot")(function* (request) {
    const { desktop, ...observation } = request.input;
    return yield* computerResult(
      withLocalUserDesktop(desktop, "snapshot", (computer) =>
        computer.snapshot(requestContext(request.context), observation),
      ),
    );
  }),
});

const act = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_ACT_CHANNEL,
  payload: DesktopComputerAutomationActRequestSchema,
  result: makeDesktopComputerAutomationResultSchema(ComputerAutomationObservation),
  handler: Effect.fn("desktop.ipc.computer.act")(function* (request) {
    const context = requestContext(request.context);
    const observation =
      request.input.observation === false
        ? false
        : {
            ...request.input.observation,
            delayMs: request.input.observation?.delayMs ?? DEFAULT_ACTION_OBSERVATION_DELAY_MS,
          };
    return yield* computerResult(
      withLocalUserDesktop(request.input.desktop, "act", (computer) =>
        actWithTemporalObservation({
          observation,
          context,
          computer,
          request: request.input,
        }),
      ),
    );
  }),
});

const release = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_RELEASE_CHANNEL,
  payload: DesktopComputerAutomationTargetRequestSchema,
  result: makeDesktopComputerAutomationResultSchema(ComputerAutomationStatus),
  handler: Effect.fn("desktop.ipc.computer.release")(function* (request) {
    return yield* computerResult(
      withLocalUserDesktop(request.input.desktop, "release", (computer) =>
        computer.release(requestContext(request.context)),
      ),
    );
  }),
});

const forgetControl = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_FORGET_CONTROL_CHANNEL,
  payload: DesktopComputerAutomationTargetRequestSchema,
  result: makeDesktopComputerAutomationResultSchema(Schema.Void),
  handler: Effect.fn("desktop.ipc.computer.forgetControl")(function* (request) {
    return yield* computerResult(
      withLocalUserDesktop(request.input.desktop, "forget", (computer) =>
        computer.forget(requestContext(request.context), request.input.permission),
      ),
    );
  }),
});

const cancelPreparation = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.COMPUTER_AUTOMATION_CANCEL_PREPARATION_CHANNEL,
  payload: DesktopComputerAutomationContextSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.computer.cancelPreparation")(function* (context) {
    const permissions = yield* DesktopScreenPermissions.DesktopScreenPermissions;
    yield* permissions.cancel(context);
  }),
});

const execution = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.COMPUTER_EXECUTION_CHANNEL,
  payload: Schema.Struct({
    input: UserDesktopExecutionInput,
    context: DesktopComputerAutomationContextSchema,
  }),
  result: makeDesktopComputerAutomationResultSchema(UserDesktopExecutionResult),
  handler: Effect.fn("desktop.ipc.computer.execution")(function* (request) {
    return yield* computerResult((yield* DesktopExecution).invoke(request.context, request.input));
  }),
});

const transfer = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.COMPUTER_TRANSFER_CHANNEL,
  payload: Schema.Struct({
    input: UserDesktopTransferRequest,
    context: DesktopComputerAutomationContextSchema,
  }),
  result: makeDesktopComputerAutomationResultSchema(UserDesktopTransferResult),
  handler: Effect.fn("desktop.ipc.computer.transfer")(function* (request) {
    return yield* computerResult(
      (yield* DesktopExecution).transfer(request.context, request.input),
    );
  }),
});

export const userDesktopMethods = [
  status,
  requestAvailability,
  releaseAvailability,
  requestView,
  requestControl,
  rememberView,
  rememberControl,
  forceRelease,
  interrupt,
  forceForgetControl,
  snapshot,
  act,
  release,
  forgetControl,
] as const;

export const methods = [execution, transfer, cancelPreparation, ...userDesktopMethods] as const;
