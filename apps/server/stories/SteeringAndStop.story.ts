import { assert, describe, it } from "@effect/vitest";
import {
  type CommandId,
  EnvironmentId,
  RuntimeRequestId,
  ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { latestUnheldRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";

describe("Spec: Steering & Completion Races", () => {
  const story = Story.make({ name: "steering-completion" });

  const caller = Thread.ref("launcher");
  const launchNotice = (outcome: "completed" | "failed" | "cancelled") =>
    Thread.queue(caller, `launch ${outcome}`, {
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "system", launchedThreadId: Thread.ref("launched") },
        outcome,
        summary: `Launched thread ${outcome}`,
      },
    });

  // Launch notices are steered only into sessions whose steer receipts prove the model read them.
  const receipts = Story.make({
    name: "launch-receipts",
    providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
  });

  it.effect("[#59277] steers launch completions while other system notices stay queued", () =>
    receipts(
      Story.runningTurn(caller, "coordinate"),
      Story.when(
        Thread.queue(caller, "other notice", {
          createdBy: "agent",
          creationSource: "server",
          notification: { source: { kind: "system" }, outcome: "completed", summary: "Done" },
        }),
        launchNotice("completed"),
      ),
      // The adapter learns the notice is requeued if unread from the steer, not its origin.
      Story.call(Provider.steerTurn, {
        threadId: caller,
        text: "launch completed",
        requeuedIfUnread: true,
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(caller, { status: "completed" })),
      Story.emit(Provider.turnCompleted(caller)),
      Story.turnStarts(caller, "other notice"),
      Story.emit(Provider.turnCompleted(caller)),
      Story.runs(caller, ["completed", "completed"]),
    ),
  );

  it.effect("queues a launch notice for a provider without steer receipts", () =>
    story(
      Story.runningTurn(caller, "coordinate"),
      Story.when(launchNotice("completed")),
      Story.runs(caller, ["running", "queued"]),
    ),
  );

  it.effect("a launch notice waits behind a message queued for too long", () =>
    receipts(
      Story.runningTurn(caller, "coordinate"),
      Story.when(Thread.queue(caller, "next task")),
      Story.advance("5 minutes"),
      Story.when(launchNotice("completed")),
      Story.runs(caller, ["running", "queued", "queued"]),
      Story.emit(Provider.turnCompleted(caller)),
      Story.turnStarts(caller, "next task"),
      Story.emit(Provider.turnCompleted(caller)),
      Story.turnStarts(caller, "launch completed"),
    ),
  );

  it.effect("sends a launch notice the provider refused as the next turn, once", () =>
    receipts(
      Story.runningTurn(caller, "coordinate"),
      Story.when(launchNotice("failed")),
      Story.call(Provider.steerTurn, { threadId: caller, text: "launch failed" }),
      // The adapters report an automatic steer they could not submit as dropped unread.
      Story.emit(Provider.steerUpdated(caller, { status: "cancelled" })),
      Story.fail(Provider.steerTurn, Provider.steerError("delivery failed")),
      // Still unread, so a restart before the follow-up commits finds it.
      Story.projection(caller, (p) => {
        assert.equal(p.turnItems.find((item) => item.type === "notification")?.status, "pending");
      }),
      Story.emit(Provider.turnCompleted(caller)),
      Story.advance("1 second"),
      Story.turnStarts(caller, "launch failed"),
      Story.emit(Provider.turnCompleted(caller)),
      Story.runs(caller, ["completed", "completed"]),
      Story.projection(caller, (p) => {
        assert.lengthOf(
          p.messages.filter((message) => message.notification !== undefined),
          1,
        );
        assert.equal(p.turnItems.find((item) => item.type === "notification")?.outcome, "failed");
      }),
    ),
  );

  for (const receipt of ["pending", "cancelled"] as const) {
    it.effect(`holds a launch notice the provider reported ${receipt} across Stop`, () =>
      receipts(
        Story.runningTurn(caller, "coordinate"),
        Story.when(launchNotice("completed")),
        Story.call(Provider.steerTurn, { threadId: caller }),
        Story.emit(Provider.steerUpdated(caller, { status: "pending" })),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(caller, { status: receipt })),
        Story.projection(caller, (p) => {
          assert.equal(p.turnItems.find((item) => item.type === "notification")?.status, "pending");
        }),
        Story.when(Thread.stop(caller)),
        Story.turnInterrupts(caller),
        Story.runs(caller, ["interrupted", "queued:held"]),
        Story.when(Thread.resumeQueue(caller)),
        Story.turnStarts(caller, "launch completed"),
        Story.emit(Provider.turnCompleted(caller)),
        Story.runs(caller, ["interrupted", "completed"]),
      ),
    );
  }

  it.effect("never interrupts tools to report a launch completion", () => {
    const interrupting = Story.make({
      name: "interrupting-steer",
      providers: {
        codex: {
          driver: "codex",
          reportsSteerAcceptance: true,
          capabilities: { turns: { activeSteeringInterruptsTools: true } },
        },
      },
    });
    return interrupting(
      Story.runningTurn(caller, "coordinate"),
      Story.when(launchNotice("completed")),
      Story.runs(caller, ["running", "queued"]),
    );
  });

  it.effect(
    "promotes a steering message to the next run when completion wins during delivery",
    () => {
      const t1 = Thread.ref("steer-race-delivery");
      return story(
        Story.runningTurn(t1, "first"),

        // User steers while turn 1 is running; steerTurn suspends at the provider boundary.
        Story.when(Thread.steer(t1, "follow-up")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "follow-up" }),

        // Before steerTurn responds, turn 1 finishes and the provider rejects the late steer.
        Story.emit(Provider.turnCompleted(t1)),
        Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),

        // Server automatically starts a fresh run for the steering message.
        Story.turnStarts(t1, "follow-up"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect("a failed run's unanswered steer does not block the next send", () => {
    const t1 = Thread.ref("failed-with-unanswered-steer");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "follow-up")),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
      Story.emit(Provider.turnFailed(t1, { message: "provider disconnected" })),
      Story.runs(t1, ["failed", "queued:held"]),

      Story.when(Thread.send(t1, "retry")),
      Story.turnStarts(t1, "retry"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "follow-up"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed", "completed"]),
    );
  });

  it.effect("keeps the queue held when a steer fails after Stop and provider completion", () => {
    const t1 = Thread.ref("stop-before-steer-failure");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "later")),
      Story.when(Thread.steer(t1, "redirect")),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnCompleted(t1)),
      Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
      Story.runs(t1, ["interrupted", "queued:held"]),
    );
  });

  it.effect(
    "queues a steering message until turn completion when the provider declines steering",
    () => {
      const t1 = Thread.ref("steer-declined");
      return story(
        Story.runningTurn(t1, "first"),

        Story.when(Thread.steer(t1, "second")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "second" }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),

        // Still on turn 1 while running, with the declined steer queued behind it.
        Story.runs(t1, ["running", "queued"]),

        // Once turn 1 finishes, the queued steer starts automatically.
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "second"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect(
    "queues a steering message when the provider supports neither native steering nor interrupt-restart",
    () => {
      const noSteerStory = Story.make({
        name: "no-native-steer",
        providers: {
          codex: {
            driver: "codex",
            capabilities: {
              turns: {
                supportsActiveSteering: false,
                supportsSteeringByInterruptRestart: false,
              },
            },
          },
        },
      });
      const t1 = Thread.ref("no-steer");
      return noSteerStory(
        Story.runningTurn(t1, "first"),

        // No steerTurn or interruptTurn call is made; the message queues directly behind the active turn.
        Story.when(Thread.steer(t1, "queued-instead")),
        Story.runs(t1, ["running", "queued"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "queued-instead"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect(
    "restarts the active turn when native steering is unsupported but interrupt-restart is",
    () => {
      const restartStory = Story.make({
        name: "steer-interrupt-restart",
        providers: {
          codex: {
            driver: "codex",
            capabilities: {
              turns: {
                supportsActiveSteering: false,
                supportsSteeringByInterruptRestart: true,
              },
            },
          },
        },
      });
      const t1 = Thread.ref("steer-restart");
      return restartStory(
        Story.runningTurn(t1, "first"),

        Story.when(Thread.steer(t1, "redirect")),
        Story.turnInterrupts(t1),
        Story.turnStarts(t1, "redirect"),
        Story.runs(t1, ["running"]),
      );
    },
  );

  it.effect("drains queued messages in FIFO order after each turn completes", () => {
    const t1 = Thread.ref("fifo-queue");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "second")),
      Story.when(Thread.queue(t1, "third")),
      Story.runs(t1, ["running", "queued", "queued"]),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "second"),
      Story.runs(t1, ["completed", "running", "queued"]),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "third"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.messages.filter((m) => m.role === "user").map((m) => m.text),
          ["first", "second", "third"],
        );
      }),
    );
  });

  it.effect("starts a selected held message once and preserves the remaining queue order", () => {
    const t1 = Thread.ref("start-selected-held");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "second")),
      Story.when(Thread.queue(t1, "third")),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
      Story.runs(t1, ["interrupted", "queued:held", "queued:held"]),

      // Explicitly start the second held message ("third"); starting it releases the hold so "second" runs next.
      Story.when(Thread.startQueued(t1, 1)),
      Story.turnStarts(t1, "third"),
      Story.emit(Provider.turnCompleted(t1)),

      Story.turnStarts(t1, "second"),
      Story.runs(t1, ["interrupted", "completed", "running"]),
    );
  });

  it.effect("keeps a start_immediately send queued when it races an already-running turn", () => {
    const t1 = Thread.ref("send-races-running");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.send(t1, "raced-second")),
      Story.runs(t1, ["running", "queued"]),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "raced-second"),
      Story.runs(t1, ["completed", "running"]),
    );
  });

  it.effect(
    "moves a promoted message that needs its own turn to the front instead of steering",
    () => {
      const ownTurnStory = Story.make({
        name: "needs-own-turn",
        providers: {
          codex: {
            driver: "codex",
            needsOwnTurn: ({ text }) => Effect.succeed(text.startsWith("/review")),
          },
        },
      });
      const t1 = Thread.ref("promote-own-turn");
      return ownTurnStory(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "ordinary")),
        Story.when(Thread.queue(t1, "/review changes")),
        Story.runs(t1, ["running", "queued", "queued"]),

        // Promoting "/review changes" does NOT call steerTurn; it jumps ahead of "ordinary".
        Story.when(Thread.promoteQueued(t1, 1)),
        Story.runs(t1, ["running", "queued", "queued"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "/review changes"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.turnStarts(t1, "ordinary"),
        Story.runs(t1, ["completed", "completed", "running"]),
      );
    },
  );

  it.effect(
    "delivers approval decline with feedback to the provider and rejects responses to expired requests",
    () => {
      const t1 = Thread.ref("runtime-request-respond");
      return story(
        Story.runningTurn(t1, "run command"),
        Story.emit(Provider.approvalRequest(t1, { id: "req-decline", supportsFeedback: true })),
        Story.when(
          Thread.respond(t1, "req-decline", {
            decision: "decline",
            feedback: "Use an explicit path.",
          }),
        ),
        Story.call(Provider.respondToRuntimeRequest, {
          threadId: t1,
          requestId: RuntimeRequestId.make("req-decline"),
          decision: "decline",
          feedback: "Use an explicit path.",
        }),
        Story.succeed(Provider.respondToRuntimeRequest),

        // A pending live request expires when its session stream ends; responding afterwards is rejected.
        Story.emit(Provider.approvalRequest(t1, { id: "req-expired", supportsFeedback: true })),
        Story.emit(Provider.streamEnded(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.when(
          Thread.respond(t1, "req-expired", {
            decision: "decline",
            feedback: "Too late.",
          }),
        ),
        Story.rejected("OrchestratorDispatchError", /is expired/),
      );
    },
  );
});

