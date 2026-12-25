import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { makeMcpTestBaseLayer } from "../testkit/McpToolkitSupport.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
} from "../testkit/PullRequestFixtures.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ThreadSettlementService from "./orchestration-v2/ThreadSettlementService.ts";
import * as Scheduler from "./scheduling/Scheduler.ts";
import * as MonitorTestkit from "./threadMonitor/ThreadMonitor.testkit.ts";
import { ThreadMonitorService } from "./threadMonitor/ThreadMonitorService.ts";
import { isTrialSafeModeValue, TRIAL_SAFE_MODE_ENV } from "./trialSafeMode.ts";

it("parses T3CODE_TRIAL_SAFE_MODE values strictly", () => {
  assert.isFalse(isTrialSafeModeValue(undefined));
  assert.isFalse(isTrialSafeModeValue(""));
  assert.isFalse(isTrialSafeModeValue("0"));
  assert.isFalse(isTrialSafeModeValue("false"));
  assert.isTrue(isTrialSafeModeValue("1"));
  assert.isTrue(isTrialSafeModeValue("true"));
  assert.isTrue(isTrialSafeModeValue(" YES "));
});

it.effect(
  "suppresses scheduled tasks and usage-limit recovery ticks when T3CODE_TRIAL_SAFE_MODE=1",
  () =>
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const scheduledRuns = yield* Ref.make(0);
      const resumeRuns = yield* Ref.make(0);
      yield* scheduler.register(
        "scheduled-tasks",
        Ref.update(scheduledRuns, (n) => n + 1),
      );
      yield* scheduler.register(
        "usage-limit-recovery",
        Ref.update(resumeRuns, (n) => n + 1),
      );
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual(yield* Ref.get(scheduledRuns), 0);
      assert.strictEqual(yield* Ref.get(resumeRuns), 0);
    }).pipe(
      Effect.provide(Scheduler.layer),
      Effect.provideService(HostProcess.Environment, { [TRIAL_SAFE_MODE_ENV]: "1" }),
    ),
);

it.effect("suppresses due durable thread monitors when T3CODE_TRIAL_SAFE_MODE=1", () =>
  Effect.gen(function* () {
    yield* MonitorTestkit.seedThread();
    const monitors = yield* ThreadMonitorService;

    const created = yield* monitors.create({
      threadId: MonitorTestkit.threadId,
      monitor: {
        label: "Due timer must not fire in trial safe mode",
        schedule: { type: "after", durationMs: 5_000 },
      },
    });

    yield* monitors.start;
    yield* TestClock.adjust("5 minutes");

    const listed = yield* monitors.status({
      threadId: MonitorTestkit.threadId,
      query: { includeFinished: true },
    });
    const stored = listed.monitors.find((entry) => entry.id === created.id);
    assert.isDefined(stored);
    assert.strictEqual(stored!.status, "active");
    assert.isNull(stored!.triggeredAt);
    assert.isNull(stored!.deliveredAt);
  }).pipe(
    Effect.provide(MonitorTestkit.makeLayer({ activation: Effect.void })),
    Effect.provideService(HostProcess.Environment, { [TRIAL_SAFE_MODE_ENV]: "1" }),
  ),
);

it.effect("suppresses automatic thread settlement sweeps when T3CODE_TRIAL_SAFE_MODE=1", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
    const old = DateTime.subtract(now, { days: 10 });
    yield* TestClock.setTime(DateTime.toEpochMillis(now));
    const providerInstanceId = ProviderInstanceId.make("codex");
    const threadId = ThreadId.make("thread:trial-safe:old-unsettled");
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:trial-safe"),
      title: "Must not auto-settle in trial mode",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "test-model" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: old,
      updatedAt: old,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };

    const dependencies = Layer.mergeAll(
      PendingSettleScripts.layer,
      pullRequestServiceTestLayer(),
      gitManagerTestLayer(),
    ).pipe(
      Layer.provideMerge(
        makeMcpTestBaseLayer({
          settings: {
            sidebarAutoSettleAfterDays: 1,
            sidebarAutoSettleKeepPullRequests: false,
          },
        }),
      ),
    );

    const settledCommands = yield* Ref.make(0);
    yield* Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* store.apply({
        id: EventId.make(`event:${threadId}`),
        type: "thread.created",
        threadId,
        occurredAt: old,
        payload: thread,
      });
      const service = yield* ThreadSettlementService.make.pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, {
          ...orchestrator,
          dispatch: (command) =>
            command.type === "thread.auto-settle"
              ? Ref.update(settledCommands, (count) => count + 1).pipe(
                  Effect.andThen(orchestrator.dispatch(command)),
                )
              : orchestrator.dispatch(command),
        }),
      );
      yield* service.start();
      yield* TestClock.adjust("5 minutes");
      yield* service.drain;
    }).pipe(
      Effect.provide(dependencies),
      Effect.provideService(HostProcess.Environment, { [TRIAL_SAFE_MODE_ENV]: "1" }),
    );
    assert.strictEqual(yield* Ref.get(settledCommands), 0);
  }),
);
