import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { ServerSettings as Settings } from "@t3tools/contracts/settings";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2LimitRecovery,
} from "@t3tools/contracts/orchestrationV2";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import {
  automaticRecoveryCancelled,
  limitRecoveryCommand,
  limitRecoveryOrigin,
} from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  // Observe the actual off transition, even when the user turns the setting
  // back on before the scheduler's next tick. Revisit archived arms on startup.
  const changes = yield* settings.subscribeChanges;
  let enabled = true;
  let disableVersion = 0;
  let scannedVersion = 0;
  const pending = new Map<ThreadId, OrchestrationV2LimitRecovery>();
  const observe = (snapshot: Settings) => {
    if (ServerSettings.recoverySuspended(snapshot)) return;
    if (enabled && !snapshot.autoResumeLimitedThreads) disableVersion++;
    enabled = snapshot.autoResumeLimitedThreads;
  };
  // Writes stay in scheduled work, including at startup and in trial mode.
  yield* forkParked(
    Stream.runForEach(changes, (snapshot) => {
      observe(snapshot);
      return due.invalidate;
    }),
  );
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    observe(preferences);
    const version = disableVersion;
    // Snapshot once per opt-out. Retrying one failed cancellation must never
    // sweep up choices made after recovery was re-enabled.
    if (version !== scannedVersion) {
      const arms = yield* projections.getArmedLimitThreads();
      pending.clear();
      for (const { id, limitRecovery } of arms) {
        if (limitRecoveryOrigin(limitRecovery) === "automatic") pending.set(id, limitRecovery);
      }
      scannedVersion = version;
    }
    for (const [threadId, cancelPending] of pending) {
      yield* orchestrator.autoArmLimitRecovery({ threadId, cancelPending }).pipe(
        Effect.tap(() => Effect.sync(() => pending.delete(threadId))),
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.cancel-failed", { threadId, cause }),
        ),
      );
    }
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      // A preference or parent can change while the reset is still hours away.
      includePendingResumes: true,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    let acted = pending.size > 0;
    for (const thread of candidates) {
      const outstanding = pending.get(thread.id);
      if (
        outstanding &&
        (thread.latestRunId === outstanding.runId ||
          thread.refusedContinuationOfRunId === outstanding.runId) &&
        thread.limitRecovery?.runId === outstanding.runId &&
        thread.limitRecovery.resetAt === outstanding.resetAt &&
        limitRecoveryOrigin(thread.limitRecovery) === "automatic"
      )
        continue;
      // An unreadable file is not an opt-out. Leave automatic choices untouched
      // until a trusted snapshot arrives. Manual resumes still run at reset.
      if (
        ServerSettings.recoverySuspended(preferences) &&
        (!thread.limitRecovery?.autoResume ||
          limitRecoveryOrigin(thread.limitRecovery) !== "manual")
      )
        continue;
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.provideService(automaticRecoveryCancelled, () => version !== disableVersion),
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