describe("Spec: Thread Stop & Held Queues", () => {
  const story = Story.make({ name: "thread-stop" });

  it.effect("interrupts the active turn, holds queued runs, and clears watched PRs", () => {
    const t1 = Thread.ref("stop-holds-queue");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.watchPr(t1, 42)),
      Story.when(Thread.send(t1, "first")),
      Story.turnStarts(t1, "first"),
      Story.when(Thread.queue(t1, "second")),

      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),

      Story.runs(t1, ["interrupted", "queued:held"]),
      Story.projection(t1, (p) => {
        const watched = (p.thread.pullRequests ?? []).filter((link) => link.watch !== undefined);
        assert.deepEqual(watched, []);
      }),
    );
  });

  it.effect(
    "settles an unconfirmed stop after the 2s bound and holds a provider wake that raced it",
    () => {
      const t1 = Thread.ref("unconfirmed-stop-wake");
      return story(
        Story.runningTurn(t1, "start dev server"),
        Story.when(Thread.steer(t1, "progress?")),
        Story.call(Provider.steerTurn, { threadId: t1 }),
        Story.when(Thread.queue(t1, "follow-up")),

        // Stop commits and reaches the provider, but has not settled yet.
        Story.when(Thread.stop(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),

        // A provider wake queues while Stop is still in flight; both queued runs stay held.
        Story.when(
          Thread.queue(t1, "Background task completed.", {
            createdBy: "agent",
            creationSource: "provider",
          }),
        ),
        Story.runs(t1, ["running", "queued:held", "queued:held"]),

        // Provider accepts interruptTurn but never sends turn.terminal; 2s timeout settles it.
        Story.succeed(Provider.interruptTurn),
        Story.advance("1999 millis"),
        Story.runs(t1, ["running", "queued:held", "queued:held"]),
        Story.advance("1 millis"),
        Story.resumeQueuedRuns(),
        Story.runs(t1, ["interrupted", "queued:held", "queued:held"]),

        // The provider never acknowledges the steer. A new send must still reach it.
        Story.when(Thread.send(t1, "resume")),
        Story.turnStarts(t1, "resume"),
      );
    },
  );

  it.effect(
    "a user message releases a held queue after Stop, while an agent message keeps it held",
    () => {
      const t1 = Thread.ref("stop-release-hold");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "held-item")),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),
        Story.runs(t1, ["interrupted", "queued:held"]),

        // An agent message runs on the idle thread without releasing the user's held queue.
        Story.when(
          Thread.queue(t1, "agent-followup", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.turnStarts(t1, /agent-followup/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["interrupted", "queued:held", "completed"]),

        // A user message runs immediately, releases the hold, and the held run follows it once done.
        Story.when(Thread.send(t1, "user-resume")),
        Story.turnStarts(t1, "user-resume"),
        Story.runs(t1, ["interrupted", "queued", "completed", "running"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "held-item"),
        Story.runs(t1, ["interrupted", "completed", "completed", "running"]),
      );
    },
  );

  it.effect(
    "reaches the provider with Stop even while a steer on the same turn is still in flight",
    () => {
      const t1 = Thread.ref("stop-overtakes-steer");
      return story(
        Story.runningTurn(t1, "first"),

        // A slow steer is suspended at the provider boundary.
        Story.when(Thread.steer(t1, "slow steer")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "slow steer" }),

        // Stop must NOT wait for steerTurn to return; interruptTurn reaches the provider immediately.
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),

        // Once the slow steer RPC eventually returns, the thread stays cleanly interrupted.
        Story.succeed(Provider.steerTurn),
        Story.runs(t1, ["interrupted"]),
      );
    },
  );

  it.effect("interrupts active background work items and holds queued follow-ups on Stop", () => {
    const t1 = Thread.ref("stop-background-work");
    return story(
      Story.runningTurn(t1, "start server"),
      Story.emit(Provider.commandItem(t1, { id: "cmd:dev-server", command: "vp dev" })),
      Story.when(Thread.queue(t1, "next task")),

      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.advance("2 seconds"),

      Story.runs(t1, ["interrupted", "queued:held"]),
      Story.projection(t1, (p) => {
        const cmd = p.turnItems.find((item) => item.id === "cmd:dev-server");
        assert.equal(cmd?.status, "interrupted");
      }),
    );
  });

  it.effect("prevents a stopped run from delegating new tasks even after it ends", () => {
    const t1 = Thread.ref("stopped-cannot-delegate");
    return story(
      Story.runningTurn(t1, "parent work"),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),

      // A late delegated task request from the stopped run is rejected.
      Story.when(Thread.delegate(t1, "sneaky late task")),
      Story.rejected("OrchestratorDispatchError", /Parent run .* is not active/),
      Story.projection(t1, (p) => {
        assert.equal(p.subagents.length, 0);
      }),
    );
  });

  it.effect("settles a stopped run when the adapter has already lost the native turn", () => {
    const t1 = Thread.ref("stop-lost-native-turn");
    return story(
      Story.runningTurn(t1, "work"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.fail(
        Provider.interruptTurn,
        (call) =>
          new ProviderAdapter.ProviderAdapterInterruptError({
            driver: call.driver,
            providerThreadId: call.providerThreadId,
            providerTurnId: call.providerTurnId,
            cause: "Provider turn is not active.",
          }),
      ),

      Story.runs(t1, ["interrupted"]),
    );
  });

  it.effect(
    "leaves the run running and flags Stop when the provider times out on interrupt",
    () => {
      const t1 = Thread.ref("stop-unresponsive-timeout");
      return story(
        Story.runningTurn(t1, "stuck work"),
        Story.when(Thread.stop(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.fail(
          Provider.interruptTurn,
          (call) =>
            new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
              driver: call.driver,
              providerThreadId: call.providerThreadId,
              providerTurnId: call.providerTurnId,
              timeoutMs: 10_000,
            }),
        ),

        Story.runs(t1, ["running"]),
        Story.projection(t1, (p) => {
          assert.isTrue(
            p.turnItems.some(
              (item) => item.type === "run_interrupt_request" && item.unresponsiveAt !== undefined,
            ),
          );
        }),
      );
    },
  );

  const claudeStory = Story.make({
    name: "thread-stop-claude",
    providers: { claudeAgent: { driver: "claudeAgent" } },
  });

  it.effect("settles a stopped native subagent only when the provider confirms its outcome", () => {
    const confirmedParent = Thread.ref("stop-native-confirmed-parent");
    const confirmedChild = Thread.ref("stop-native-confirmed-child");
    const unconfirmedParent = Thread.ref("stop-native-unconfirmed-parent");
    const unconfirmedChild = Thread.ref("stop-native-unconfirmed-child");
    const confirmedAt = DateTime.makeUnsafe("2026-10-19T12:00:00.000Z");

    return claudeStory(
      Story.runningTurn(confirmedParent, "spawn confirmed child"),
      Story.emit(
        Provider.nativeChild(confirmedParent, {
          child: confirmedChild,
          status: "running",
          nativeTaskId: "native-task-confirmed",
        }),
      ),
      Story.when(Thread.stopSubagent(confirmedParent, confirmedChild)),
      Story.call(Provider.stopSubagent, {
        threadId: confirmedParent,
        nativeTaskId: "native-task-confirmed",
      }),
      Story.succeed(Provider.stopSubagent, {
        status: "cancelled",
        completedAt: confirmedAt,
        result: "Stopped by Claude",
      }),
      Story.projection(confirmedParent, (p) => {
        const subagent = p.subagents[0];
        assert.equal(subagent?.status, "cancelled");
        assert.equal(subagent?.result, "Stopped by Claude");
      }),

      Story.runningTurn(unconfirmedParent, "spawn unconfirmed child"),
      Story.emit(
        Provider.nativeChild(unconfirmedParent, {
          child: unconfirmedChild,
          status: "running",
          nativeTaskId: "native-task-unconfirmed",
        }),
      ),
      Story.when(Thread.stopSubagent(unconfirmedParent, unconfirmedChild)),
      Story.call(Provider.stopSubagent, {
        threadId: unconfirmedParent,
        nativeTaskId: "native-task-unconfirmed",
      }),
      Story.succeed(Provider.stopSubagent, undefined),
      Story.projection(unconfirmedParent, (p) => {
        assert.equal(p.subagents[0]?.status, "running");
      }),
    );
  });
});

/**
 * High-consequence regression guards migrated from legacy SteeringCompletion / ThreadStop suites.
 * Each test names the exact user-visible symptom it guards against.
 */
