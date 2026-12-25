import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

type Recovery = NonNullable<ProjectionStore.ProjectionLimitRecoveryCandidate["limitRecovery"]>;

// Older rows only tagged worker-created requests. Preserve an untagged user's choice.
export function limitRecoveryOrigin(recovery: Recovery) {
  return recovery.origin ?? (recovery.requestId?.startsWith("limit-arm:") ? "automatic" : "manual");
}

export function automaticLimitRecoveryAllowed(
  thread: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "usageLimitAutoResume" | "parentInactive"
  >,
  enabled: boolean,
) {
  return enabled && thread.usageLimitAutoResume !== "never" && thread.parentInactive !== true;
}

export function armedLimitRecovery(
  candidate: ProjectionStore.ProjectionLimitRecoveryCandidate | undefined,
  enabled: boolean,
) {
  const recovery = candidate?.limitRecovery;
  return (
    candidate !== undefined &&
    recovery?.autoResume === true &&
    recovery.runId === candidate.latestRunId &&
    recovery.resetAt === candidate.usageLimitResetAt &&
    (limitRecoveryOrigin(recovery) === "manual" ||
      automaticLimitRecoveryAllowed(candidate, enabled))
  );
}

// A resume selected by a sweep can wait on the parent or thread lock while
// the user switches recovery off and back on. Check that sweep again under lock.
export const automaticRecoveryCancelled = Context.Reference<() => boolean>(
  "orchestration-v2/automaticRecoveryCancelled",
  { defaultValue: () => () => false },
);

// Only the worker can mark an update as automatic. RPC metadata updates never carry this key.
export const automaticLimitArm = Symbol("automaticLimitArm");

export function updatedLimitRecovery(
  current: Recovery | null | undefined,
  command: Extract<OrchestrationV2Command, { type: "thread.metadata.update" }> & {
    readonly [automaticLimitArm]?: true;
  },
) {
  const update = command.limitRecovery;
  if (update === null) return null;
  let recovery = current;
  if (update !== undefined) {
    const previous =
      current?.runId === update.runId && current.resetAt === update.resetAt ? current : null;
    const origin = command[automaticLimitArm] ? "automatic" : "manual";
    recovery = {
      ...update,
      autoResume: update.autoResume ?? previous?.autoResume ?? false,
      snooze: update.snooze ?? previous?.snooze ?? false,
      requestId: command.commandId,
      origin: update.autoResume === undefined && previous ? limitRecoveryOrigin(previous) : origin,
    };
  }
  if (
    command.usageLimitAutoResume === "never" &&
    recovery?.autoResume &&
    limitRecoveryOrigin(recovery) === "automatic"
  ) {
    return { ...recovery, autoResume: false };
  }
  return recovery;
}

// Binds a cancellation to the observed request. A later manual choice, retry
// or different failure cannot be cancelled by a stale settings notification.
export const cancelAutomaticRecovery = (threadId: ThreadId, recovery: Recovery) =>
  ({
    type: "thread.metadata.update",
    commandId: CommandId.make(
      `limit-disarm:${threadId}:${recovery.runId}:${Date.parse(recovery.resetAt)}:${recovery.requestId ?? "legacy"}`,
    ),
    threadId,
    [automaticLimitArm]: true,
    limitRecovery: { runId: recovery.runId, resetAt: recovery.resetAt, autoResume: false },
  }) as const;

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <=
      DateTime.toEpochMillis(
        thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
      )
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  const automatic = automaticLimitRecoveryAllowed(thread, autoResume);
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    // A provider refusal continues the same request. Cancelling its predecessor
    // covers the backoff too, even if recovery is enabled again in the meantime.
    if (recovery && recovery.runId === thread.refusedContinuationOfRunId && !recovery.autoResume)
      return null;
    // Only a manual choice survives a policy change during the provider's refusal backoff.
    const retry =
      recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId;
    const resumes = automatic || (retry && limitRecoveryOrigin(recovery) === "manual");
    const snoozes = snooze && resetMs > nowMs && !thread.parentInactive;
    if (!resumes && !snoozes && !retry) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: resumes,
        snooze: snoozes,
      },
    };
  }
  if (!recovery.autoResume) return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  if (!automatic && limitRecoveryOrigin(recovery) === "automatic") {
    // Keep the cancellation for this run so restoring a default cannot re-arm it.
    return cancelAutomaticRecovery(thread.id, recovery);
  }
  if (
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
