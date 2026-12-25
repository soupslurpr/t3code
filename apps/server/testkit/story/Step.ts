import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import type * as Orchestrator from "../../src/orchestration-v2/Orchestrator.ts";
import type { FollowOutcome } from "../../src/persistence/ThreadFollows.ts";
import type { CallMatcher, CallOutcome, Calls } from "./Calls.ts";
import { summarize } from "./Match.ts";
import { type ProviderEventBuilder, ProviderEvents } from "./ProviderEvents.ts";
import type { StepFailed } from "./Report.ts";
import {
  type CallReply,
  type CallView,
  makeProviderOps,
  type ProviderOp,
  type ProviderOpName,
  type ProviderOps,
} from "./ProviderOps.ts";
import { type CommandBuilder, Thread } from "./ThreadCommands.ts";

export type RunStatusSpec = OrchestrationV2Run["status"] | `${OrchestrationV2Run["status"]}:held`;

export type RejectionTag = Orchestrator.OrchestratorV2Error["_tag"];

export type Step =
  | {
      readonly _tag: "When";
      readonly commands: ReadonlyArray<CommandBuilder>;
      readonly beforeEffects?: ProviderEventBuilder;
    }
  | { readonly _tag: "Rejected"; readonly errorTag: RejectionTag; readonly message?: RegExp }
  | { readonly _tag: "Call"; readonly op: ProviderOp; readonly args?: unknown }
  | {
      readonly _tag: "Answer";
      readonly op: ProviderOp;
      readonly summary: string;
      readonly answer: (calls: Calls) => Effect.Effect<void, StepFailed>;
    }
  | { readonly _tag: "Emit"; readonly event: ProviderEventBuilder }
  | {
      readonly _tag: "Projection";
      readonly threadId: ThreadId;
      readonly check: (projection: OrchestrationV2ThreadProjection) => void;
    }
  | {
      readonly _tag: "Shell";
      readonly threadId: ThreadId;
      readonly check: (shell: OrchestrationV2ThreadShell, index: ShellIndexView | null) => void;
    }
  | {
      readonly _tag: "Events";
      readonly threadId: ThreadId;
      readonly check: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => void;
    }
  | {
      readonly _tag: "Runs";
      readonly threadId: ThreadId;
      readonly expected: ReadonlyArray<RunStatusSpec>;
    }
  | { readonly _tag: "Absent"; readonly threadId: ThreadId }
  | {
      readonly _tag: "BrowserFocus";
      readonly threadId: ThreadId;
      readonly expected: boolean;
    }
  | { readonly _tag: "LoseMessage"; readonly threadId: ThreadId; readonly text: string }
  | { readonly _tag: "LoseReply"; readonly commandId: RegExp }
  | { readonly _tag: "ResumeQueuedRuns" }
  | { readonly _tag: "FailWrites"; readonly failing: boolean }
  | {
      readonly _tag: "Follow";
      readonly follower: ThreadId;
      readonly target: ThreadId;
      readonly expected: FollowOutcome;
    }
  | {
      readonly _tag: "Unfollow";
      readonly follower: ThreadId;
      readonly target?: ThreadId;
    }
  | {
      readonly _tag: "Following";
      readonly follower: ThreadId;
      readonly expected: ReadonlyArray<ThreadId>;
    }
  | { readonly _tag: "DeliverFollowNotices"; readonly meanwhile?: Step }
  | { readonly _tag: "ForceStop"; readonly threadId: ThreadId }
  | { readonly _tag: "Advance"; readonly by: Duration.Input }
  | {
      readonly _tag: "Reconcile";
      readonly trigger: "startup" | "shutdown";
      readonly abortInFlightCalls: boolean;
    };

/** Story steps may be grouped; the runner flattens groups so reports point at the inner step. */
export type Steps = Step | ReadonlyArray<Step>;

/** Operation tokens that match a call on any provider instance. */
export const anyProvider = makeProviderOps();

export const when = (...commands: readonly [CommandBuilder, ...Array<CommandBuilder>]): Step => ({
  _tag: "When",
  commands,
});

/** Emits `event` after `command` commits and before any effect it queued, such as a turn start, runs. */
export const whenBeforeEffects = (command: CommandBuilder, event: ProviderEventBuilder): Step => ({
  _tag: "When",
  commands: [command],
  beforeEffects: event,
});

/** Dispatch errors only differ by cause, so they need a message pattern. */
export function rejected(errorTag: "OrchestratorDispatchError", message: RegExp): Step;
export function rejected(
  errorTag: Exclude<RejectionTag, "OrchestratorDispatchError">,
  message?: RegExp,
): Step;
export function rejected(errorTag: RejectionTag, message?: RegExp): Step {
  return { _tag: "Rejected", errorTag, ...(message === undefined ? {} : { message }) };
}

/** Checks that an unchecked pending call matches; only checked calls can be answered. */
export const call = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  args?: CallMatcher<Name>,
): Step => ({ _tag: "Call", op, ...(args === undefined ? {} : { args }) });

/** Names one call of `op`, for answering concurrent calls out of order. */
export const tag = <Name extends ProviderOpName>(
  name: string,
  op: ProviderOp<Name>,
): ProviderOp<Name> => ({ ...op, tag: name });