describe("Regressions: Steering & Stop Safety", () => {
  const story = Story.make({
    name: "steering-stop-regressions",
    providers: { codex: { prefersMessageReferences: true } },
  });

  it.effect(
    "a restart delivers pending agent steers once and leaves the sender free to continue",
    () => {
      const t = Thread.ref("restart-steers");
      const sender = {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: Thread.ref("worker"),
        deliveryIntent: "auto",
      } as const;
      const steer = (text: string, expected: RegExp) => [
        Story.when(Thread.send(t, text, sender)),
        Story.call(Provider.steerTurn, { threadId: t, text: expected }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t, { status: "pending" })),
      ];
      return story(
        Story.runningTurn(t, "first"),
        ...steer("update one", /update one$/),
        ...steer("long update ".repeat(200), /t3_thread_read .*"itemId":"turn-item:message:/),
        Story.when(Thread.restart(t, "replacement")),
        Story.turnInterrupts(t),
        Story.turnStarts(
          t,
          /worker[^\n]*\n\nupdate one\n\n[^\n]*worker[^\n]*\n\n[^\n]*t3_thread_read [^\n]*\n\nUser message:\nreplacement$/,
        ),
        Story.emit(Provider.restartPromptRecorded(t)),
        Story.emit(Provider.turnCompleted(t)),
        Story.runs(t, ["completed"]),
        Story.when(Thread.send(t, "next", sender)),
        Story.turnStarts(t, /next$/),
        Story.runs(t, ["completed", "running"]),
      );
    },
  );

  it.effect("requeues an unread steer when the replacement drops its prompt", () => {
    const t = Thread.ref("dropped-restart");
    return story(
      Story.runningTurn(t, "first"),
      Story.when(Thread.steer(t, "update")),
      Story.call(Provider.steerTurn, { threadId: t }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(t, { status: "pending" })),
      Story.when(Thread.restart(t, "replacement")),
      Story.turnInterrupts(t),
      Story.turnStarts(t, "update\n\nreplacement"),
      Story.emit(Provider.turnInterrupted(t, { promptDropped: true })),
      Story.turnStarts(t, /update$/),
      Story.runs(t, ["interrupted", "running"]),
    );
  });

  const agent = { createdBy: "agent", creationSource: "mcp", deliveryIntent: "auto" } as const;
  const from = (sender: string) => ({ ...agent, senderThreadId: Thread.ref(sender) });

  it.effect("a linked agent's queued command only holds back its own auto sends", () => {
    const target = Thread.ref("target");
    const sender = {
      environmentId: EnvironmentId.make("one"),
      threadId: Thread.ref("sender"),
      title: "Sender",
    };
    const send = (text: string, linkedSender = sender) =>
      Story.when(Thread.send(target, text, { ...agent, linkedSender }));
    return story(
      Story.runningTurn(target, "first"),
      send("/context"),
      send("same sender", { ...sender, title: "Renamed" }),
      Story.runs(target, ["running", "queued", "queued"]),

      send("other thread", { ...sender, threadId: Thread.ref("other") }),
      Story.call(Provider.steerTurn, { threadId: target, text: /other thread$/ }),
      Story.succeed(Provider.steerTurn),
      send("other environment", { ...sender, environmentId: EnvironmentId.make("two") }),
      Story.call(Provider.steerTurn, { threadId: target, text: /other environment$/ }),
      Story.succeed(Provider.steerTurn),

      Story.when(Thread.send(target, "/help", agent)),
      Story.when(Thread.send(target, "unknown sender", agent)),
      Story.runs(target, ["running", "queued", "queued", "queued", "queued"]),
    );
  });

  it.effect("[#58176] agent auto sends stop overtaking a user turn queued for too long", () => {
    const target = Thread.ref("queued-turn-fairness");
    return story(
      Story.runningTurn(target, "first"),
      Story.when(Thread.queue(target, "next task")),
      Story.when(Thread.send(target, "worker ping", from("worker"))),
      Story.call(Provider.steerTurn, { threadId: target }),
      Story.succeed(Provider.steerTurn),
      Story.runs(target, ["running", "queued"]),

      Story.advance("5 minutes"),
      Story.when(Thread.send(target, "late ping one", from("worker"))),
      Story.when(Thread.send(target, "late ping two", from("worker"))),
      Story.when(
        Thread.steer(target, "explicit steer", { ...from("worker"), deliveryIntent: "steer" }),
      ),
      Story.call(Provider.steerTurn, { threadId: target, text: /explicit steer$/ }),
      Story.succeed(Provider.steerTurn),
      Story.runs(target, ["running", "queued", "queued", "queued"]),

      Story.emit(Provider.turnCompleted(target)),
      Story.turnStarts(target, /next task/),
      // Once the user's queued turn starts, deflected auto sends drain into it in order.
      Story.call(Provider.steerTurn, { threadId: target, text: /late ping one$/ }),
      Story.succeed(Provider.steerTurn),
      Story.call(Provider.steerTurn, { threadId: target, text: /late ping two$/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(target)),
      Story.runs(target, ["completed", "completed", "cancelled", "cancelled"]),
    );
  });

  it.effect(
    "an agent's explicit queue does not block peer auto sends or delegated results, while repeating tasks still yield",
    () => {
      const inlineResults = Story.make({ name: "agent-explicit-queue-no-wedge" });
      const target = Thread.ref("agent-explicit-queue-no-wedge");
      const child = Thread.ref("agent-explicit-queue-child");
      const task = {
        createdBy: "agent",
        creationSource: "mcp",
        scheduledTaskId: ScheduledTaskId.make("task:agent-queue-check"),
        deliveryIntent: "auto",
      } as const;
      return inlineResults(
        Story.runningTurn(target, "coordinate"),
        Story.when(Thread.delegate(target, "build feature", { as: child })),
        ...Story.turnStarts(child),
        Story.when(
          Thread.queue(target, "non-urgent next turn", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: Thread.ref("peer"),
            explicitQueue: true,
          }),
        ),
        Story.advance("10 minutes"),
        // Peer interactive auto sends and delegated completions still steer into the active turn.
        Story.when(Thread.send(target, "urgent blocker", from("reviewer"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /urgent blocker$/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.assistantMessage(child, "BUILD_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: target, text: /BUILD_DONE/ }),
        Story.succeed(Provider.steerTurn),
        // Repeating scheduled tasks still yield behind any overdue queued turn.
        Story.when(Thread.steer(target, "cron check", task)),
        Story.runs(target, ["running", "queued", "queued"]),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /non-urgent next turn$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /cron check$/),
      );
    },
  );

  it.effect(
    "cancelling an overdue user turn immediately steers deflected auto sends into the running turn in order",
    () => {
      const target = Thread.ref("overdue-cancel-unblocks-auto");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "next task")),
        Story.advance("5 minutes"),
        Story.when(Thread.send(target, "worker one", from("worker"))),
        Story.when(Thread.send(target, "lead one", from("lead"))),
        Story.when(Thread.send(target, "worker two", from("worker"))),
        Story.runs(target, ["running", "queued", "queued", "queued", "queued"]),

        Story.when(Thread.cancelQueued(target, 0)),
        Story.call(Provider.steerTurn, { threadId: target, text: /worker one$/ }),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead one$/ }),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: target, text: /worker two$/ }),
        Story.succeed(Provider.steerTurn),
        Story.runs(target, ["running", "cancelled", "cancelled", "cancelled", "cancelled"]),

        // Follow-up auto sends steer directly once the deflected queue has drained.
        Story.when(Thread.send(target, "worker three", from("worker"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /worker three$/ }),
        Story.succeed(Provider.steerTurn),
      );
    },
  );

  it.effect(
    "a newly dequeued turn gets its own steer window before older queued turns become overdue on it",
    () => {
      const target = Thread.ref("dequeued-turn-fresh-window");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "user one")),
        Story.when(Thread.queue(target, "user two")),
        Story.advance("6 minutes"),
        // On "first", "user one" is overdue so auto sends wait.
        Story.when(Thread.send(target, "during first", from("worker"))),
        Story.runs(target, ["running", "queued", "queued", "queued"]),

        // "first" finishes and "user one" starts; "user two" is old globally but has waited 0s on "user one".
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, "user one"),
        Story.call(Provider.steerTurn, { threadId: target, text: /during first$/ }),
        Story.succeed(Provider.steerTurn),
        Story.when(Thread.send(target, "early on user one", from("worker"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /early on user one$/ }),
        Story.succeed(Provider.steerTurn),

        // After 5 minutes on "user one", "user two" becomes overdue on "user one" too.
        Story.advance("5 minutes"),
        Story.when(Thread.send(target, "late on user one", from("worker"))),
        Story.runs(target, ["completed", "running", "queued", "cancelled", "queued"]),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, "user two"),
        Story.call(Provider.steerTurn, { threadId: target, text: /late on user one$/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(target)),
        Story.runs(target, ["completed", "completed", "completed", "cancelled", "cancelled"]),
      );
    },
  );

  it.effect(
    "reordering a deflected auto send ahead of an overdue user turn steers it immediately",
    () => {
      const target = Thread.ref("reorder-past-overdue");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "next task")),
        Story.advance("6 minutes"),
        Story.when(Thread.send(target, "alert", from("lead"))),
        Story.runs(target, ["running", "queued", "queued"]),
        Story.when(Thread.reorderQueued(target, 1, 0)),
        Story.call(Provider.steerTurn, { threadId: target, text: /alert$/ }),
        Story.succeed(Provider.steerTurn),
        Story.runs(target, ["running", "queued", "cancelled"]),
      );
    },
  );

  it.effect(
    "a sibling auto send joined during an in-flight steer survives a late ack into the next turn",
    () => {
      const target = Thread.ref("joined-sibling-late-ack");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "user one")),
        Story.when(Thread.queue(target, "user two")),
        Story.advance("6 minutes"),
        Story.when(Thread.send(target, "alert", from("lead"))),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, "user one"),
        Story.call(Provider.steerTurn, { threadId: target, text: /alert$/ }),
        Story.when(Thread.send(target, "urgent", from("peer"))),
        Story.emit(Provider.turnCompleted(target)),
        Story.succeed(Provider.steerTurn),
        Story.turnStarts(target, "user two"),
        Story.call(Provider.steerTurn, { threadId: target, text: /urgent$/ }),
        Story.succeed(Provider.steerTurn),
        Story.when(Thread.send(target, "urgent2", from("peer"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /urgent2$/ }),
        Story.succeed(Provider.steerTurn),
      );
    },
  );

  it.effect(
    "a deflected auto send on a delegated follow-up keeps its auto-steer intent when unblocked",
    () => {
      const parent = Thread.ref("delegated-followup-parent");
      const child = Thread.ref("delegated-followup-child");
      const inlineResults = Story.make({ name: "delegated-followup-overdue" });
      return inlineResults(
        Story.runningTurn(parent, "delegate a review"),
        Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
        ...Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "DIFF_REVIEWED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /DIFF_REVIEWED/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(child, "review the follow-up")),
        Story.turnStarts(child, "review the follow-up"),
        Story.when(Thread.queue(child, "next task")),
        Story.advance("6 minutes"),
        Story.when(Thread.send(child, "alert", { ...agent, senderThreadId: parent })),
        Story.when(Thread.cancelQueued(child, 0)),
        Story.call(Provider.steerTurn, { threadId: child, text: /alert$/ }),
        Story.succeed(Provider.steerTurn),
        // Cancelling the user's queued follow-up task also wakes the parent with its cancellation.
        Story.turnStarts(parent, /\[cancelled\]/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect.each(["stop", "provider_error", "usage_limit"] as const)(
    "a fresh immediate turn after %s gets its own steer window despite older queued turns",
    (kind) => {
      const target = Thread.ref(`fresh-turn-window-${kind}`);
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "next task")),
        Story.advance("6 minutes"),
        ...(kind === "stop"
          ? [Story.when(Thread.stop(target)), Story.turnInterrupts(target)]
          : kind === "provider_error"
            ? [
                Story.emit(
                  Provider.turnFailed(target, {
                    message: "Provider failed",
                    class: "provider_error",
                    code: "provider_error",
                  }),
                ),
              ]
            : [
                Story.emit(
                  Provider.turnFailed(target, {
                    message: "Provider failed",
                    class: "usage_limit",
                    code: "usage_limit",
                    resetInMs: 60 * 60_000,
                  }),
                ),
                Story.advance("61 minutes"),
              ]),
        Story.when(Thread.send(target, "continue")),
        Story.turnStarts(target, "continue"),
        Story.when(Thread.send(target, "urgent", from("peer"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /urgent$/ }),
        Story.succeed(Provider.steerTurn),
      );
    },
  );

  it.effect(
    "crossing the five-minute boundary during deferred promotion does not strand the receipt",
    () => {
      const target = Thread.ref("boundary-crossing-receipt");
      let arm = false;
      const crossing = Story.make({
        name: "boundary-crossing",
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: Effect.fn("test.records")(function* (tid, fields, filter) {
            if (
              arm &&
              filter?.recentCommandRuns?.keepRunIds?.length === 2 &&
              filter.recentCommandRuns.omitOlderCompletedRuns === "dispatch" &&
              (fields as ReadonlyArray<string>).includes("subagents")
            ) {
              arm = false;
              yield* TestClock.adjust("2 millis");
            }
            return yield* store.getThreadRecords(tid, fields, filter);
          }),
        }),
      });
      return crossing(
        ...startingTurn(target),
        Story.when(Thread.queue(target, "waiting user")),
        Story.when(Thread.send(target, "alert", from("lead"))),
        Story.advance("299999 millis"),
        Story.projection(target, () => {
          arm = true;
        }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(target)),
        Story.call(Provider.steerTurn, { threadId: target, text: /alert$/ }),
        Story.succeed(Provider.steerTurn),
      );
    },
  );

  it.effect(
    "a startup-pinned sibling auto send survives a late ack into the next turn without stranding",
    () => {
      const target = Thread.ref("startup-pinned-sibling-late-ack");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "user one")),
        Story.when(Thread.queue(target, "user two")),
        Story.advance("6 minutes"),
        Story.when(Thread.send(target, "alert", from("lead"))),
        Story.emit(Provider.turnCompleted(target)),
        Story.call(Provider.startTurn, { threadId: target, text: "user one" }),
        // Arrives while "user one" is still starting, so it is startup-pinned to "user one".
        Story.when(Thread.send(target, "urgent", from("peer"))),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(target)),
        Story.call(Provider.steerTurn, { threadId: target, text: /alert$/ }),
        Story.emit(Provider.turnCompleted(target)),
        Story.succeed(Provider.steerTurn),
        Story.turnStarts(target, "user two"),
        Story.call(Provider.steerTurn, { threadId: target, text: /urgent$/ }),
        Story.succeed(Provider.steerTurn),
        Story.when(Thread.send(target, "urgent2", from("peer"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /urgent2$/ }),
        Story.succeed(Provider.steerTurn),
      );
    },
  );

  it.effect(
    "an intervening turn while the queue is held after provider_error preserves deferred auto intent",
    () => {
      const target = Thread.ref("held-auto-survives-intervening-turn");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "next task")),
        Story.advance("6 minutes"),
        Story.when(Thread.send(target, "alert", from("lead"))),
        Story.emit(
          Provider.turnFailed(target, {
            message: "Provider failed",
            class: "provider_error",
            code: "provider_error",
          }),
        ),
        Story.runs(target, ["failed", "queued:held", "queued:held"]),
        // An agent message starts on the idle thread while the queue stays held; it must not
        // strip deferred auto intent from the held run.
        Story.when(
          Thread.queue(target, "intervening check", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.turnStarts(target, /intervening check/),
        Story.projection(target, (p) => {
          assert.isTrue(p.runs[2]?.queueHeld);
          assert.isTrue(p.runs[2]?.steerWhenReadyAuto);
        }),
        // Resuming the queue and cancelling the user barrier immediately steers "alert".
        Story.when(Thread.resumeQueue(target)),
        Story.when(Thread.cancelQueued(target, 0)),
        Story.call(Provider.steerTurn, { threadId: target, text: /alert$/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(target)),
        Story.runs(target, ["failed", "cancelled", "cancelled", "completed"]),
      );
    },
  );

  it.effect(
    "explicit Send now on a held queued message during startup still steers once the turn runs",
    () => {
      const target = Thread.ref("explicit-send-now-held-startup");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "held user task")),
        Story.when(Thread.stop(target)),
        Story.turnInterrupts(target),
        Story.runs(target, ["interrupted", "queued:held"]),
        Story.when(
          Thread.queue(target, "intervening check", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.call(Provider.startTurn, { threadId: target, text: /intervening check/ }),
        Story.when(Thread.promoteQueued(target, 0)),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(target)),
        Story.call(Provider.steerTurn, { threadId: target, text: "held user task" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(target)),
        Story.runs(target, ["interrupted", "cancelled", "completed"]),
      );
    },
  );

  it.effect(
    "Stop clears deferred auto intent even on runs already held from an earlier provider error",
    () => {
      const target = Thread.ref("stop-clears-already-held-auto");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "next task")),
        Story.advance("6 minutes"),
        Story.when(Thread.send(target, "alert", from("lead"))),
        Story.emit(
          Provider.turnFailed(target, {
            message: "Provider failed",
            class: "provider_error",
            code: "provider_error",
          }),
        ),
        Story.runs(target, ["failed", "queued:held", "queued:held"]),
        Story.when(
          Thread.queue(target, "intervening check", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.turnStarts(target, /intervening check/),
        Story.when(Thread.stop(target)),
        Story.turnInterrupts(target),
        Story.projection(target, (p) => {
          assert.isUndefined(p.runs[2]?.steerWhenReadyAuto);
        }),
        Story.when(Thread.resumeQueue(target)),
        Story.turnStarts(target, "next task"),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /alert$/),
      );
    },
  );

  it.effect(
    "preserves separate turn order when a same-sender sibling joins during an outlived steer RPC",
    () => {
      const target = Thread.ref("live-sibling-outlived-steer-failure");
      return story(
        ...firstDeferredSteer(target),
        Story.when(Thread.send(target, "lead two", from("lead"))),
        Story.emit(Provider.turnCompleted(target)),
        Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
        Story.turnStarts(target, /lead one$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead two$/),
      );
    },
  );

  it.effect.each(["declined", "accepted"] as const)(
    "waits for an unsettled direct steer from the same sender before promoting a deferred auto send (%s)",
    (outcome) => {
      const target = Thread.ref(`unsettled-direct-steer-${outcome}`);
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "waiting user")),
        Story.advance("4 minutes"),
        Story.advance("59 seconds"),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
        Story.advance("2 seconds"),
        Story.when(Thread.send(target, "lead B", from("lead"))),
        Story.when(Thread.cancelQueued(target, 0)),
        ...(outcome === "declined"
          ? [
              Story.fail(Provider.steerTurn, Provider.steerDeclined()),
              Story.emit(Provider.turnCompleted(target)),
              Story.turnStarts(target, /lead A$/),
              Story.emit(Provider.turnCompleted(target)),
              Story.turnStarts(target, /lead B$/),
            ]
          : [
              Story.succeed(Provider.steerTurn),
              Story.call(Provider.steerTurn, { threadId: target, text: /lead B$/ }),
              Story.succeed(Provider.steerTurn),
              Story.emit(Provider.turnCompleted(target)),
            ]),
      );
    },
  );

  it.effect(
    "deferred auto send keeps its delegated task instead of steering into a different follow-up",
    () => {
      const parent = Thread.ref("delegated-task-owner-parent");
      const child = Thread.ref("delegated-task-owner-child");
      const inlineResults = Story.make({ name: "delegated-task-owner" });
      return inlineResults(
        Story.runningTurn(parent, "delegate initial work"),
        Story.when(
          Thread.delegate(parent, "initial task", { as: child, completionWake: "always" }),
        ),
        ...Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "INITIAL_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /INITIAL_DONE/),
        Story.emit(Provider.turnCompleted(parent)),

        // Start follow-up task A and queue follow-up task B behind it.
        Story.when(Thread.send(child, "follow-up A")),
        Story.turnStarts(child, "follow-up A"),
        Story.when(Thread.queue(child, "follow-up B")),
        Story.advance("6 minutes"),
        // An auto send deflected behind overdue task B inherits task A.
        Story.when(Thread.send(child, "check tests", { ...agent, senderThreadId: parent })),

        // Finishing task A's first run must not settle task A yet or steer "check tests" into task B.
        Story.emit(Provider.assistantMessage(child, "A_PART_1")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(child, "follow-up B"),
        Story.projection(parent, (p) => {
          const taskA = p.subagents.find((s) => s.prompt === "follow-up A");
          assert.isDefined(taskA);
          assert.isNull(taskA.result, "task A must wait for its queued check-tests run");
        }),
        Story.projection(child, (p) => {
          const queued = p.runs.find(
            (run) =>
              run.status === "queued" &&
              p.messages.find((m) => m.id === run.userMessageId)?.text.endsWith("check tests"),
          );
          assert.isDefined(queued, "check tests must stay queued as its own turn");
          assert.isUndefined(queued.steerWhenReadyAuto);
        }),

        // Task B finishes on its own, then "check tests" runs and settles task A with its real answer.
        Story.emit(Provider.assistantMessage(child, "B_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(child, /check tests$/),
        Story.turnStarts(parent, /B_DONE/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "TESTS_OK")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /TESTS_OK/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, (p) => {
          const taskA = p.subagents.find((s) => s.prompt === "follow-up A");
          assert.include(taskA?.result ?? "", "TESTS_OK");
        }),
      );
    },
  );

  it.effect.each(["declined", "accepted"] as const)(
    "waits for an unsettled direct steer from the same sender before a second direct auto send (%s)",
    (outcome) => {
      const target = Thread.ref(`two-direct-auto-${outcome}`);
      const receipts = Story.make({
        name: `two-direct-auto-${outcome}`,
        providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
      });
      return receipts(
        Story.runningTurn(target, "first"),
        Story.when(
          Thread.queue(target, "peer follow-up", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: Thread.ref("peer"),
            explicitQueue: true,
          }),
        ),
        Story.advance("4 minutes"),
        Story.advance("59 seconds"),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A/ }),
        Story.advance("2 seconds"),
        Story.when(Thread.send(target, "lead B", from("lead"))),
        ...(outcome === "declined"
          ? [
              Story.fail(Provider.steerTurn, Provider.steerDeclined()),
              Story.emit(Provider.turnCompleted(target)),
              Story.turnStarts(target, /peer follow-up/),
              Story.emit(Provider.turnCompleted(target)),
              Story.turnStarts(target, /lead A/),
              Story.emit(Provider.turnCompleted(target)),
              Story.turnStarts(target, /lead B/),
            ]
          : [
              Story.succeed(Provider.steerTurn),
              Story.call(Provider.steerTurn, { threadId: target, text: /lead B/ }),
              Story.succeed(Provider.steerTurn),
              Story.emit(Provider.turnCompleted(target)),
              Story.turnStarts(target, /peer follow-up/),
            ]),
      );
    },
  );

  it.effect(
    "holds queue startup after unexpected provider interruption until an unsettled direct steer settles",
    () => {
      const target = Thread.ref("unsettled-direct-steer-interrupted");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "waiting user")),
        Story.advance("4 minutes"),
        Story.advance("59 seconds"),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
        Story.advance("2 seconds"),
        Story.when(Thread.send(target, "lead B", from("lead"))),
        Story.when(Thread.cancelQueued(target, 0)),
        Story.emit(Provider.turnInterrupted(target)),
        Story.projection(target, (p) => {
          const runB = p.runs.find((run) =>
            p.messages.find((m) => m.id === run.userMessageId)?.text.endsWith("lead B"),
          );
          assert.equal(runB?.status, "queued");
        }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.turnStarts(target, /lead A$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead B$/),
      );
    },
  );

  it.effect(
    "keeps a new send behind an interrupted queue waiting on an unsettled direct steer",
    () => {
      const target = Thread.ref("direct-steer-interrupted-new-send");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
        Story.when(Thread.send(target, "lead B", from("lead"))),
        Story.emit(Provider.turnInterrupted(target)),
        // Before A settles, a new send C from the same sender must stay behind B.
        Story.when(Thread.send(target, "lead C", from("lead"))),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.turnStarts(target, /lead A$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead B$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead C$/),
      );
    },
  );

  it.effect(
    "refuses to settle a thread while queue startup waits on an unsettled direct steer",
    () => {
      const target = Thread.ref("direct-steer-interrupted-settle");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
        Story.when(Thread.send(target, "lead B", from("lead"))),
        Story.emit(Provider.turnInterrupted(target)),
        Story.when(Thread.settle(target)),
        Story.rejected("OrchestratorDispatchError", /still delivering a queued message/),
        Story.projection(target, (p) => {
          const runB = p.runs.find((run) =>
            p.messages.find((m) => m.id === run.userMessageId)?.text.endsWith("lead B"),
          );
          assert.equal(runB?.status, "queued");
        }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.turnStarts(target, /lead A$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead B$/),
      );
    },
  );

  it.effect(
    "preserves the latest explicit Send now selection while waiting on an unsettled direct steer (after interruption)",
    () => {
      const target = Thread.ref("direct-steer-send-now-interrupted");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
        Story.when(Thread.send(target, "lead B", from("lead"))),
        Story.emit(Provider.turnInterrupted(target)),
        // Explicitly choose lead B before A's steer RPC declines.
        Story.when(Thread.startQueued(target, 0)),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.turnStarts(target, /lead B$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead A$/),
      );
    },
  );

  it.effect(
    "Send now after Stop starts at once, so a second one is refused while a direct steer is unsettled",
    () => {
      const target = Thread.ref("direct-steer-send-now-latest");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "user one")),
        Story.when(Thread.queue(target, "user two")),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
        Story.when(Thread.stop(target)),
        Story.call(Provider.interruptTurn, { threadId: target }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(target)),
        Story.when(Thread.startQueued(target, 0)),
        Story.when(Thread.startQueued(target, 0)),
        Story.rejected("OrchestratorDispatchError", /only be sent now while the thread is stopped/),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.turnStarts(target, "user one"),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, "user two"),
      );
    },
  );

  it.effect(
    "Send now during checkpoint capture keeps the message next, after an earlier steer that is declined",
    () => {
      const target = Thread.ref("direct-steer-send-now-checkpoint");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
        Story.when(Thread.send(target, "lead B", from("lead"))),
        // Completing the host leaves checkpoint capture queued behind A's steer RPC.
        Story.emit(Provider.turnCompleted(target)),
        Story.when(Thread.startQueued(target, 0)),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.turnStarts(target, /lead A$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead B$/),
      );
    },
  );
  it.effect(
    "cancelling a message chosen with Send now during checkpoint capture starts the next",
    () => {
      const target = Thread.ref("direct-steer-send-now-cancelled");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "user one")),
        Story.when(Thread.queue(target, "user two")),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
        Story.emit(Provider.turnCompleted(target)),
        Story.when(Thread.startQueued(target, 1)),
        Story.when(Thread.cancelQueued(target, 0)),
        Story.succeed(Provider.steerTurn),
        Story.turnStarts(target, "user one"),
      );
    },
  );

  it.effect("Send now while an earlier deferred steer settles keeps the message next", () => {
    const target = Thread.ref("direct-steer-send-now-deferred");
    return story(
      Story.runningTurn(target, "first"),
      Story.when(Thread.queue(target, "waiting user")),
      Story.advance("4 minutes"),
      Story.advance("59 seconds"),
      Story.when(Thread.send(target, "lead A", from("lead"))),
      Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
      Story.advance("2 seconds"),
      Story.when(Thread.send(target, "lead B", from("lead"))),
      Story.when(Thread.send(target, "peer C", from("peer"))),
      // Cancelling the overdue user turn attaches peer C's deferred steerEffectId behind A on the turns lane.
      Story.when(Thread.cancelQueued(target, 0)),
      Story.emit(Provider.turnInterrupted(target)),
      Story.when(Thread.startQueued(target, 0)),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      // Exhaust peer C's retry backoff on the already-interrupted turn.
      ...[100, 200, 400, 800].map((ms) => Story.advance(`${ms} millis`)),
      Story.turnStarts(target, /lead A$/),
      Story.emit(Provider.turnCompleted(target)),
      Story.turnStarts(target, /lead B$/),
    );
  });

  it.effect.each(["declined", "accepted"] as const)(
    "queues a same-sender auto send behind an interrupted unsettled direct steer on an empty queue (%s)",
    (outcome) => {
      const target = Thread.ref(`empty-queue-interrupted-direct-${outcome}`);
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
        Story.emit(Provider.turnInterrupted(target)),
        Story.when(Thread.send(target, "lead B", from("lead"))),
        ...(outcome === "declined"
          ? [
              Story.fail(Provider.steerTurn, Provider.steerDeclined()),
              Story.turnStarts(target, /lead A$/),
              Story.emit(Provider.turnCompleted(target)),
              Story.turnStarts(target, /lead B$/),
            ]
          : [Story.succeed(Provider.steerTurn), Story.turnStarts(target, /lead B$/)]),
      );
    },
  );

  it.effect(
    "queues a same-sender auto send behind an interrupted unsettled direct steer after cancelling the only queued message",
    () => {
      const target = Thread.ref("cancelled-queue-interrupted-direct");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "waiting user")),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
        Story.emit(Provider.turnInterrupted(target)),
        Story.when(Thread.cancelQueued(target, 0)),
        Story.when(Thread.send(target, "lead B", from("lead"))),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.turnStarts(target, /lead A$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead B$/),
      );
    },
  );

  it.effect(
    "resuming a held queue during an active turn does not bypass a subsequent provider error hold",
    () => {
      const target = Thread.ref("resume-during-active-failure-hold");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "queued user")),
        Story.when(Thread.stop(target)),
        Story.turnInterrupts(target),
        Story.runs(target, ["interrupted", "queued:held"]),
        // Start an intervening turn and call queue.resume while it is still starting/running.
        Story.when(
          Thread.queue(target, "intervening check", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.call(Provider.startTurn, { threadId: target, text: /intervening check/ }),
        Story.when(Thread.resumeQueue(target)),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(target)),
        Story.emit(
          Provider.turnFailed(target, {
            message: "Provider failed",
            class: "provider_error",
            code: "provider_error",
          }),
        ),
        Story.runs(target, ["interrupted", "queued:held", "failed"]),
      );
    },
  );

  it.effect(
    "replaying an old queue.resume receipt does not bypass an unsettled direct steer barrier",
    () => {
      const target = Thread.ref("stale-resume-replay-unsettled-steer");
      let resumeCommandId: CommandId | undefined;
      const resumeWithSavedId: ReturnType<typeof Thread.resumeQueue> = {
        _tag: "CommandBuilder",
        label: "queue.resume",
        threadId: target,
        build: (ctx, tid) =>
          Effect.succeed({
            type: "queue.resume",
            commandId: (resumeCommandId ??= ctx.nextCommandId("resume-queue")),
            threadId: tid,
          }),
      };
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "resumed turn")),
        Story.when(Thread.stop(target)),
        Story.turnInterrupts(target),
        Story.when(resumeWithSavedId),
        Story.turnStarts(target, "resumed turn"),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
        Story.when(Thread.send(target, "lead B", from("lead"))),
        Story.emit(Provider.turnInterrupted(target)),
        Story.when(resumeWithSavedId),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.turnStarts(target, /lead A$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead B$/),
      );
    },
  );

  it.effect(
    "an accepted direct steer does not let a newer same-sender auto send overtake a queued message",
    () => {
      const target = Thread.ref("accepted-steer-no-overtake-queued");
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
        Story.when(Thread.send(target, "lead B", from("lead"))),
        Story.emit(Provider.turnInterrupted(target)),
        Story.when(Thread.send(target, "lead C", from("lead"))),
        Story.succeed(Provider.steerTurn),
        Story.turnStarts(target, /lead B$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead C$/),
      );
    },
  );

  it.effect.each(["start-queued", "resume-queue"] as const)(
    "lost-reply retry of %s after unexpected interruption still starts the queued message ahead of a declined steer",
    (kind) => {
      const target = Thread.ref(`lost-reply-manual-start-${kind}`);
      let savedCommand:
        | Extract<
            Effect.Success<ReturnType<ReturnType<typeof Thread.startQueued>["build"]>>,
            { readonly type: "queued-run.start" }
          >
        | Extract<
            Effect.Success<ReturnType<ReturnType<typeof Thread.resumeQueue>["build"]>>,
            { readonly type: "queue.resume" }
          >
        | undefined;
      const baseBuilder =
        kind === "start-queued" ? Thread.startQueued(target, 0) : Thread.resumeQueue(target);
      const manualStart: ReturnType<typeof Thread.resumeQueue> = {
        _tag: "CommandBuilder",
        label: baseBuilder.label,
        threadId: target,
        build: (ctx, tid) => {
          if (savedCommand !== undefined) return Effect.succeed(savedCommand);
          return (
            baseBuilder.peerId === undefined
              ? baseBuilder.build(ctx, tid)
              : baseBuilder.build(ctx, tid, baseBuilder.peerId)
          ).pipe(
            Effect.tap((cmd) =>
              Effect.sync(() => {
                if (cmd.type === "queued-run.start" || cmd.type === "queue.resume") {
                  savedCommand = cmd;
                }
              }),
            ),
          );
        },
      };
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.send(target, "lead A", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead A$/ }),
        Story.when(Thread.send(target, "lead B", from("lead"))),
        Story.emit(Provider.turnInterrupted(target)),
        Story.loseReply(new RegExp(`:${kind}:`)),
        Story.when(manualStart),
        Story.rejected("OrchestratorDispatchError", /EventSinkWriteError/),
        Story.when(manualStart),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.turnStarts(target, /lead B$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead A$/),
      );
    },
  );

  // Providers without steer receipts, such as Antigravity, keep a launch notice queued.
  it.effect.each([
    { result: "launch notice", launchedThreadId: Thread.ref("launched") },
    { result: "background result", launchedThreadId: undefined },
  ])("a waiting $result never holds back agent auto sends", ({ result, launchedThreadId }) => {
    const target = Thread.ref(`queued-${result.replace(" ", "-")}`);
    return story(
      Story.runningTurn(target, "first"),
      Story.when(
        Thread.queue(target, result, {
          createdBy: "agent",
          creationSource: "server",
          notification: {
            source: {
              kind: "system",
              ...(launchedThreadId === undefined ? {} : { launchedThreadId }),
            },
            outcome: "completed",
            summary: "Done",
          },
        }),
      ),

      // The result names no sender either, so it must not pass for this agent's earlier message.
      Story.when(Thread.send(target, "unknown sender", agent)),
      Story.call(Provider.steerTurn, { threadId: target, text: /unknown sender$/ }),
      Story.succeed(Provider.steerTurn),

      Story.advance("1 hour"),
      Story.when(Thread.send(target, "worker ping", from("worker"))),
      Story.call(Provider.steerTurn, { threadId: target, text: /worker ping$/ }),
      Story.succeed(Provider.steerTurn),
      Story.runs(target, ["running", "queued"]),

      Story.emit(Provider.turnCompleted(target)),
      Story.turnStarts(target, result),
    );
  });

  it.effect("delegated results stop overtaking a message queued for too long", () => {
    const inlineResults = Story.make({ name: "queued-turn-results" });
    const parent = Thread.ref("queued-turn-results");
    const children = ["one", "two", "three"].map((name) => ({
      thread: Thread.ref(`queued-turn-results-${name}`),
      result: `RESULT_${name}`,
    }));
    const [one, two, three] = children;
    assert(one !== undefined && two !== undefined && three !== undefined);
    const finish = ({ thread, result }: (typeof children)[number]) => [
      Story.emit(Provider.assistantMessage(thread, result)),
      Story.emit(Provider.turnCompleted(thread)),
    ];
    return inlineResults(
      Story.runningTurn(parent, "coordinate"),
      ...children.flatMap(({ thread }) => [
        Story.when(Thread.delegate(parent, `review ${thread}`, { as: thread })),
        ...Story.turnStarts(thread),
      ]),
      Story.when(Thread.queue(parent, "next task")),
      ...finish(one),
      Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_one/ }),
      Story.succeed(Provider.steerTurn),

      Story.advance("5 minutes"),
      ...finish(two),
      ...finish(three),
      Story.runs(parent, ["running", "queued", "queued"]),

      Story.emit(Provider.turnCompleted(parent)),
      Story.turnStarts(parent, "next task"),
      Story.emit(Provider.turnCompleted(parent)),
      // Every held result arrives in one wake.
      Story.turnStarts(parent, /RESULT_two[^]*RESULT_three/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.deepEqual(
          p.subagents.map((task) => task.completionDelivery?.state),
          ["delivered", "delivered", "delivered"],
        );
      }),
    );
  });

  it.effect(
    "a running goal still gets results while a message has been queued for too long",
    () => {
      const target = Thread.ref("queued-turn-goal");
      const commandResult = (text: string) =>
        Thread.queue(target, text, {
          createdBy: "agent",
          creationSource: "server",
          notification: { source: { kind: "command" }, outcome: "completed", summary: "Done" },
        });
      return story(
        Story.runningTurn(target, "finish the work"),
        Story.emit(Provider.goal(target, "active")),
        Story.when(Thread.queue(target, "next task")),
        Story.advance("5 minutes"),
        Story.when(commandResult("build finished")),
        Story.call(Provider.steerTurn, { threadId: target, text: "build finished" }),
        Story.succeed(Provider.steerTurn),
        Story.runs(target, ["running", "queued"]),
      );
    },
  );

  it.effect(
    "parks agent auto sends during the startup gap and steers them in order once the turn runs",
    () => {
      const startupStory = Story.make({
        name: "startup-gap-auto-steer",
        providers: {
          codex: {
            scriptOpenSession: true,
            capabilities: { turns: { supportsActiveSteering: false } },
            sessionTurnCapabilities: { supportsActiveSteering: true },
          },
        },
      });
      const target = Thread.ref("startup-gap-auto");
      return startupStory(
        Story.when(Thread.create(target)),
        Story.when(Thread.send(target, "first")),
        Story.call(Provider.openSession, { threadId: target }),

        // Deferred-only sends during a >5 min startup wait must not trip the starvation guard.
        Story.when(Thread.send(target, "lead one", from("lead"))),
        Story.when(Thread.send(target, "worker one", from("worker"))),
        Story.advance("6 minutes"),
        Story.when(
          Thread.queue(target, "next task", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: Thread.ref("lead"),
            explicitQueue: true,
          }),
        ),
        Story.succeed(Provider.openSession),
        Story.call(Provider.startTurn, { threadId: target, text: "first" }),
        Story.when(Thread.send(target, "lead two", from("lead"))),

        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(target)),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead one$/ }),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: target, text: /worker one$/ }),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead two$/ }),
        Story.succeed(Provider.steerTurn),
        Story.runs(target, ["running", "cancelled", "cancelled", "queued", "cancelled"]),

        Story.when(Thread.send(target, "lead three", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead three$/ }),
        Story.succeed(Provider.steerTurn),

        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /next task$/),
      );
    },
  );

  const startingTurn = (target: ThreadId) => [
    Story.when(Thread.create(target)),
    Story.when(Thread.send(target, "first")),
    Story.call(Provider.startTurn, { threadId: target, text: "first" }),
  ];

  it.effect(
    "holds back only the linked sender behind its queued command and keeps scheduled sends queued",
    () => {
      const target = Thread.ref("startup-gap-barriers");
      const linkedLead = {
        environmentId: EnvironmentId.make("env-1"),
        threadId: Thread.ref("lead"),
        title: "Lead",
      };
      const linkedOther = { ...linkedLead, threadId: Thread.ref("other") };
      return story(
        ...startingTurn(target),
        Story.when(Thread.send(target, "before cmd", { ...agent, linkedSender: linkedLead })),
        Story.when(Thread.send(target, "/context", { ...agent, linkedSender: linkedLead })),
        Story.when(Thread.send(target, "after cmd", { ...agent, linkedSender: linkedLead })),
        Story.when(Thread.send(target, "other agent", { ...agent, linkedSender: linkedOther })),
        Story.when(
          Thread.send(target, "scheduled check", {
            ...agent,
            scheduledTaskId: ScheduledTaskId.make("task:startup-check"),
          }),
        ),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(target)),
        Story.call(Provider.steerTurn, { threadId: target, text: /before cmd$/ }),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: target, text: /other agent$/ }),
        Story.succeed(Provider.steerTurn),
        Story.runs(target, ["running", "cancelled", "queued", "queued", "cancelled", "queued"]),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /\/context$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /after cmd$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /scheduled check$/),
      );
    },
  );

  it.effect(
    "a parked auto send only overtakes a message queued for too long if it came first",
    () => {
      const target = Thread.ref("startup-gap-overdue");
      return story(
        ...startingTurn(target),
        Story.when(Thread.send(target, "came first", from("lead"))),
        Story.when(Thread.queue(target, "next task")),
        Story.advance("4 minutes"),
        Story.when(Thread.send(target, "came later", from("worker"))),
        Story.advance("2 minutes"),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(target)),
        Story.call(Provider.steerTurn, { threadId: target, text: /came first$/ }),
        Story.succeed(Provider.steerTurn),
        Story.runs(target, ["running", "cancelled", "queued", "queued"]),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, "next task"),
        Story.call(Provider.steerTurn, { threadId: target, text: /came later$/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(target)),
        Story.runs(target, ["completed", "cancelled", "completed", "cancelled"]),
      );
    },
  );

  it.effect("a scheduled delivery is not promoted past a message queued for too long", () => {
    const target = Thread.ref("scheduled-promotion-overdue");
    return story(
      Story.runningTurn(target, "first"),
      Story.when(Thread.queue(target, "next task")),
      Story.when(
        Thread.queue(target, "scheduled check", {
          createdBy: "agent",
          creationSource: "mcp",
          scheduledTaskId: ScheduledTaskId.make("task:overdue-check"),
        }),
      ),
      Story.advance("5 minutes"),
      Story.when(Thread.promoteQueued(target, 1, { unattended: true })),
      Story.rejected("OrchestratorDispatchError", /stays queued/),

      Story.when(Thread.cancelQueued(target, 0)),
      Story.when(Thread.promoteQueued(target, 0, { unattended: true })),
      Story.call(Provider.steerTurn, { threadId: target, text: /scheduled check$/ }),
      Story.succeed(Provider.steerTurn),
    );
  });

  it.effect.each(["user", "agent"] as const)(
    "a repeating task made by the %s stops joining the turn once a message has waited too long",
    (createdBy) => {
      const target = Thread.ref(`scheduled-repeat-overdue-${createdBy}`);
      const task = {
        createdBy,
        creationSource: createdBy === "user" ? "web" : "mcp",
        scheduledTaskId: ScheduledTaskId.make("task:repeating-check"),
        deliveryIntent: "auto",
      } as const;
      return story(
        Story.runningTurn(target, "first"),
        Story.when(Thread.queue(target, "next task")),
        Story.when(Thread.steer(target, "check one", task)),
        Story.call(Provider.steerTurn, { threadId: target, text: /check one$/ }),
        Story.succeed(Provider.steerTurn),

        Story.advance("5 minutes"),
        Story.when(Thread.steer(target, "check two", task)),
        Story.runs(target, ["running", "queued", "queued"]),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, "next task"),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /check two$/),
      );
    },
  );

  it.effect("a parked auto send that cannot be delivered stops holding back later ones", () => {
    const target = Thread.ref("startup-gap-lost-message");
    return story(
      ...startingTurn(target),
      Story.when(Thread.send(target, "lost", from("lead"))),
      Story.loseMessage(target, "lost"),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(target)),
      Story.projection(target, (p) => {
        assert.equal(p.runs[1]?.status, "queued");
        assert.isUndefined(p.runs[1]?.steerWhenReadyRunId);
      }),
      Story.when(Thread.send(target, "worker ping", from("worker"))),
      Story.call(Provider.steerTurn, { threadId: target, text: /worker ping$/ }),
      Story.succeed(Provider.steerTurn),

      // Nothing says the lost message was a background result, so it ages like any other.
      Story.advance("5 minutes"),
      Story.when(Thread.send(target, "late ping", from("worker"))),
      Story.runs(target, ["running", "queued", "queued"]),
    );
  });

  it.effect("Stop holds an agent auto send parked while the turn is starting", () => {
    const target = Thread.ref("startup-gap-stop");
    return story(
      ...startingTurn(target),
      Story.when(Thread.send(target, "parked", from("lead"))),
      Story.when(Thread.stop(target)),
      Story.runs(target, ["interrupted", "queued:held"]),
      Story.projection(target, (p) => {
        assert.isUndefined(p.runs[1]?.steerWhenReadyRunId);
      }),
    );
  });

  it.effect.each([true, false])(
    "keeps startup auto sends queued when the session cannot steer (restart support %s)",
    (supportsSteeringByInterruptRestart) => {
      const providerStory = Story.make({
        name: "startup-no-steering",
        providers: {
          codex: {
            scriptOpenSession: true,
            capabilities: {
              turns: {
                supportsActiveSteering: false,
                supportsSteeringByInterruptRestart,
                supportsQueuedMessages: true,
              },
            },
          },
        },
      });
      const target = Thread.ref("startup-no-steering");
      return providerStory(
        Story.when(Thread.create(target)),
        Story.when(Thread.send(target, "first")),
        Story.call(Provider.openSession, { threadId: target }),
        Story.when(Thread.send(target, "msg one", from("lead"))),
        Story.when(Thread.send(target, "msg two", from("lead"))),
        Story.succeed(Provider.openSession),
        Story.turnStarts(target, "first"),
        Story.runs(target, ["running", "queued", "queued"]),
        Story.projection(target, (p) => {
          assert.isUndefined(p.runs[1]?.steerWhenReadyRunId);
          assert.isUndefined(p.runs[2]?.steerWhenReadyRunId);
        }),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /msg one$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /msg two$/),
      );
    },
  );

  it.effect("preserves the queue order for a skill and later sends from the same agent", () => {
    const ownTurnStory = Story.make({
      name: "startup-gap-needs-own-turn",
      providers: {
        codex: {
          driver: "codex",
          needsOwnTurn: ({ text }) => Effect.succeed(text.startsWith("skill:")),
        },
      },
    });
    const target = Thread.ref("startup-own-turn");
    return ownTurnStory(
      ...startingTurn(target),
      Story.when(
        Thread.queue(target, "earlier explicit", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("other"),
          explicitQueue: true,
        }),
      ),
      Story.when(Thread.send(target, "skill:review", from("lead"))),
      Story.when(Thread.send(target, "lead after skill", from("lead"))),
      Story.when(Thread.send(target, "worker ping", from("worker"))),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(target)),
      Story.call(Provider.steerTurn, { threadId: target, text: /worker ping$/ }),
      Story.succeed(Provider.steerTurn),
      Story.runs(target, ["running", "queued", "queued", "queued", "cancelled"]),
      Story.emit(Provider.turnCompleted(target)),
      Story.turnStarts(target, /earlier explicit$/),
      Story.emit(Provider.turnCompleted(target)),
      Story.turnStarts(target, /skill:review$/),
      Story.emit(Provider.turnCompleted(target)),
      Story.turnStarts(target, /lead after skill$/),
    );
  });

  const firstDeferredSteer = (target: ThreadId, ...following: string[]) => [
    ...startingTurn(target),
    Story.when(Thread.send(target, "lead one", from("lead"))),
    ...following.map((text) => Story.when(Thread.send(target, text, from("lead")))),
    Story.succeed(Provider.startTurn),
    Story.emit(Provider.turnRunning(target)),
    Story.call(Provider.steerTurn, { threadId: target, text: /lead one$/ }),
  ];

  it.effect.each(["provider_error", "usage_limit"] as const)(
    "preserves both deferred messages when %s interrupts the first delivery",
    (failureClass) => {
      const target = Thread.ref(`startup-gap-fail-${failureClass}`);
      return story(
        ...firstDeferredSteer(target, "lead two"),
        Story.runs(target, ["running", "queued", "queued"]),
        Story.emit(
          Provider.turnFailed(target, {
            message: "Provider failed",
            class: failureClass,
            code: failureClass,
            ...(failureClass === "usage_limit" ? { resetInMs: 60 * 60_000 } : {}),
          }),
        ),
        ...(failureClass === "provider_error"
          ? [
              Story.runs(target, ["failed", "queued:held", "queued:held"]),
              Story.when(Thread.resumeQueue(target)),
            ]
          : [
              Story.runs(target, ["failed", "queued", "queued"]),
              Story.when(Thread.resumeQueue(target)),
              Story.rejected("OrchestratorDispatchError", /Continue the limited thread/),
              Story.advance("61 minutes"),
              Story.when(Thread.send(target, "continue")),
              Story.turnStarts(target, "continue"),
              Story.emit(Provider.turnCompleted(target)),
            ]),
        Story.turnStarts(target, /lead one$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead two$/),
      );
    },
  );

  it.effect.each(["turn failure", "startup recovery"] as const)(
    "preserves a deferred auto send after Codex error cleanup and %s during retry backoff",
    (interruption) => {
      const target = Thread.ref(`startup-codex-cleanup-${interruption}`);
      return story(
        ...firstDeferredSteer(target, "lead two"),
        Story.emit(Provider.steerUpdated(target, { status: "pending" })),
        Story.emit(Provider.steerUpdated(target, { status: "completed" })),
        Story.fail(Provider.steerTurn, Provider.steerError("transient steer error")),
        ...(interruption === "turn failure"
          ? [
              Story.emit(Provider.turnFailed(target, { message: "provider disconnected" })),
              Story.runs(target, ["failed", "queued:held", "queued:held"]),
              Story.when(Thread.resumeQueue(target)),
            ]
          : [
              Story.reconcile("startup"),
              Story.turnStarts(target),
              Story.runs(target, ["cancelled", "queued:held", "queued:held", "running"]),
              Story.projection(target, (p) => {
                assert.isUndefined(p.runs[1]?.steerEffectId);
                assert.isFalse(
                  p.turnItems.some(
                    (item) =>
                      item.type === "user_message" &&
                      item.runId === p.runs[0]?.id &&
                      item.messageId === p.runs[1]?.userMessageId,
                  ),
                );
              }),
              Story.emit(Provider.turnCompleted(target)),
            ]),
        Story.turnStarts(target, /lead one$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead two$/),
      );
    },
  );

  it.effect("does not retry a deferred send the agent read before the reply was lost", () => {
    const target = Thread.ref("startup-read-before-ack");
    return story(
      ...firstDeferredSteer(target, "lead two"),
      Story.emit(Provider.steerUpdated(target, { status: "pending" })),
      Story.emit(Provider.steerUpdated(target, { status: "completed", atPromptStart: true })),
      Story.fail(Provider.steerTurn, Provider.steerError("lost reply")),
      Story.advance("100 millis"),
      Story.call(Provider.steerTurn, { threadId: target, text: /lead two$/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(target)),
      Story.runs(target, ["completed", "cancelled", "cancelled"]),
    );
  });

  it.effect.each(["unread", "late cleanup", "late read"] as const)(
    "preserves same-sender order after failed steer retries (%s)",
    (outcome) => {
      const target = Thread.ref(`startup-buffered-exhausted-${outcome}`);
      return story(
        ...firstDeferredSteer(
          target,
          ...(outcome === "late read" ? ["lead two", "lead three"] : ["lead two"]),
        ),
        ...(outcome === "unread"
          ? [Story.when(Thread.send(target, "worker", from("worker")))]
          : []),
        Story.emit(Provider.steerUpdated(target, { status: "pending" })),
        ...[100, 200, 400, 800].flatMap((ms) => [
          Story.fail(Provider.steerTurn, Provider.steerError("temporary failure")),
          Story.advance(`${ms} millis`),
          Story.call(Provider.steerTurn, { threadId: target, text: /lead one$/ }),
        ]),
        Story.fail(Provider.steerTurn, Provider.steerError("temporary failure")),
        ...(outcome === "unread"
          ? [
              Story.call(Provider.steerTurn, { threadId: target, text: /worker$/ }),
              Story.succeed(Provider.steerTurn),
              Story.emit(Provider.turnCompleted(target)),
              Story.turnStarts(target, /lead one$/),
              Story.emit(Provider.turnCompleted(target)),
              Story.turnStarts(target, /lead two$/),
            ]
          : outcome === "late cleanup"
            ? [
                Story.emit(Provider.noWait(Provider.steerUpdated(target, { status: "completed" }))),
                Story.emit(Provider.turnCompleted(target)),
                Story.turnStarts(target, /lead one$/),
                Story.emit(Provider.turnCompleted(target)),
                Story.turnStarts(target, /lead two$/),
              ]
            : [
                Story.emit(
                  Provider.steerUpdated(target, { status: "completed", atPromptStart: true }),
                ),
                Story.call(Provider.steerTurn, { threadId: target, text: /lead two$/ }),
                Story.succeed(Provider.steerTurn),
                Story.call(Provider.steerTurn, { threadId: target, text: /lead three$/ }),
                Story.succeed(Provider.steerTurn),
                Story.emit(Provider.turnCompleted(target)),
                Story.runs(target, ["completed", "cancelled", "cancelled", "cancelled"]),
              ]),
      );
    },
  );

  it.effect.each(["receipt first", "running first"] as const)(
    "steers a parked same-sender send after a Codex restart confirms its carried steer (%s)",
    (ordering) => {
      const target = Thread.ref(`startup-codex-restart-${ordering}`);
      return story(
        ...firstDeferredSteer(target),
        Story.emit(Provider.steerUpdated(target, { status: "pending" })),
        Story.succeed(Provider.steerTurn),
        Story.when(Thread.restart(target, "replacement")),
        Story.turnInterrupts(target),
        Story.call(Provider.startTurn, {
          threadId: target,
          text: /lead one[\s\S]*User message:\nreplacement$/,
        }),
        Story.when(Thread.send(target, "lead two", from("lead"))),
        Story.succeed(Provider.startTurn),
        ...(ordering === "receipt first"
          ? [
              Story.emit(Provider.restartPromptRecorded(target)),
              Story.emit(Provider.turnRunning(target)),
            ]
          : [
              Story.emit(Provider.turnRunning(target)),
              Story.emit(Provider.restartPromptRecorded(target)),
            ]),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead two$/ }),
        Story.succeed(Provider.steerTurn),
        Story.when(Thread.send(target, "lead three", from("lead"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead three$/ }),
        Story.succeed(Provider.steerTurn),
        Story.advance("6 minutes"),
        Story.when(Thread.send(target, "worker", from("worker"))),
        Story.call(Provider.steerTurn, { threadId: target, text: /worker$/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(target)),
        Story.runs(target, ["completed", "cancelled", "cancelled"]),
      );
    },
  );

  it.effect(
    "preserves a buffered deferred steer's reserved slot when Send now moves another command first",
    () => {
      const target = Thread.ref("startup-send-now-reserved-slot");
      return story(
        ...firstDeferredSteer(target, "lead two"),
        Story.emit(Provider.steerUpdated(target, { status: "pending" })),
        Story.emit(Provider.steerUpdated(target, { status: "completed", atPromptStart: true })),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead two$/ }),
        Story.emit(Provider.steerUpdated(target, { status: "pending" })),
        Story.succeed(Provider.steerTurn),
        Story.when(Thread.send(target, "/context", from("lead"))),
        Story.when(Thread.send(target, "/other", from("other"))),
        Story.when(Thread.promoteQueued(target, 1)),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /\/other$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead two$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /\/context$/),
      );
    },
  );

  it.effect.each(["unread", "declined", "command"] as const)(
    "keeps a buffered deferred steer ahead of a later same-sender %s send",
    (thirdKind) => {
      const target = Thread.ref(`startup-buffered-before-${thirdKind}`);
      const thirdText = thirdKind === "command" ? "/context" : "lead three";
      return story(
        ...firstDeferredSteer(target, "lead two"),
        Story.emit(Provider.steerUpdated(target, { status: "pending" })),
        Story.emit(Provider.steerUpdated(target, { status: "completed", atPromptStart: true })),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead two$/ }),
        Story.emit(Provider.steerUpdated(target, { status: "pending" })),
        Story.succeed(Provider.steerTurn),
        Story.when(Thread.send(target, thirdText, from("lead"))),
        ...(thirdKind === "unread"
          ? [
              Story.call(Provider.steerTurn, { threadId: target, text: /lead three$/ }),
              Story.emit(Provider.steerUpdated(target, { status: "pending" })),
              Story.succeed(Provider.steerTurn),
            ]
          : thirdKind === "declined"
            ? [
                Story.call(Provider.steerTurn, { threadId: target, text: /lead three$/ }),
                Story.fail(Provider.steerTurn, Provider.steerDeclined()),
              ]
            : []),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead two$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, thirdKind === "command" ? /\/context$/ : /lead three$/),
      );
    },
  );

  it.effect("requeues an unread deferred steer when the provider exits without Stop", () => {
    const target = Thread.ref("startup-provider-exit-cancelled");
    const linkedLead = {
      environmentId: EnvironmentId.make("env-1"),
      threadId: Thread.ref("lead"),
      title: "Lead",
    };
    return story(
      ...startingTurn(target),
      Story.when(Thread.send(target, "lead one", { ...agent, linkedSender: linkedLead })),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(target)),
      Story.call(Provider.steerTurn, { threadId: target, text: /lead one$/ }),
      Story.emit(Provider.steerUpdated(target, { status: "pending" })),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.noWait(Provider.steerUpdated(target, { status: "cancelled" }))),
      Story.emit(
        Provider.turnFailed(target, {
          message: "Pi process exited",
          class: "provider_error",
          code: "transport_error",
        }),
      ),
      Story.runs(target, ["failed", "cancelled", "queued:held"]),
      Story.projection(target, (p) => {
        assert.isFalse(
          p.turnItems.some(
            (item) =>
              item.type === "system_notice" && item.title === "Steer delivery not confirmed",
          ),
        );
      }),
      Story.when(Thread.resumeQueue(target)),
      Story.turnStarts(target, /lead one$/),
    );
  });

  it.effect(
    "holds a parked same-sender auto send behind an unread steer on a superseded attempt after restart",
    () => {
      const opencode = ProviderInstanceId.make("opencode");
      const opencodeStory = Story.make({
        name: "startup-opencode-restart",
        defaultModel: { instanceId: opencode, model: "test-model" },
        providers: {
          opencode: {
            driver: "opencode",
            capabilities: {
              turns: {
                supportsActiveSteering: true,
                supportsSteeringByInterruptRestart: true,
              },
            },
          },
        },
      });
      const target = Thread.ref("startup-restart-order");
      return opencodeStory(
        ...firstDeferredSteer(target),
        Story.emit(Provider.steerUpdated(target, { status: "pending" })),
        Story.succeed(Provider.steerTurn),
        Story.when(Thread.restart(target, "replacement")),
        Story.turnInterrupts(target),
        Story.call(Provider.startTurn, { threadId: target, text: "replacement" }),
        Story.when(Thread.send(target, "lead two", from("lead"))),
        Story.when(Thread.send(target, "worker one", from("worker"))),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(target)),
        Story.call(Provider.steerTurn, { threadId: target, text: /worker one$/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead one$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead two$/),
      );
    },
  );

  it.effect.each(["declined", "unread"] as const)(
    "preserves a manually reordered queue position when a deferred steer is %s",
    (outcome) => {
      const target = Thread.ref(`startup-reordered-${outcome}`);
      return story(
        ...startingTurn(target),
        Story.when(Thread.send(target, "/older", from("other"))),
        Story.when(Thread.send(target, "worker one", from("worker"))),
        Story.when(Thread.send(target, "lead one", from("lead"))),
        Story.when(Thread.send(target, "/context", from("lead"))),
        Story.when(Thread.reorderQueued(target, 2, 0)),
        Story.when(Thread.reorderQueued(target, 2, 1)),
        Story.when(Thread.reorderQueued(target, 3, 2)),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(target)),
        Story.call(Provider.steerTurn, { threadId: target, text: /lead one$/ }),
        ...(outcome === "declined"
          ? [
              Story.fail(Provider.steerTurn, Provider.steerDeclined()),
              Story.call(Provider.steerTurn, { threadId: target, text: /worker one$/ }),
              Story.succeed(Provider.steerTurn),
              Story.emit(Provider.turnCompleted(target)),
              Story.turnStarts(target, /lead one$/),
            ]
          : [
              Story.emit(Provider.steerUpdated(target, { status: "pending" })),
              Story.succeed(Provider.steerTurn),
              Story.call(Provider.steerTurn, { threadId: target, text: /worker one$/ }),
              Story.emit(Provider.steerUpdated(target, { status: "pending" })),
              Story.succeed(Provider.steerTurn),
              Story.emit(Provider.turnCompleted(target)),
              Story.turnStarts(target, /lead one$/),
              Story.emit(Provider.turnCompleted(target)),
              Story.turnStarts(target, /worker one$/),
            ]),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /\/context$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /\/older$/),
      );
    },
  );

  it.effect.each(["during startup", "during delivery"] as const)(
    "a declined steer stays ahead of same-sender messages sent %s",
    (timing) => {
      const target = Thread.ref("startup-decline");
      const following = ["lead two", "/context"];
      return story(
        ...firstDeferredSteer(target, ...(timing === "during startup" ? following : [])),
        ...(timing === "during delivery"
          ? following.map((text) => Story.when(Thread.send(target, text, from("lead"))))
          : []),
        Story.when(Thread.send(target, "worker", from("worker"))),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.call(Provider.steerTurn, { threadId: target, text: /worker$/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead one$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead two$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /\/context$/),
      );
    },
  );

  it.effect("drains a live auto send after the last parked steer is accepted", () => {
    const target = Thread.ref("startup-live-steer");
    return story(
      ...firstDeferredSteer(target),
      Story.when(Thread.send(target, "lead two", from("lead"))),
      Story.advance("100 millis"),
      Story.succeed(Provider.steerTurn),
      Story.call(Provider.steerTurn, { threadId: target, text: /lead two$/ }),
      Story.projection(target, (p) => {
        const item = p.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === p.runs[1]?.userMessageId,
        );
        // An acknowledgment without a read receipt keeps the original dispatch timestamp.
        assert.isDefined(item);
        assert.deepEqual(item.completedAt, item.startedAt);
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(target)),
    );
  });

  it.effect("keeps draining parked steers when a committed promotion loses its reply", () => {
    const target = Thread.ref("startup-lost-reply");
    return story(
      ...startingTurn(target),
      Story.when(Thread.send(target, "lead one", from("lead"))),
      Story.when(Thread.send(target, "lead two", from("lead"))),
      Story.loseReply(/^command:deferred-steer:/),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(target)),
      // The lost reply neither sends the first message twice nor strands the second.
      Story.call(Provider.steerTurn, { threadId: target, text: /lead one$/ }),
      Story.runs(target, ["running", "queued", "queued"]),
      Story.succeed(Provider.steerTurn),
      Story.call(Provider.steerTurn, { threadId: target, text: /lead two$/ }),
      Story.succeed(Provider.steerTurn),
      Story.runs(target, ["running", "cancelled", "cancelled"]),
      Story.emit(Provider.turnCompleted(target)),
    );
  });

  it.effect("requeues a buffered deferred steer when the provider never reports reading it", () => {
    const target = Thread.ref("startup-buffered");
    return story(
      ...firstDeferredSteer(target),
      Story.emit(Provider.steerUpdated(target, { status: "pending" })),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(target)),
      Story.turnStarts(target, /lead one$/),
    );
  });

  // Some sessions accept a steer without calling it buffered first, then confirm the read later.
  it.effect.each(["read", "unread"] as const)(
    "waits for the owed receipt of an accepted deferred steer (%s)",
    (outcome) => {
      const target = Thread.ref(`startup-owed-receipt-${outcome}`);
      const owed = Story.make({
        name: "startup-owed-receipt",
        providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
      });
      const steerStatus = (status: "pending" | "completed") =>
        Story.projection(target, (p) => {
          const item = p.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === p.runs[1]?.userMessageId,
          );
          assert.equal(item?.status, status);
        });
      return owed(
        ...firstDeferredSteer(target),
        Story.succeed(Provider.steerTurn),
        steerStatus("pending"),
        ...(outcome === "read"
          ? [
              Story.emit(Provider.steerUpdated(target, { status: "completed" })),
              steerStatus("completed"),
              Story.emit(Provider.turnCompleted(target)),
              Story.runs(target, ["completed", "cancelled"]),
            ]
          : [Story.emit(Provider.turnCompleted(target)), Story.turnStarts(target, /lead one$/)]),
      );
    },
  );

  it.effect("preserves delivery order if the first provider call outlives its turn", () => {
    const target = Thread.ref("startup-complete");
    return story(
      ...firstDeferredSteer(target, "lead two"),
      Story.emit(Provider.turnCompleted(target)),
      Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
      Story.turnStarts(target, /lead one$/),
      Story.emit(Provider.turnCompleted(target)),
      Story.turnStarts(target, /lead two$/),
    );
  });

  it.effect(
    "keeps the completed host as latest when a read deferred steer's ACK arrives late",
    () => {
      const target = Thread.ref("startup-late-ack");
      return story(
        ...firstDeferredSteer(target),
        Story.emit(Provider.steerUpdated(target, { status: "pending" })),
        Story.emit(Provider.steerUpdated(target, { status: "completed", atPromptStart: true })),
        Story.emit(Provider.turnCompleted(target)),
        Story.advance("2 seconds"),
        Story.succeed(Provider.steerTurn),
        Story.runs(target, ["completed", "cancelled"]),
        Story.projection(target, (p) => {
          const host = p.runs[0]!;
          const promoted = p.runs[1]!;
          assert.strictEqual(latestUnheldRun(p.runs)?.id, host.id);
          assert.strictEqual(
            p.messages.find((message) => message.id === promoted.userMessageId)?.runId,
            host.id,
          );
        }),
      );
    },
  );

  it.effect.each(["interrupt without hold", "provider interruption"] as const)(
    "keeps a new send behind the unheld queue while a deferred steer outlives %s",
    (kind) => {
      const target = Thread.ref(`startup-interrupt-inflight-${kind}`);
      return story(
        ...firstDeferredSteer(target, "lead two"),
        ...(kind === "interrupt without hold"
          ? [
              Story.when(Thread.interrupt(target, { holdQueue: false })),
              Story.call(Provider.interruptTurn, { threadId: target }),
              Story.succeed(Provider.interruptTurn),
            ]
          : []),
        Story.emit(Provider.turnInterrupted(target)),
        Story.when(Thread.settle(target)),
        Story.rejected("OrchestratorDispatchError", /still delivering a queued message/),
        Story.when(Thread.send(target, "lead three", from("lead"))),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        ...(kind === "provider interruption"
          ? [Story.turnStarts(target, /lead one$/), Story.emit(Provider.turnCompleted(target))]
          : []),
        Story.turnStarts(target, /lead two$/),
        Story.emit(Provider.turnCompleted(target)),
        Story.turnStarts(target, /lead three$/),
        ...(kind === "interrupt without hold"
          ? [
              Story.projection(target, (p) => {
                assert.isTrue(
                  p.turnItems.some(
                    (item) =>
                      item.type === "system_notice" &&
                      item.title === "Steer delivery not confirmed",
                  ),
                );
              }),
            ]
          : []),
      );
    },
  );

  it.effect("reports a refusal during Stop and holds the remaining deferred sends", () => {
    const target = Thread.ref("startup-decline-stop");
    return story(
      ...firstDeferredSteer(target, "lead two"),
      Story.when(Thread.stop(target)),
      Story.call(Provider.interruptTurn, { threadId: target }),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(target)),
      Story.runs(target, ["interrupted", "cancelled", "queued:held"]),
      Story.projection(target, (p) => {
        assert.isTrue(
          p.turnItems.some(
            (item) =>
              item.type === "system_notice" && item.title === "Steer delivery not confirmed",
          ),
        );
      }),
    );
  });

  it.effect("[PR #16926] refuses a steer after Stop so a stopped run is never resurrected", () => {
    const t1 = Thread.ref("no-steer-after-stop");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Stop is already committed (interrupt in flight); steering the stopped run must be refused.
      Story.when(Thread.steer(t1, "too late")),
      Story.rejected("OrchestratorDispatchError", /is stopping and cannot be steered/),

      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.runs(t1, ["interrupted"]),
    );
  });

  it.effect(
    "[PR #52085] refuses an agent steer into a turn waiting on a live user question",
    () => {
      const t1 = Thread.ref("no-agent-steer-on-question");
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.emit(Provider.userInputRequest(t1, { id: "q-live" })),

        Story.when(
          Thread.steer(t1, "agent nudge", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.rejected("OrchestratorSteerBlockedByQuestionError"),

        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
      );
    },
  );

  it.effect(
    "[#32891] starts a restart_active as a fresh run when the target turn finishes before interrupt",
    () => {
      const t1 = Thread.ref("restart-missed-turn");
      return story(
        Story.runningTurn(t1, "first"),

        // Turn 1 finishes right as restart_active is dispatched targeting run 1.
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.restart(t1, "fresh replacement")),

        Story.turnStarts(t1, "fresh replacement"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect(
    "[PR #16926] queues a plain send behind a stopped queue and releases the hold without dropping items",
    () => {
      const t1 = Thread.ref("plain-send-releases-stopped-queue");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "held-first")),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),
        Story.runs(t1, ["interrupted", "queued:held"]),

        // Plain user send runs immediately, releases the hold, and held-first runs right after.
        Story.when(Thread.send(t1, "second-after-stop")),
        Story.turnStarts(t1, "second-after-stop"),
        Story.runs(t1, ["interrupted", "queued", "running"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "held-first"),
        Story.runs(t1, ["interrupted", "completed", "running"]),
      );
    },
  );

  it.effect(
    "[#49789] keeps a scheduled steer queued behind a request that lands after the scheduler's check",
    () => {
      const t1 = Thread.ref("scheduled-steer-waits-on-request");
      return story(
        Story.runningTurn(t1, "coordinate"),
        Story.emit(Provider.approvalRequest(t1, { id: "approval" })),

        // The scheduler read an idle turn, but the request now counts under the thread lock.
        Story.when(
          Thread.steer(t1, "check on the subagents", {
            scheduledTaskId: ScheduledTaskId.make("task:watchdog"),
            deliveryIntent: "auto",
            creationSource: "mcp",
          }),
        ),
        Story.runs(t1, ["running", "queued"]),

        // The next occurrence's retry leaves the copy queued, in place.
        Story.when(Thread.promoteQueued(t1, 0, { unattended: true })),
        Story.rejected("OrchestratorDispatchError", /stays queued/),
        Story.runs(t1, ["running", "queued"]),

        // Send now from a person still steers it.
        Story.when(Thread.promoteQueued(t1, 0)),
        Story.call(Provider.steerTurn, { threadId: t1 }),
        Story.succeed(Provider.steerTurn),
      );
    },
  );

  it.effect(
    "requeues an unread steer between older and newer queued messages, preserving its model even when promoted again",
    () => {
      const t1 = Thread.ref("unread-steer-order");
      const codex = ProviderInstanceId.make("codex");
      const altModel = { instanceId: codex, model: "alt-model" };
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "before")),
        Story.when(Thread.steer(t1, "steer")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "steer" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
        Story.when(Thread.queue(t1, "after", { modelSelection: altModel })),

        // Turn 1 ends without consuming the steer: "before" runs first, "steer" waits behind it on its own model.
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "before"),
        Story.projection(t1, (p) => {
          const queued = p.runs
            .filter((run) => run.status === "queued")
            .toSorted(
              (left, right) =>
                (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
            );
          assert.deepEqual(
            queued.map((run) => p.messages.find((m) => m.id === run.userMessageId)?.text),
            ["steer", "after"],
          );
          assert.equal(queued[0]?.modelSelection.model, "test-model");
          assert.equal(queued[1]?.modelSelection.model, "alt-model");
        }),

        // Promoting the requeued steer into "before" and leaving it unread again still runs it before "after".
        Story.when(Thread.promoteQueued(t1, 0)),
        Story.call(Provider.steerTurn, { threadId: t1, text: "steer" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "steer"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "after", { model: "alt-model" }),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect("tells the sending thread when Stop drops its unread MCP steer", () => {
    const sender = Thread.ref("mcp-steer-sender");
    const target = Thread.ref("mcp-steer-target");
    const handoff = "Please review the auth module and reply to me";
    return story(
      Story.when(Thread.create(sender)),
      Story.runningTurn(target, "busy work"),
      Story.when(
        Thread.steer(target, handoff, {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: sender,
        }),
      ),
      Story.call(Provider.steerTurn, { threadId: target }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(target, { status: "pending" })),

      Story.when(Thread.stop(target)),
      Story.call(Provider.interruptTurn, { threadId: target }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnCompleted(target)),

      // The target thread records the dropped steer.
      Story.projection(target, (p) => {
        assert.isTrue(
          p.turnItems.some(
            (item) =>
              item.type === "system_notice" && item.title === "Steer delivery not confirmed",
          ),
        );
      }),
      // The sending thread already moved on; it must learn the handoff was dropped.
      Story.projection(sender, (p) => {
        const mentionsHandoff = (text: string | undefined) =>
          text !== undefined && text.includes(handoff);
        assert.isTrue(
          p.messages.some((message) => mentionsHandoff(message.text)) ||
            p.turnItems.some(
              (item) => item.type === "system_notice" && mentionsHandoff(item.message),
            ),
          "sender thread got no notice that its steer was dropped",
        );
      }),
      // The notice wakes the sending agent so it can resend.
      Story.turnStarts(sender, /may not have been delivered/),
    );
  });

  it.effect("tells the sending thread when the provider drops its unread MCP steer at Stop", () => {
    const sender = Thread.ref("adapter-steer-sender");
    const target = Thread.ref("adapter-steer-target");
    return story(
      Story.when(Thread.create(sender)),
      Story.runningTurn(target, "busy work"),
      Story.when(
        Thread.steer(target, "Review the README", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: sender,
        }),
      ),
      Story.call(Provider.steerTurn, { threadId: target }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(target, { status: "pending" })),

      Story.when(Thread.stop(target)),
      Story.call(Provider.interruptTurn, { threadId: target }),
      Story.succeed(Provider.interruptTurn),
      // Like Pi clearing its queue, the adapter itself reports the steer dropped.
      Story.emit(Provider.steerUpdated(target, { status: "cancelled" })),
      Story.emit(Provider.turnCompleted(target)),

      Story.turnStarts(sender, /Review the README/),
    );
  });

  it.effect(
    "holds queued messages including an unread steer in order when the provider stream ends",
    () => {
      const t1 = Thread.ref("unread-steer-stream-exit");
      const codex = ProviderInstanceId.make("codex");
      const altModel = { instanceId: codex, model: "alt-model" };
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "before")),
        Story.when(Thread.steer(t1, "steer")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "steer" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
        Story.when(Thread.queue(t1, "after", { modelSelection: altModel })),

        Story.emit(Provider.streamEnded(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.projection(t1, (p) => {
          const queued = p.runs
            .filter((run) => run.status === "queued")
            .toSorted(
              (left, right) =>
                (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
            );
          assert.deepEqual(
            queued.map((run) => [
              p.messages.find((m) => m.id === run.userMessageId)?.text,
              run.queueHeld === true,
            ]),
            [
              ["before", true],
              ["steer", true],
              ["after", true],
            ],
          );
        }),
      );
    },
  );
});
