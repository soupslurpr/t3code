import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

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