const answer = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  summary: string,
  outcome: CallOutcome<Name>,
): Step => ({ _tag: "Answer", op, summary, answer: (calls) => calls.answer(op, outcome) });

export const succeed = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  reply?: CallReply<Name>,
): Step => answer(op, reply === undefined ? "ok" : summarize(reply), () => Exit.succeed(reply));

export const fail = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  error:
    | ProviderAdapter.ProviderAdapterError
    | ((call: CallView<Name>) => ProviderAdapter.ProviderAdapterError),
): Step =>
  answer(op, "fail", (view) => Exit.fail(typeof error === "function" ? error(view) : error));

export const emit = (event: ProviderEventBuilder): Step => ({ _tag: "Emit", event });

export const projection = (
  threadId: ThreadId,
  check: (projection: OrchestrationV2ThreadProjection) => void,
): Step => ({ _tag: "Projection", threadId, check });

/** What the active shell index says about a thread, or null when the index omits it. */
export type ShellIndexView = { readonly mayBeLive: boolean };

/** The thread's shell row as thread lists read it from storage, with its active index entry. */
export const shell = (
  threadId: ThreadId,
  check: (shell: OrchestrationV2ThreadShell, index: ShellIndexView | null) => void,
): Step => ({ _tag: "Shell", threadId, check });

export const events = (
  threadId: ThreadId,
  check: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => void,
): Step => ({ _tag: "Events", threadId, check });

export const runs = (threadId: ThreadId, expected: ReadonlyArray<RunStatusSpec>): Step => ({
  _tag: "Runs",
  threadId,
  expected,
});

export const absent = (threadId: ThreadId): Step => ({ _tag: "Absent", threadId });

export const browserFocus = (threadId: ThreadId, expected: boolean): Step => ({
  _tag: "BrowserFocus",
  threadId,
  expected,
});

/** Deletes the stored message with this text, as a damaged database would, and keeps its run. */
export const loseMessage = (threadId: ThreadId, text: string): Step => ({
  _tag: "LoseMessage",
  threadId,
  text,
});

/** The next matching command commits, then fails its caller as a lost database reply would. */
export const loseReply = (commandId: RegExp): Step => ({ _tag: "LoseReply", commandId });

export const resumeQueuedRuns = (): Step => ({ _tag: "ResumeQueuedRuns" });

/** While `failing`, every event write fails with SQLITE_FULL. */
export const failWrites = (failing: boolean): Step => ({ _tag: "FailWrites", failing });

/** The user force-stops the thread to free its memory. */
export const forceStop = (threadId: ThreadId): Step => ({ _tag: "ForceStop", threadId });

/** `follower`'s agent calls follow_thread on `target`. */
export const follow = (
  follower: ThreadId,
  target: ThreadId,
  expected: FollowOutcome = "following",
): Step => ({ _tag: "Follow", follower, target, expected });

/** Without `target`, unfollows every thread. */
export const unfollow = (follower: ThreadId, target?: ThreadId): Step => ({
  _tag: "Unfollow",
  follower,
  ...(target === undefined ? {} : { target }),
});

export const following = (follower: ThreadId, expected: ReadonlyArray<ThreadId>): Step => ({
  _tag: "Following",
  follower,
  expected,
});

/**
 * One pass of the follow worker, which stories run by hand instead of on its scheduler.
 * `meanwhile` happens after it chose the first notice to send, before it sends that one.
 */
export const deliverFollowNotices = (meanwhile?: Step): Step => ({
  _tag: "DeliverFollowNotices",
  ...(meanwhile === undefined ? {} : { meanwhile }),
});

export const advance = (by: Duration.Input): Step => ({ _tag: "Advance", by });

/** `abortInFlightCalls` models a process death: in-flight provider calls never return. */
export const reconcile = (
  trigger: "startup" | "shutdown" = "startup",
  options: { readonly abortInFlightCalls?: boolean } = {},
): Step => ({
  _tag: "Reconcile",
  trigger,
  abortInFlightCalls: options.abortInFlightCalls === true,
});

/** The provider receives a turn on `threadId`, accepts it, and reports it running. */
export const turnStarts = (
  threadId: ThreadId,
  text?: string | RegExp,
  options: { readonly provider?: ProviderOps; readonly model?: string } = {},
): ReadonlyArray<Step> => {
  const { startTurn } = options.provider ?? anyProvider;
  return [
    call(startTurn, {
      threadId,
      ...(text === undefined ? {} : { text }),
      ...(options.model === undefined ? {} : { model: options.model }),
    }),
    succeed(startTurn),
    emit(ProviderEvents.turnRunning(threadId)),
  ];
};

/** The provider receives an interrupt for `threadId`'s turn, accepts it, and confirms it. */
export const turnInterrupts = (
  threadId: ThreadId,
  options: { readonly provider?: ProviderOps } = {},
): ReadonlyArray<Step> => {
  const { interruptTurn } = options.provider ?? anyProvider;
  return [
    call(interruptTurn, { threadId }),
    succeed(interruptTurn),
    emit(ProviderEvents.turnInterrupted(threadId)),
  ];
};

/** Creates `threadId` and leaves its first turn running. */
export const runningTurn = (threadId: ThreadId, prompt: string): ReadonlyArray<Step> => [
  when(Thread.create(threadId)),
  when(Thread.send(threadId, prompt)),
  ...turnStarts(threadId, prompt),
];
