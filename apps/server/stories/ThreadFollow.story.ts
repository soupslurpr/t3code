import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2FollowNotice,
  OrchestrationV2Notification,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { MAX_ORIGINS, PROMPT_ROUNDS } from "../src/persistence/ThreadFollows.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

/** An idle thread whose first turn already finished. */
const idle = (threadId: ThreadId) => [
  ...Story.runningTurn(threadId, "get ready"),
  Story.emit(Provider.turnCompleted(threadId)),
];
const turn = (threadId: ThreadId, text: string) => [
  Story.when(Thread.send(threadId, text)),
  ...Story.turnStarts(threadId, text),
  Story.emit(Provider.turnCompleted(threadId)),
];
const resume = (threadId: ThreadId) => [
  Story.when(Thread.continue(threadId)),
  Story.call(Provider.resumeTurn, { threadId }),
  Story.succeed(Provider.resumeTurn),
  Story.emit(Provider.turnRunning(threadId)),
  Story.emit(Provider.turnCompleted(threadId)),
];
/** What a provider reports when a command it left running ends. */
const backgroundWork = {
  createdBy: "agent",
  creationSource: "provider",
  notification: {
    source: { kind: "command" },
    outcome: "completed",
    summary: "work finished",
  },
} as const;
/** A schedule that starts a fresh session for each of its runs. */
const daily = { freshContext: true, scheduledTaskId: ScheduledTaskId.make("task:daily") };
/** Settling or archiving an idle thread also closes its session. */
const unloaded = (threadId: ThreadId) => [
  Story.call(Provider.unloadThread, { threadId }),
  Story.succeed(Provider.unloadThread),
];
/** How a workflow sends an agent its step. */
const workflowStep = { createdBy: "system", creationSource: "server" } as const;
const NOTICE = /^Threads you follow finished a turn:/;
const noticed = (threadId: ThreadId) => [
  ...Story.turnStarts(threadId, NOTICE),
  Story.emit(Provider.turnCompleted(threadId)),
];

describe("Spec: Following Threads", () => {
  const story = Story.make({ name: "thread-follow" });
  const receipts = Story.make({
    name: "thread-follow-receipts",
    providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
  });
  const resumable = Story.make({
    name: "thread-follow-resume",
    providers: { codex: { supportsResumeTurn: true } },
  });
  const switchable = Story.make({
    name: "thread-follow-switch",
    providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
  });
  const lead = Thread.ref("lead");
  const worker = Thread.ref("worker");
  const other = Thread.ref("other");

  it.effect("wakes the follower after each turn until it unfollows", () =>
    story(
      idle(lead),
      idle(worker),
      Story.follow(lead, worker),
      Story.following(lead, [worker]),
      // Turns that ended before the follow don't count.
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed"]),

      turn(worker, "build it"),
      Story.deliverFollowNotices(),
      Story.turnStarts(lead, /worker\): completed\nRead one/),
      Story.emit(Provider.turnCompleted(lead)),
      turn(worker, "test it"),
      Story.deliverFollowNotices(),
      noticed(lead),

      Story.unfollow(lead, worker),
      Story.following(lead, []),
      turn(worker, "ship it"),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed", "completed", "completed"]),
    ),
  );

  it.effect("tells a follower about several finished turns at once", () =>
    story(
      idle(lead),
      idle(worker),
      idle(other),
      Story.follow(lead, worker),
      Story.follow(lead, other),
      turn(worker, "one"),
      turn(worker, "two"),
      Story.advance("1 second"),
      turn(other, "three"),
      Story.deliverFollowNotices(),
      Story.deliverFollowNotices(),
      Story.turnStarts(lead, /worker\): completed\n.*other\): completed\nRead one/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed", "completed"]),
    ),
  );

  it.effect("waits until a busy follower is idle, also on a provider that confirms reads", () =>
    receipts(
      Story.runningTurn(lead, "coordinate"),
      idle(worker),
      Story.follow(lead, worker),
      turn(worker, "build it"),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["running"]),
      Story.when(Thread.queue(lead, "and the docs")),
      Story.emit(Provider.turnCompleted(lead)),
      // A message someone sent goes first.
      Story.turnStarts(lead, "and the docs"),
      turn(worker, "test it"),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed", "running"]),
      Story.emit(Provider.turnCompleted(lead)),
      Story.deliverFollowNotices(),
      Story.turnStarts(lead, /worker\): completed\nRead one/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed", "completed", "completed"]),
    ),
  );

  it.effect("never queues behind a message sent at the same moment", () =>
    story(
      idle(lead),
      idle(worker),
      Story.follow(lead, worker),
      turn(worker, "build it"),
      Story.deliverFollowNotices(Story.when(Thread.send(lead, "status?"))),
      Story.turnStarts(lead, "status?"),
      Story.runs(lead, ["completed", "running"]),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("30 seconds"),
      Story.deliverFollowNotices(),
      noticed(lead),
    ),
  );

  it.effect("threads that follow each other don't keep each other going", () =>
    story(
      idle(lead),
      idle(worker),
      Story.follow(lead, worker),
      Story.follow(worker, lead),
      turn(worker, "build it"),
      Story.deliverFollowNotices(),
      noticed(lead),
      Story.deliverFollowNotices(),
      Story.runs(worker, ["completed", "completed"]),
      Story.runs(lead, ["completed", "completed"]),

      turn(lead, "review it"),
      Story.deliverFollowNotices(),
      Story.turnStarts(worker, /lead\): completed\nRead one/),
      Story.emit(Provider.turnCompleted(worker)),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed", "completed", "completed"]),
    ),
  );

  it.effect("a ring of follows ends after one round", () =>
    story(
      idle(lead),
      idle(worker),
      idle(other),
      Story.follow(worker, lead),
      Story.follow(other, worker),
      Story.follow(lead, other),
      turn(lead, "start"),
      Story.deliverFollowNotices(),
      noticed(worker),
      Story.deliverFollowNotices(),
      noticed(other),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed", "completed"]),
      Story.runs(worker, ["completed", "completed"]),
      Story.runs(other, ["completed", "completed"]),
    ),
  );

  it.effect("a group that follows each other passes each finish on once", () => {
    const [first, a, b, c] = ["first", "a", "b", "c"].map(Thread.ref) as [
      ThreadId,
      ThreadId,
      ThreadId,
      ThreadId,
    ];
    const group = [first, a, b, c];
    return story(
      group.flatMap(idle),
      group.flatMap((follower) =>
        group
          .filter((target) => target !== follower)
          .map((target) => Story.follow(follower, target)),
      ),
      turn(first, "build it"),
      Story.deliverFollowNotices(),
      // Each hears of the first turn, and once of what each other member made of it.
      [a, b, c, a, b, c, a, b].flatMap((member) => [
        ...noticed(member),
        Story.deliverFollowNotices(),
      ]),
      Story.runs(first, ["completed", "completed"]),
      Story.runs(a, ["completed", "completed", "completed", "completed"]),
      Story.runs(b, ["completed", "completed", "completed", "completed"]),
      Story.runs(c, ["completed", "completed", "completed"]),
    );
  });

  describe("a delegated child", () => {
    const child = Thread.ref("child");
    const delegated = (parent: ThreadId, task: string, as: ThreadId) => [
      Story.when(Thread.delegate(parent, task, { as, completionWake: "always" })),
      ...Story.turnStarts(as),
    ];
    const reports = (threadId: ThreadId, text: string) => [
      Story.emit(Provider.assistantMessage(threadId, text)),
      Story.emit(Provider.turnCompleted(threadId)),
    ];

    it.effect("that follows its parent doesn't keep both going", () =>
      story(
        Story.runningTurn(lead, "delegate"),
        delegated(lead, "review it", child),
        Story.emit(Provider.turnCompleted(lead)),
        Story.follow(child, lead),
        reports(child, "REVIEWED"),
        Story.turnStarts(lead, /REVIEWED/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.runs(child, ["completed"]),

        turn(lead, "anything else?"),
        Story.deliverFollowNotices(),
        Story.turnStarts(child, NOTICE),
        reports(child, "NOTED"),
        Story.turnStarts(lead, /NOTED/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.runs(child, ["completed", "completed"]),
      ),
    );

    it.effect("that follows its parent's parent doesn't keep them going", () =>
      story(
        Story.runningTurn(lead, "delegate"),
        delegated(lead, "manage it", worker),
        delegated(worker, "review it", child),
        Story.emit(Provider.turnCompleted(lead)),
        Story.emit(Provider.turnCompleted(worker)),
        reports(child, "REVIEWED"),
        Story.turnStarts(worker, /REVIEWED/),
        reports(worker, "MANAGED"),
        Story.turnStarts(lead, /MANAGED/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.follow(child, lead),
        Story.follow(lead, worker),

        turn(lead, "anything else?"),
        Story.deliverFollowNotices(),
        Story.turnStarts(child, NOTICE),
        reports(child, "NOTED"),
        Story.turnStarts(worker, /NOTED/),
        Story.emit(Provider.turnCompleted(worker)),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "completed", "completed"]),
        Story.runs(child, ["completed", "completed"]),
      ),
    );

    it.effect("doesn't keep a ring of follows going", () =>
      story(
        idle(other),
        Story.runningTurn(lead, "delegate"),
        delegated(lead, "review it", child),
        Story.emit(Provider.turnCompleted(lead)),
        reports(child, "REVIEWED"),
        Story.turnStarts(lead, /REVIEWED/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.follow(other, lead),
        Story.follow(child, other),

        turn(lead, "anything else?"),
        Story.deliverFollowNotices(),
        noticed(other),
        Story.deliverFollowNotices(),
        Story.turnStarts(child, NOTICE),
        reports(child, "NOTED"),
        Story.turnStarts(lead, /NOTED/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.runs(other, ["completed", "completed"]),
        Story.runs(child, ["completed", "completed"]),
      ),
    );
  });

  describe("threads that follow each other", () => {
    const child = Thread.ref("child");
    const followEachOther = [
      ...idle(lead),
      ...idle(worker),
      Story.follow(lead, worker),
      Story.follow(worker, lead),
    ];
    /** Work the thread started earlier reports back. */
    const reportBack = (
      threadId: ThreadId,
      source: OrchestrationV2Notification["source"] = { kind: "command" },
    ) => [
      Story.when(
        Thread.queue(threadId, "work finished", {
          createdBy: "agent",
          creationSource: "server",
          notification: { source, outcome: "completed", summary: "work finished" },
        }),
      ),
      ...Story.turnStarts(threadId),
      Story.emit(Provider.turnCompleted(threadId)),
    ];
    const askedThenNoticed = (text: string) => [
      ...turn(lead, text),
      Story.deliverFollowNotices(),
      ...noticed(worker),
      ...turn(worker, "build it"),
      Story.deliverFollowNotices(),
      ...noticed(lead),
      Story.deliverFollowNotices(),
      Story.runs(worker, ["completed", "completed", "completed"]),
    ];

    it.effect.each([
      ["a command", { kind: "command" }],
      ["a launched thread", { kind: "system", launchedThreadId: other }],
      ["a monitor", { kind: "monitor" }],
    ] as const)("hear about %s that reports back after a notice", ([, source]) =>
      story(
        idle(other),
        followEachOther,
        askedThenNoticed("start it"),
        reportBack(lead, source),
        Story.deliverFollowNotices(),
        noticed(worker),
      ),
    );

    it.effect("hear about a delegated result that arrives after a notice", () =>
      story(
        followEachOther,
        Story.when(Thread.send(lead, "have it reviewed")),
        Story.turnStarts(lead, "have it reviewed"),
        Story.when(Thread.delegate(lead, "review it", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        noticed(worker),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        noticed(lead),
        Story.emit(Provider.assistantMessage(child, "REVIEWED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(lead, /REVIEWED/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        noticed(worker),
      ),
    );

    it.effect("hear about a delegated result that they had no part in", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(Thread.delegate(lead, "build it", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(lead)),
        Story.emit(Provider.assistantMessage(child, "BUILDING")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(lead, /BUILDING/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.follow(worker, lead),
        Story.follow(child, worker),

        turn(worker, "write the docs"),
        Story.deliverFollowNotices(),
        Story.turnStarts(child, NOTICE),
        Story.emit(Provider.assistantMessage(child, "NOTED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(lead, /NOTED/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.runs(worker, ["completed", "completed"]),

        // The build it started earlier ends.
        reportBack(child),
        Story.turnStarts(lead),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        noticed(worker),
      ),
    );

    it.effect("hear about a delegated result that joins one still waiting to be read", () => {
      const builder = Thread.ref("builder");
      return story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(Thread.delegate(lead, "watch it", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(lead)),
        Story.emit(Provider.assistantMessage(child, "WATCHING")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(lead, /WATCHING/),
        Story.emit(Provider.turnCompleted(lead)),

        Story.when(Thread.send(lead, "have it built")),
        Story.turnStarts(lead, "have it built"),
        Story.when(Thread.delegate(lead, "build it", { as: builder, completionWake: "always" })),
        Story.turnStarts(builder),
        Story.follow(child, worker),
        turn(worker, "write the docs"),
        Story.deliverFollowNotices(),
        Story.turnStarts(child, NOTICE),
        Story.emit(Provider.assistantMessage(child, "NOTED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: lead }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.advance("1 second"),
        Story.emit(Provider.assistantMessage(builder, "BUILT")),
        Story.emit(Provider.turnCompleted(builder)),
        Story.emit(Provider.turnCompleted(lead)),
        Story.turnStarts(lead, /NOTED[^]*BUILT/),
        Story.follow(worker, lead),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        noticed(worker),
      );
    });

    it.effect("don't hear about joined delegated results that only read about them", () => {
      const builder = Thread.ref("builder");
      const watching = (threadId: ThreadId, task: string) => [
        Story.when(Thread.delegate(lead, task, { as: threadId, completionWake: "always" })),
        ...Story.turnStarts(threadId),
        Story.follow(threadId, worker),
        Story.emit(Provider.assistantMessage(threadId, "WATCHING")),
        Story.emit(Provider.turnCompleted(threadId)),
        Story.call(Provider.steerTurn, { threadId: lead, text: /WATCHING/ }),
        Story.succeed(Provider.steerTurn),
        Story.advance("1 second"),
      ];
      const noted = (threadId: ThreadId) => [
        ...Story.turnStarts(threadId, NOTICE),
        Story.emit(Provider.assistantMessage(threadId, "NOTED")),
        Story.emit(Provider.turnCompleted(threadId)),
      ];
      return story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        watching(child, "watch it"),
        watching(builder, "watch it too"),
        turn(worker, "write the docs"),
        Story.deliverFollowNotices(),
        noted(child),
        Story.call(Provider.steerTurn, { threadId: lead }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.advance("1 second"),
        noted(builder),
        Story.emit(Provider.turnCompleted(lead)),
        Story.turnStarts(lead, /NOTED[^]*NOTED/),
        Story.follow(worker, lead),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.runs(worker, ["completed", "completed"]),
      );
    });

    it.effect("hear about a remote delegated result that joins one of a thread here", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(Thread.delegate(lead, "watch it", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.when(
          Thread.delegate(lead, "build it", {
            completionWake: "always",
            remoteChild: {
              environmentId: EnvironmentId.make("environment:box"),
              threadId: ThreadId.make("thread:on-the-box"),
              label: "Box",
            },
          }),
        ),
        Story.follow(child, worker),
        turn(worker, "write the docs"),
        Story.emit(Provider.assistantMessage(child, "WATCHING")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: lead, text: /WATCHING/ }),
        Story.succeed(Provider.steerTurn),
        Story.advance("1 second"),
        Story.deliverFollowNotices(),
        Story.turnStarts(child, NOTICE),
        Story.emit(Provider.assistantMessage(child, "NOTED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: lead, text: /NOTED/ }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.when(Thread.completeRemoteDelegated(lead, 1, RunId.make("run:on-the-box"), "BUILT")),
        Story.emit(Provider.turnCompleted(lead)),
        Story.turnStarts(lead, /NOTED[^]*BUILT/),
        Story.follow(worker, lead),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        noticed(worker),
      ),
    );

    it.effect("hear about a delegated result when its thread reports again before it is read", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(Thread.delegate(lead, "build it", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.follow(child, worker),
        turn(worker, "write the docs"),
        Story.emit(Provider.assistantMessage(child, "BUILT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: lead }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.advance("1 second"),
        Story.deliverFollowNotices(),
        Story.turnStarts(child, NOTICE),
        Story.emit(Provider.assistantMessage(child, "NOTED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.emit(Provider.turnCompleted(lead)),
        Story.turnStarts(lead),
        Story.follow(worker, lead),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        noticed(worker),
      ),
    );

    it.effect("don't hear about a delegated result that an earlier turn read", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(Thread.delegate(lead, "watch it", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.follow(child, worker),
        turn(worker, "write the docs"),
        Story.emit(Provider.assistantMessage(child, "WATCHING")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: lead, text: /WATCHING/ }),
        Story.succeed(Provider.steerTurn),
        Story.advance("1 second"),
        Story.deliverFollowNotices(),
        Story.turnStarts(child, NOTICE),
        Story.emit(Provider.assistantMessage(child, "NOTED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: lead, text: /NOTED/ }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.emit(Provider.turnCompleted(lead)),
        Story.turnStarts(lead, /NOTED/),
        Story.follow(worker, lead),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.runs(worker, ["completed", "completed"]),
      ),
    );

    describe("and start background work after every notice", () => {
      const SLOWER = /the next ones can take up to 15 minutes\.$/;
      const PROMPT = /unfollow_thread stops these messages\.$/;
      const told = (threadId: ThreadId, notice: RegExp) => [
        Story.deliverFollowNotices(),
        ...Story.turnStarts(threadId, notice),
        Story.emit(Provider.turnCompleted(threadId)),
      ];
      const completed = (count: number) =>
        Array.from({ length: count }, () => "completed" as const);
      /** `threadId` hears of nothing that anyone asked for until its notices slow down. */
      const slowDown = (threadId: ThreadId, from: ThreadId) =>
        Array.from({ length: PROMPT_ROUNDS }, (_, index) => [
          ...reportBack(from),
          ...told(threadId, index + 1 < PROMPT_ROUNDS ? PROMPT : SLOWER),
        ]).flat();
      const waits = (threadId: ThreadId, seconds: number, runs: number) => [
        Story.advance(`${seconds - 1} seconds`),
        Story.deliverFollowNotices(),
        Story.runs(threadId, completed(runs)),
        Story.advance("1 second"),
        ...told(threadId, SLOWER),
      ];
      const slowed = [
        ...idle(lead),
        ...idle(worker),
        Story.follow(lead, worker),
        ...slowDown(lead, worker),
      ];

      it.effect("hear less and less often", () =>
        story(
          followEachOther,
          turn(worker, "build it"),
          told(lead, PROMPT),
          Array.from({ length: PROMPT_ROUNDS }, (_, index) => [
            ...reportBack(lead),
            ...told(worker, index + 1 < PROMPT_ROUNDS ? PROMPT : SLOWER),
            ...reportBack(worker),
            ...told(lead, index + 1 < PROMPT_ROUNDS ? PROMPT : SLOWER),
          ]).flat(),
          reportBack(lead),
          // Half of its turns are its own background work.
          waits(worker, 5 * 60, 2 + 2 * PROMPT_ROUNDS),
        ),
      );

      it.effect("hear everything at once when they hear again", () =>
        story(
          slowed,
          [5, 10, 15, 15].flatMap((minutes, index) => [
            ...reportBack(worker),
            ...reportBack(worker),
            ...waits(lead, minutes * 60, 1 + PROMPT_ROUNDS + index),
          ]),
          // Work that takes longer than that is told right away.
          Story.advance("1 hour"),
          reportBack(worker),
          told(lead, SLOWER),
        ),
      );

      it.effect.each([
        ["a person sends", {}],
        ["a workflow sends", workflowStep],
        ["another agent sends", { createdBy: "agent", creationSource: "mcp" }],
      ] as const)("hear at once again after %s one of them a message", ([, sender]) =>
        story(
          slowed,
          reportBack(worker),
          Story.deliverFollowNotices(),
          Story.when(Thread.send(lead, "carry on", sender)),
          Story.turnStarts(lead, /carry on/),
          Story.emit(Provider.turnCompleted(lead)),
          slowDown(lead, worker).slice(reportBack(worker).length),
        ),
      );

      it.effect("don't speed up again for a prompt that an agent scheduled", () => {
        const scheduled = {
          createdBy: "agent",
          creationSource: "mcp",
          scheduledTaskId: ScheduledTaskId.make("task:check"),
        } as const;
        return story(
          slowed,
          Story.when(Thread.send(worker, "check it", scheduled)),
          Story.turnStarts(worker, /check it/),
          Story.emit(Provider.turnCompleted(worker)),
          Story.when(Thread.send(lead, "check it", scheduled)),
          Story.turnStarts(lead, /check it/),
          Story.emit(Provider.turnCompleted(lead)),
          waits(lead, 5 * 60, 2 + PROMPT_ROUNDS),
        );
      });

      it.effect("still hear at once what someone asks for, along with the rest", () =>
        story(
          slowed,
          idle(other),
          Story.follow(lead, other),
          reportBack(worker),
          Story.deliverFollowNotices(),
          Story.runs(lead, completed(1 + PROMPT_ROUNDS)),
          turn(other, "test it"),
          Story.deliverFollowNotices(),
          Story.turnStarts(lead, /worker\): completed\n.*other\): completed\nRead one/),
          Story.emit(Provider.turnCompleted(lead)),
          slowDown(lead, worker),
        ),
      );

      /** `threadId` reads a notice about `runId` with these turns behind it. */
      const relayed = (
        threadId: ThreadId,
        runId: string,
        origins: OrchestrationV2FollowNotice["origins"],
      ) => [
        Story.when(
          Thread.queue(threadId, "news", {
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind: "system" },
              outcome: "completed",
              summary: "news",
              follow: { runIds: [RunId.make(runId)], origins, rounds: 1 },
            },
          }),
        ),
        ...Story.turnStarts(threadId),
        Story.emit(Provider.turnCompleted(threadId)),
      ];

      it.effect("hear of any number of turns at once, but pass only some on", () =>
        story(
          followEachOther,
          // More than SQLite takes parameters.
          relayed(
            worker,
            "run:0",
            Array.from({ length: 33_000 }, (_, index) => ({
              runId: RunId.make(`run:${index}`),
              asked: index === 32_999,
            })),
          ),
          told(lead, PROMPT),
          Story.projection(lead, ({ messages }) => {
            const passedOn = messages.at(-1)?.notification?.follow?.origins ?? [];
            assert.strictEqual(passedOn.length, MAX_ORIGINS);
            assert.isTrue(passedOn[0]?.asked);
          }),
        ),
      );

      it.effect("hear of a turn whose notice had no room for all the turns behind it", () => {
        const own = {
          runId: RunId.make(`run:thread:${encodeURIComponent(worker)}:ordinal:1`),
          asked: true,
        };
        return story(
          followEachOther,
          relayed(lead, "run:elsewhere", [own]),
          Story.deliverFollowNotices(),
          Story.runs(worker, ["completed"]),
          relayed(
            lead,
            "run:elsewhere",
            Array.from({ length: MAX_ORIGINS }, () => own),
          ),
          told(worker, PROMPT),
        );
      });

      it.effect("hear of the same request only once at that speed", () =>
        story(
          slowed,
          idle(other),
          Story.follow(worker, other),
          Story.follow(lead, other),
          turn(other, "test it"),
          Story.deliverFollowNotices(),
          Story.turnStarts(worker, PROMPT),
          Story.turnStarts(lead, PROMPT),
          Story.emit(Provider.turnCompleted(lead)),
          Story.unfollow(worker, other),
          slowDown(lead, other),
          // This turn passes on what the lead heard of before.
          Story.emit(Provider.turnCompleted(worker)),
          waits(lead, 5 * 60, 2 + 2 * PROMPT_ROUNDS),
        ),
      );

      describe("with a delegated child", () => {
        const delegated = [
          ...Story.runningTurn(lead, "delegate"),
          Story.when(Thread.delegate(lead, "build it", { as: child, completionWake: "always" })),
          ...Story.turnStarts(child),
          Story.emit(Provider.turnCompleted(lead)),
          Story.emit(Provider.assistantMessage(child, "BUILT")),
          Story.emit(Provider.turnCompleted(child)),
          ...Story.turnStarts(lead, /BUILT/),
          Story.emit(Provider.turnCompleted(lead)),
        ];
        const childReports = (text: string) => [
          Story.advance("1 second"),
          Story.when(
            Thread.send(child, text, {
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: lead,
            }),
          ),
          ...Story.turnStarts(child),
          Story.emit(Provider.assistantMessage(child, "DONE")),
          Story.emit(Provider.turnCompleted(child)),
          ...Story.turnStarts(lead, /DONE/),
          Story.emit(Provider.turnCompleted(lead)),
        ];

        it.effect("slow down also when that keeps them going", () =>
          story(
            delegated,
            idle(worker),
            Story.follow(worker, lead),
            Array.from({ length: PROMPT_ROUNDS }, (_, index) => [
              ...childReports("more"),
              ...told(worker, index + 1 < PROMPT_ROUNDS ? PROMPT : SLOWER),
            ]).flat(),
            childReports("more"),
            // The child's last turn took a second.
            waits(worker, 5 * 60 - 1, 1 + PROMPT_ROUNDS),
          ),
        );

        it.effect("still hear at once what someone asks the child for", () =>
          story(
            delegated,
            idle(worker),
            idle(other),
            Story.follow(other, worker),
            slowDown(other, worker),
            Story.follow(other, child),
            Story.follow(other, lead),
            Story.advance("1 second"),
            Story.when(Thread.send(child, "test it too")),
            Story.turnStarts(child),
            Story.emit(Provider.assistantMessage(child, "TESTED")),
            Story.emit(Provider.turnCompleted(child)),
            Story.turnStarts(lead, /TESTED/),
            Story.emit(Provider.turnCompleted(lead)),
            told(other, PROMPT),
          ),
        );
      });
    });
  });

  it.effect("hears about a turn that another thread started", () =>
    story(
      idle(lead),
      idle(worker),
      idle(other),
      Story.follow(lead, worker),
      Story.follow(lead, other),
      Story.follow(worker, lead),
      turn(worker, "build it"),
      Story.deliverFollowNotices(),
      noticed(lead),
      Story.deliverFollowNotices(),
      Story.runs(worker, ["completed", "completed"]),
      // The lead's next turn has nothing to do with the worker.
      turn(other, "test it"),
      Story.deliverFollowNotices(),
      noticed(lead),
      Story.deliverFollowNotices(),
      noticed(worker),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed", "completed", "completed"]),
    ),
  );

  it.effect("threads that worked at the same time each hear about the other", () =>
    story(
      idle(worker),
      Story.runningTurn(lead, "coordinate"),
      Story.follow(lead, worker),
      Story.follow(worker, lead),
      turn(worker, "build it"),
      Story.emit(Provider.turnCompleted(lead)),
      Story.deliverFollowNotices(),
      noticed(lead),
      noticed(worker),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed", "completed"]),
      Story.runs(worker, ["completed", "completed", "completed"]),
    ),
  );

  describe("a follower that asked for more", () => {
    /** The lead was woken by the worker, so by itself its turn is no news to the worker. */
    const wokenLead = [
      ...idle(lead),
      ...idle(worker),
      Story.follow(lead, worker),
      Story.follow(worker, lead),
      ...turn(worker, "build it"),
      Story.deliverFollowNotices(),
      ...Story.turnStarts(lead, NOTICE),
    ];

    it.effect("hears back when a person steers the turn it caused", () =>
      story(
        wokenLead,
        Story.when(Thread.steer(lead, "also fix the docs")),
        Story.call(Provider.steerTurn, { threadId: lead }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        noticed(worker),
      ),
    );

    it.effect("doesn't hear back for a steer the agent never read", () =>
      receipts(
        wokenLead,
        Story.when(Thread.steer(lead, "also fix the docs")),
        Story.call(Provider.steerTurn, { threadId: lead }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(lead, { status: "pending" })),
        Story.emit(Provider.turnCompleted(lead)),
        Story.turnStarts(lead, "also fix the docs"),
        Story.deliverFollowNotices(),
        Story.runs(worker, ["completed", "completed"]),
        // The steer became its own turn, and that one is news.
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        noticed(worker),
      ),
    );

    it.effect("doesn't hear back for a queued message that was withdrawn", () =>
      story(
        wokenLead,
        Story.when(Thread.queue(lead, "never mind")),
        Story.when(Thread.cancelQueued(lead)),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.runs(worker, ["completed", "completed"]),
      ),
    );
  });

  it.effect("each turn of a repeating task wakes the follower", () => {
    const repeat = [
      Story.when(
        Thread.send(worker, "check the build", {
          scheduledTaskId: ScheduledTaskId.make("task:check"),
        }),
      ),
      ...Story.turnStarts(worker, /check the build$/),
      Story.emit(Provider.turnCompleted(worker)),
      Story.deliverFollowNotices(),
      ...noticed(lead),
      Story.deliverFollowNotices(),
    ];
    return story(
      idle(lead),
      idle(worker),
      Story.follow(lead, worker),
      Story.follow(worker, lead),
      repeat,
      repeat,
      Story.runs(worker, ["completed", "completed", "completed"]),
    );
  });

  it.effect("a parent that follows its child isn't told twice", () => {
    const child = Thread.ref("child");
    return story(
      Story.runningTurn(lead, "delegate"),
      Story.when(Thread.delegate(lead, "review it", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.follow(lead, child),
      Story.follow(other, child),
      Story.emit(Provider.turnCompleted(lead)),
      Story.emit(Provider.assistantMessage(child, "REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.deliverFollowNotices(),
      Story.turnStarts(lead, /REVIEWED/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed", "completed"]),
    );
  });

  it.effect("a busy follower isn't told about threads it unfollows meanwhile", () =>
    story(
      idle(worker),
      idle(other),
      Story.runningTurn(lead, "coordinate"),
      Story.follow(lead, worker),
      Story.follow(lead, other),
      turn(worker, "build it"),
      turn(other, "test it"),
      Story.deliverFollowNotices(),
      Story.unfollow(lead, worker),
      // Following it again starts over.
      Story.follow(lead, worker),
      Story.emit(Provider.turnCompleted(lead)),
      Story.deliverFollowNotices(),
      Story.turnStarts(lead, /^(?![^]*worker\))[^]*other\): completed/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.unfollow(lead),
      Story.following(lead, []),
    ),
  );

  it.effect("a notice being sent leaves out a thread unfollowed meanwhile", () =>
    story(
      idle(lead),
      idle(worker),
      idle(other),
      Story.follow(lead, worker),
      Story.follow(lead, other),
      Story.follow(worker, lead),
      turn(worker, "build it"),
      turn(other, "test it"),
      Story.deliverFollowNotices(Story.unfollow(lead, worker)),
      Story.runs(lead, ["completed"]),
      Story.advance("30 seconds"),
      Story.deliverFollowNotices(),
      Story.turnStarts(lead, /^(?![^]*worker\))[^]*other\): completed/),
      Story.emit(Provider.turnCompleted(lead)),
      // The worker had no part in that turn.
      Story.deliverFollowNotices(),
      noticed(worker),
    ),
  );

  describe("Stop keeps a thread quiet", () => {
    const child = Thread.ref("child");
    const grandchild = Thread.ref("grandchild");
    const questions = [{ id: "q", header: "Tests", question: "Run them?", options: [] }];
    /** Nothing wakes `threadId`, also later. */
    const quiet = (threadId: ThreadId, runs: Parameters<typeof Story.runs>[1]) => [
      Story.deliverFollowNotices(),
      Story.advance("30 seconds"),
      Story.deliverFollowNotices(),
      Story.runs(threadId, runs),
    ];
    /** The first message after Stop starts with a note about what Stop ended. */
    const goOn = [
      Story.when(Thread.send(lead, "go on")),
      ...Story.turnStarts(lead, /go on/),
      Story.emit(Provider.turnCompleted(lead)),
    ];
    /** The parent runs while its idle child follows the worker. */
    const followingChild = [
      ...idle(worker),
      ...Story.runningTurn(lead, "delegate"),
      Story.when(Thread.delegate(lead, "watch it", { as: child, completionWake: "settled_only" })),
      ...Story.turnStarts(child),
      Story.follow(child, worker),
      Story.emit(Provider.turnCompleted(child)),
    ];

    it.effect.each([
      ["Stop", Thread.stop(lead)],
      ["Stop on one turn", Thread.interrupt(lead, { holdQueue: true })],
      ["an interrupt", Thread.interrupt(lead)],
    ] as const)("until its next turn, after %s", ([, stop]) =>
      story(
        Story.runningTurn(lead, "coordinate"),
        idle(worker),
        Story.follow(lead, worker),
        turn(worker, "build it"),
        Story.when(stop),
        Story.turnInterrupts(lead),
        quiet(lead, ["interrupted"]),
        turn(worker, "test it"),
        quiet(lead, ["interrupted"]),
        Story.following(lead, [worker]),

        goOn,
        Story.deliverFollowNotices(),
        noticed(lead),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["interrupted", "completed", "completed"]),
      ),
    );

    it.effect("until the user resumes it", () =>
      resumable(
        idle(worker),
        Story.runningTurn(lead, "watch"),
        Story.follow(lead, worker),
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        Story.advance("1 second"),
        resume(lead),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("until a workflow that ran out of time sends its next step", () =>
      story(
        idle(lead),
        idle(worker),
        Story.when(Thread.send(lead, "plan it", workflowStep)),
        Story.turnStarts(lead, "plan it"),
        Story.when(Thread.interrupt(lead)),
        Story.turnInterrupts(lead),
        Story.advance("1 second"),
        Story.when(Thread.send(lead, "build it", workflowStep)),
        Story.turnStarts(lead, /build it/),
        Story.follow(lead, worker),
        Story.emit(Provider.turnCompleted(lead)),
        turn(worker, "test it"),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("and a subagent until the user resumes it", () =>
      resumable(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(
          Thread.delegate(lead, "watch it", { as: child, completionWake: "settled_only" }),
        ),
        Story.turnStarts(child),
        Story.follow(child, worker),
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        Story.turnInterrupts(child),
        Story.advance("1 second"),
        resume(child),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        noticed(child),
        Story.turnStarts(lead),
      ),
    );

    it.effect("until its next turn, after Force stop", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "coordinate"),
        Story.follow(lead, worker),
        turn(worker, "build it"),
        Story.advance("1 second"),
        Story.forceStop(lead),
        quiet(lead, ["interrupted"]),
        goOn,
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("also when Force stop only freed its memory", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        Story.advance("1 second"),
        Story.forceStop(lead),
        turn(worker, "build it"),
        quiet(lead, ["completed"]),
      ),
    );

    it.effect("also when Force stop left no turn to settle", () =>
      story(
        Story.runningTurn(lead, "coordinate"),
        idle(worker),
        Story.follow(lead, worker),
        Story.when(Thread.queue(lead, "never mind")),
        Story.when(Thread.cancelQueued(lead)),
        Story.emit(Provider.turnCompleted(lead)),
        Story.advance("1 second"),
        Story.forceStop(lead),
        turn(worker, "build it"),
        quiet(lead, ["completed", "cancelled"]),
      ),
    );

    it.effect("and a subagent whose parent's Force stop left no turn to settle", () =>
      story(
        followingChild,
        Story.when(Thread.queue(lead, "never mind")),
        Story.when(Thread.cancelQueued(lead)),
        Story.emit(Provider.turnCompleted(lead)),
        Story.advance("1 second"),
        Story.forceStop(lead),
        turn(worker, "build it"),
        quiet(child, ["completed"]),
      ),
    );

    it.effect("but not when its provider ended the turn by itself", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "coordinate"),
        Story.follow(lead, worker),
        turn(worker, "build it"),
        Story.advance("1 second"),
        // Such as OpenCode after it reconnects and finds no end for the turn.
        Story.emit(Provider.turnInterrupted(lead)),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect.each([
      ["archived", [Story.when(Thread.archive(lead)), ...unloaded(lead)]],
      ["moved to another environment", [Story.when(Thread.moveAway(lead))]],
    ] as const)("and the subagents of a thread that was %s", ([, leaves]) =>
      story(
        idle(other),
        followingChild,
        Story.emit(Provider.turnCompleted(lead)),
        leaves,
        turn(worker, "build it"),
        quiet(child, ["completed"]),
        Story.when(
          Thread.send(child, "keep watching", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: other,
          }),
        ),
        Story.turnStarts(child, /keep watching/),
        Story.emit(Provider.turnCompleted(child)),
        Story.deliverFollowNotices(),
        noticed(child),
      ),
    );

    it.effect("and the subagents of an archived thread, until it is restored", () =>
      story(
        followingChild,
        Story.emit(Provider.turnCompleted(lead)),
        Story.when(Thread.archive(lead)),
        unloaded(lead),
        turn(worker, "build it"),
        quiet(child, ["completed"]),
        Story.when(Thread.unarchive(lead)),
        Story.deliverFollowNotices(),
        noticed(child),
      ),
    );

    it.effect("but not a subagent whose parent's worktree setup a restart cut off", () =>
      story(
        followingChild,
        Story.emit(Provider.turnCompleted(lead)),
        Story.when(Thread.sendInNewWorktree(lead, "move it")),
        Story.advance("1 second"),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        noticed(child),
      ),
    );

    it.effect("also when it was idle", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        Story.when(Thread.stop(lead)),
        turn(worker, "build it"),
        quiet(lead, ["completed"]),
      ),
    );

    it.effect("also when the provider only confirms the stopped turn afterwards", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        Story.when(Thread.send(lead, "coordinate")),
        Story.call(Provider.startTurn, { threadId: lead }),
        Story.succeed(Provider.startTurn),
        Story.when(Thread.stop(lead)),
        Story.advance("1 second"),
        Story.emit(Provider.turnRunning(lead)),
        Story.turnInterrupts(lead),
        turn(worker, "build it"),
        quiet(lead, ["completed", "interrupted"]),
      ),
    );

    it.effect("and its subagents, until its next turn", () =>
      story(
        followingChild,
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        turn(worker, "build it"),
        quiet(child, ["completed"]),
        goOn,
        Story.deliverFollowNotices(),
        noticed(child),
        Story.turnStarts(lead),
      ),
    );

    it.effect.each([
      ["Stop", Thread.stop(lead)],
      ["Stop on one turn", Thread.interrupt(lead, { holdQueue: true })],
    ] as const)("and a subagent whose notice is being sent, after %s", ([, stop]) =>
      story(
        followingChild,
        turn(worker, "build it"),
        Story.deliverFollowNotices(Story.when(stop)),
        Story.turnInterrupts(lead),
        quiet(child, ["completed"]),
      ),
    );

    it.effect("and a subagent that it interrupted, also when the parent goes on", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(Thread.delegate(lead, "watch it", { as: child })),
        Story.turnStarts(child),
        Story.follow(child, worker),
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        Story.turnInterrupts(child),
        Story.advance("1 second"),
        goOn,
        turn(worker, "build it"),
        quiet(child, ["interrupted"]),
      ),
    );

    it.effect("and a subagent that only starts afterwards", () => {
      const slowStart = Story.make({
        name: "thread-follow-slow-start",
        providers: { codex: { driver: "codex", scriptEnsureThread: true } },
      });
      const started = (threadId: ThreadId) => [
        Story.call(Provider.ensureThread, { threadId }),
        Story.succeed(Provider.ensureThread),
        ...Story.turnStarts(threadId),
      ];
      return slowStart(
        Story.when(Thread.create(worker), Thread.create(lead), Thread.send(lead, "delegate")),
        started(lead),
        Story.when(
          Thread.delegate(lead, "watch it", { as: child, completionWake: "settled_only" }),
        ),
        Story.call(Provider.ensureThread, { threadId: child }),
        Story.when(Thread.stop(lead)),
        Story.call(Provider.interruptTurn, { threadId: lead }),
        Story.advance("1 second"),
        Story.succeed(Provider.ensureThread),
        Story.turnStarts(child),
        Story.follow(child, worker),
        Story.emit(Provider.turnCompleted(child)),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(lead)),
        Story.when(Thread.send(worker, "build it")),
        started(worker),
        Story.emit(Provider.turnCompleted(worker)),
        quiet(child, ["completed"]),
      );
    });

    it.effect("and a subagent that its own background work wakes meanwhile", () =>
      story(
        followingChild,
        Story.follow(lead, worker),
        Story.when(Thread.stop(lead)),
        Story.call(Provider.interruptTurn, { threadId: lead }),
        Story.advance("1 second"),
        Story.when(Thread.queue(child, "work finished", backgroundWork)),
        Story.turnStarts(child, "work finished"),
        Story.emit(Provider.assistantMessage(child, "NOW WATCHING")),
        Story.emit(Provider.turnCompleted(child)),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(lead)),
        // Its result still reaches the parent, but nobody asked for that turn.
        Story.turnStarts(lead, /NOW WATCHING/),
        Story.emit(Provider.turnCompleted(lead)),
        turn(worker, "build it"),
        quiet(child, ["completed", "completed"]),
        Story.runs(lead, ["interrupted", "completed"]),
      ),
    );

    it.effect("also when its usage limit resets", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "watch"),
        Story.follow(lead, worker),
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        Story.advance("1 second"),
        Story.when(Thread.queue(lead, "work finished", backgroundWork)),
        Story.turnStarts(lead, /work finished/),
        Story.emit(
          Provider.turnFailed(lead, {
            message: "Usage limit reached",
            class: "usage_limit",
            code: "usage_limit",
            resetInMs: 60_000,
          }),
        ),
        Story.advance("61 seconds"),
        // What T3 Code sends to go on after the reset.
        Story.when(
          Thread.send(lead, "Continue where you left off.", {
            createdBy: "agent",
            creationSource: "server",
          }),
        ),
        Story.turnStarts(lead),
        Story.emit(Provider.turnCompleted(lead)),
        turn(worker, "build it"),
        quiet(lead, ["interrupted", "failed", "completed"]),
      ),
    );

    it.effect("and a subagent of a subagent that was stopped later", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(
          Thread.delegate(lead, "watch it", { as: child, completionWake: "settled_only" }),
        ),
        Story.turnStarts(child),
        Story.when(
          Thread.delegate(child, "help", { as: grandchild, completionWake: "settled_only" }),
        ),
        Story.turnStarts(grandchild),
        Story.follow(grandchild, worker),
        Story.emit(Provider.turnCompleted(grandchild)),
        Story.emit(Provider.turnCompleted(child)),
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        Story.advance("1 second"),
        turn(grandchild, "keep watching"),
        Story.advance("1 second"),
        Story.when(Thread.stop(child)),
        turn(worker, "build it"),
        quiet(grandchild, ["completed", "completed"]),
      ),
    );

    const parentHears = [...Story.turnStarts(lead), Story.emit(Provider.turnCompleted(lead))];
    it.effect.each([
      ["its parent", lead, parentHears],
      ["its own subagent", grandchild, parentHears],
      ["itself", child, []],
    ] as const)("and a subagent that gets a message from %s meanwhile", ([, sender, reported]) =>
      story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(
          Thread.delegate(lead, "watch it", { as: child, completionWake: "settled_only" }),
        ),
        Story.turnStarts(child),
        Story.when(
          Thread.delegate(child, "help", { as: grandchild, completionWake: "settled_only" }),
        ),
        Story.turnStarts(grandchild),
        Story.emit(Provider.turnCompleted(grandchild)),
        Story.follow(child, worker),
        Story.emit(Provider.turnCompleted(child)),
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        Story.advance("1 second"),
        Story.when(
          Thread.send(child, "one more thing", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: sender,
          }),
        ),
        Story.turnStarts(child, /one more thing/),
        Story.emit(Provider.turnCompleted(child)),
        reported,
        turn(worker, "build it"),
        quiet(child, ["completed", "completed"]),
      ),
    );

    it.effect("and a subagent whose waiting message from its parent runs later", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(Thread.delegate(lead, "watch it", { as: child })),
        Story.turnStarts(child),
        Story.follow(child, worker),
        Story.when(
          Thread.queue(child, "then review it", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: lead,
          }),
        ),
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        Story.turnInterrupts(child),
        Story.advance("1 second"),
        Story.when(Thread.resumeQueue(child)),
        Story.turnStarts(child, /then review it/),
        Story.emit(Provider.turnCompleted(child)),
        turn(worker, "build it"),
        quiet(child, ["interrupted", "completed"]),
      ),
    );

    it.effect("and a subagent that another one starts meanwhile", () => {
      return story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(Thread.delegate(lead, "watch it", { as: child })),
        Story.turnStarts(child),
        Story.when(Thread.stop(lead)),
        Story.call(Provider.interruptTurn, { threadId: lead }),
        Story.advance("1 second"),
        Story.when(Thread.delegate(child, "watch it for me", { as: grandchild })),
        Story.turnStarts(grandchild),
        Story.follow(grandchild, worker),
        Story.emit(Provider.turnCompleted(child)),
        Story.emit(Provider.assistantMessage(grandchild, "WATCHING")),
        Story.emit(Provider.turnCompleted(grandchild)),
        Story.turnStarts(child, /WATCHING/),
        Story.emit(Provider.turnCompleted(child)),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(lead)),
        turn(worker, "build it"),
        quiet(grandchild, ["completed"]),
      );
    });

    it.effect.each([
      ["a person", {}],
      ["another agent", { createdBy: "agent", creationSource: "mcp", senderThreadId: other }],
      [
        "an agent elsewhere",
        {
          createdBy: "agent",
          creationSource: "mcp",
          linkedSender: {
            environmentId: EnvironmentId.make("environment:box"),
            threadId: ThreadId.make("thread:on-the-box"),
            title: "Box",
          },
        },
      ],
      ["a workflow", workflowStep],
      ["a person's schedule", { scheduledTaskId: ScheduledTaskId.make("task:watch") }],
      // A workflow on another machine, or another program that uses this server's tools.
      ["an agent that can't say who it is", { createdBy: "agent", creationSource: "mcp" }],
    ] as const)("but not a subagent that %s asks for something later", ([, sender]) =>
      story(
        idle(other),
        followingChild,
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        Story.advance("1 second"),
        Story.when(Thread.send(child, "keep watching", sender)),
        Story.turnStarts(child, /keep watching/),
        Story.emit(Provider.turnCompleted(child)),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        noticed(child),

        // Stop on the parent again, with nothing left to stop.
        Story.advance("1 second"),
        Story.when(Thread.stop(lead)),
        turn(worker, "test it"),
        quiet(child, ["completed", "completed", "completed"]),
      ),
    );

    describe("and a subagent that is still running", () => {
      const agent = { createdBy: "agent", creationSource: "mcp" } as const;
      const running = [
        ...idle(other),
        ...idle(worker),
        ...Story.runningTurn(lead, "delegate"),
        Story.when(
          Thread.delegate(lead, "watch it", { as: child, completionWake: "settled_only" }),
        ),
        ...Story.turnStarts(child),
        Story.follow(child, worker),
      ];
      const parentStops = [
        // Its subagents go on.
        Story.when(Thread.interrupt(lead)),
        ...Story.turnInterrupts(lead),
        Story.advance("1 second"),
      ];
      const steered = [
        Story.call(Provider.steerTurn, { threadId: child }),
        Story.succeed(Provider.steerTurn),
      ];
      const answered = [
        Story.when(
          Thread.respond(child, "ask", {
            answers: { q: "Yes" },
            createdBy: "user",
            creationSource: "web",
          }),
        ),
        Story.call(Provider.respondToRuntimeRequest),
        Story.succeed(Provider.respondToRuntimeRequest),
      ];

      it.effect.each([
        ["a person steers", [Story.when(Thread.steer(child, "keep watching")), ...steered]],
        [
          "a person steers, even if its provider drops that,",
          [
            Story.when(Thread.steer(child, "keep watching")),
            ...steered,
            Story.emit(Provider.steerUpdated(child, { status: "pending" })),
            Story.emit(Provider.steerUpdated(child, { status: "cancelled" })),
          ],
        ],
        [
          "another agent sends a message",
          [
            Story.when(
              Thread.send(child, "keep watching", {
                ...agent,
                senderThreadId: other,
                deliveryIntent: "auto",
              }),
            ),
            ...steered,
          ],
        ],
        [
          "a person answers",
          [Story.emit(Provider.userInputRequest(child, { id: "ask", questions })), ...answered],
        ],
      ] as const)("but not when %s meanwhile", ([, steps]) =>
        story(
          ...running,
          ...parentStops,
          ...steps,
          Story.emit(Provider.turnCompleted(child)),
          turn(worker, "build it"),
          Story.deliverFollowNotices(),
          noticed(child),
          Story.turnStarts(lead),
        ),
      );

      it.effect.each([
        [
          "its parent steers it",
          [
            ...parentStops,
            Story.when(Thread.steer(child, "check it", { ...agent, senderThreadId: lead })),
            ...steered,
          ],
          [],
        ],
        [
          "a person had steered it before",
          [Story.when(Thread.steer(child, "keep watching")), ...steered, ...parentStops],
          [],
        ],
        [
          "a person takes back a queued message",
          [
            ...parentStops,
            Story.when(Thread.queue(child, "never mind")),
            Story.when(Thread.cancelQueued(child)),
          ],
          ["cancelled"],
        ],
      ] as const)("also when %s", ([, steps, unstarted]) =>
        story(
          ...running,
          ...steps,
          Story.emit(Provider.turnCompleted(child)),
          turn(worker, "build it"),
          quiet(child, ["completed", ...unstarted]),
        ),
      );

      it.effect.each([
        [
          "gets a message from a person",
          [],
          [Story.when(Thread.steer(child, "keep watching")), ...steered],
        ],
        [
          "gets a person's answer",
          [Story.emit(Provider.userInputRequest(child, { id: "ask", questions }))],
          answered,
        ],
      ] as const)("also for its own subagent until it %s", ([, before, reads]) =>
        story(
          ...running,
          Story.when(
            Thread.delegate(child, "help", { as: grandchild, completionWake: "settled_only" }),
          ),
          Story.turnStarts(grandchild),
          Story.follow(grandchild, worker),
          Story.emit(Provider.turnCompleted(grandchild)),
          ...parentStops,
          turn(worker, "build it"),
          ...before,
          quiet(grandchild, ["completed"]),
          ...reads,
          Story.deliverFollowNotices(),
          noticed(grandchild),
          // Its result joins the child's turn.
          ...steered,
        ),
      );
    });

    it.effect("also when it gets an answer while it is stopping", () =>
      story(
        Story.runningTurn(lead, "coordinate"),
        idle(worker),
        Story.follow(lead, worker),
        Story.emit(Provider.userInputRequest(lead, { id: "ask", questions })),
        Story.when(Thread.stop(lead)),
        Story.call(Provider.interruptTurn, { threadId: lead }),
        Story.advance("1 second"),
        Story.when(
          Thread.respond(lead, "ask", {
            answers: { q: "Yes" },
            createdBy: "user",
            creationSource: "web",
          }),
        ),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(lead)),
        Story.call(Provider.respondToRuntimeRequest),
        Story.succeed(Provider.respondToRuntimeRequest),
        turn(worker, "build it"),
        quiet(lead, ["interrupted"]),
      ),
    );

    describe("and a subagent whose question its parent answers meanwhile", () => {
      const asks = (responseMode: "live" | "message") => [
        ...followingChild,
        Story.when(Thread.stop(lead)),
        ...Story.turnInterrupts(lead),
        Story.advance("1 second"),
        Story.when(
          Thread.send(child, "check it", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: lead,
          }),
        ),
        ...Story.turnStarts(child, /check it/),
        Story.emit(Provider.userInputRequest(child, { id: "ask", responseMode, questions })),
      ];
      const answer = Thread.respond(child, "ask", {
        answers: { q: "Yes" },
        createdBy: "agent",
        creationSource: "mcp",
      });

      it.effect("while the turn waits for it", () =>
        story(
          asks("live"),
          Story.when(answer),
          Story.call(Provider.respondToRuntimeRequest),
          Story.succeed(Provider.respondToRuntimeRequest),
          Story.emit(Provider.turnCompleted(child)),
          parentHears,
          turn(worker, "build it"),
          quiet(child, ["completed", "completed"]),
        ),
      );

      it.effect("after the turn", () =>
        story(
          asks("message"),
          Story.emit(Provider.turnCompleted(child)),
          parentHears,
          Story.when(answer),
          Story.turnStarts(child, /Yes/),
          Story.emit(Provider.turnCompleted(child)),
          parentHears,
          turn(worker, "build it"),
          quiet(child, ["completed", "completed", "completed"]),
        ),
      );
    });

    it.effect("and a subagent that a prompt from an agent's schedule wakes meanwhile", () =>
      story(
        followingChild,
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        Story.advance("1 second"),
        Story.when(
          Thread.send(child, "check it", {
            createdBy: "agent",
            creationSource: "mcp",
            scheduledTaskId: ScheduledTaskId.make("task:check"),
          }),
        ),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(child)),
        turn(worker, "build it"),
        quiet(child, ["completed", "completed"]),
      ),
    );

    it.effect("and a subagent that a scheduled task woke before Stop was pressed again", () =>
      story(
        followingChild,
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        Story.advance("1 second"),
        Story.when(
          Thread.send(child, "check it", { scheduledTaskId: ScheduledTaskId.make("task:check") }),
        ),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(child)),
        Story.advance("1 second"),
        Story.when(Thread.stop(lead)),
        turn(worker, "build it"),
        quiet(child, ["completed", "completed"]),
      ),
    );

    it.effect("but not a subagent that a fork of it asks for something later", () => {
      const fork = Thread.ref("fork");
      return story(
        followingChild,
        Story.when(Thread.fork(child, fork)),
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        Story.advance("1 second"),
        Story.when(
          Thread.send(child, "keep watching", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: fork,
          }),
        ),
        Story.turnStarts(child, /keep watching/),
        Story.emit(Provider.turnCompleted(child)),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        noticed(child),
        Story.turnStarts(lead),
      );
    });

    it.effect("but not a fork of it", () => {
      const fork = Thread.ref("fork");
      return story(
        idle(worker),
        idle(lead),
        Story.when(Thread.fork(lead, fork)),
        Story.follow(fork, worker),
        Story.when(Thread.stop(lead)),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.call(Provider.forkThread, { threadId: fork }),
        Story.succeed(Provider.forkThread),
        noticed(fork),
      );
    });

    it.effect("but not a subagent whose queue a person lets go", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(Thread.delegate(lead, "review it", { as: child })),
        Story.turnStarts(child),
        Story.when(Thread.queue(child, "watch it")),
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        Story.turnInterrupts(child),
        Story.advance("1 second"),
        Story.when(Thread.resumeQueue(child)),
        Story.turnStarts(child, "watch it"),
        Story.follow(child, worker),
        Story.emit(Provider.turnCompleted(child)),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        noticed(child),
        Story.turnStarts(lead),
      ),
    );
  });

  describe("settling a thread by hand", () => {
    it.effect("keeps it quiet until its next turn", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        turn(worker, "build it"),
        Story.when(Thread.settle(lead)),
        unloaded(lead),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed"]),
        turn(lead, "go on"),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("keeps it quiet until someone reopens it", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        turn(worker, "build it"),
        Story.when(Thread.settle(lead)),
        unloaded(lead),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed"]),
        Story.when(Thread.unsettle(lead)),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("doesn't count once the thread went on and settled on its own", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        Story.when(Thread.settle(lead)),
        unloaded(lead),
        turn(lead, "go on"),
        Story.advance("1 second"),
        Story.when(Thread.autoSettle(lead)),
        unloaded(lead),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("keeps its subagents from reopening it", () => {
      const child = Thread.ref("child");
      return story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(
          Thread.delegate(lead, "watch it", { as: child, completionWake: "settled_only" }),
        ),
        Story.turnStarts(child),
        Story.follow(child, worker),
        Story.emit(Provider.turnCompleted(child)),
        Story.emit(Provider.turnCompleted(lead)),
        Story.when(Thread.settle(lead)),
        unloaded(lead),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.runs(child, ["completed"]),
      );
    });
  });

  it.effect("a stopped or failed turn counts as finished", () =>
    story(
      idle(lead),
      Story.runningTurn(worker, "build it"),
      Story.runningTurn(other, "test it"),
      Story.follow(lead, worker),
      Story.follow(lead, other),
      Story.when(Thread.stop(worker)),
      Story.turnInterrupts(worker),
      Story.advance("1 second"),
      Story.emit(Provider.turnFailed(other, { message: "Out of memory", class: "unknown" })),
      Story.deliverFollowNotices(),
      Story.turnStarts(lead, /worker\): interrupted\n.*other\): failed/),
      Story.emit(Provider.turnCompleted(lead)),
    ),
  );

  it.effect("a turn that was rolled back is no news", () =>
    story(
      Story.runningTurn(lead, "coordinate"),
      idle(worker),
      Story.follow(lead, worker),
      turn(worker, "build it"),
      Story.when(Thread.rollback(worker, 1, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: worker }),
      Story.succeed(Provider.rollbackThread),
      Story.emit(Provider.turnCompleted(lead)),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed"]),
    ),
  );

  it.effect("compacting an idle thread is no turn", () =>
    story(
      idle(lead),
      idle(worker),
      Story.follow(lead, worker),
      Story.when(Thread.send(worker, "compact", { idleCompaction: "onReturn" })),
      Story.turnStarts(worker, "compact"),
      Story.emit(Provider.turnCompleted(worker)),
      Story.deliverFollowNotices(),
      Story.runs(worker, ["completed", "completed"]),
      Story.runs(lead, ["completed"]),
    ),
  );

  it.effect("tells the follower about an archived thread's last turn, then stops", () =>
    story(
      idle(lead),
      idle(worker),
      Story.follow(lead, worker),
      turn(worker, "build it"),
      Story.when(Thread.archive(worker)),
      unloaded(worker),
      Story.deliverFollowNotices(),
      noticed(lead),
      Story.deliverFollowNotices(),
      Story.following(lead, []),
      Story.follow(lead, worker, "target_unavailable"),
    ),
  );

  it.effect("restoring an archived thread doesn't bring its followers back", () =>
    story(
      Story.runningTurn(lead, "coordinate"),
      idle(worker),
      Story.follow(lead, worker),
      turn(worker, "build it"),
      Story.when(Thread.archive(worker)),
      unloaded(worker),
      Story.deliverFollowNotices(),
      Story.when(Thread.unarchive(worker)),
      Story.following(lead, []),
      turn(worker, "test it"),
      Story.emit(Provider.turnCompleted(lead)),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed"]),
    ),
  );

  it.effect("a notice being sent leaves out a thread deleted meanwhile", () =>
    story(
      idle(lead),
      idle(worker),
      Story.follow(lead, worker),
      turn(worker, "build it"),
      Story.deliverFollowNotices(Story.when(Thread.delete(worker))),
      unloaded(worker),
      Story.runs(lead, ["completed"]),
    ),
  );

  it.effect("drops a deleted thread without telling the follower", () =>
    story(
      idle(lead),
      idle(worker),
      Story.follow(lead, worker),
      turn(worker, "build it"),
      Story.when(Thread.delete(worker)),
      unloaded(worker),
      Story.deliverFollowNotices(),
      Story.following(lead, []),
      Story.runs(lead, ["completed"]),
    ),
  );

  it.effect.each([
    ["right away", []],
    ["later", [Story.deliverFollowNotices(), Story.following(lead, [])]],
  ] as const)("never wakes a follower that was archived and restored %s", ([, meanwhile]) =>
    story(
      idle(lead),
      idle(worker),
      Story.follow(lead, worker),
      turn(worker, "build it"),
      Story.when(Thread.archive(lead)),
      unloaded(lead),
      meanwhile,
      Story.when(Thread.unarchive(lead)),
      Story.deliverFollowNotices(),
      Story.following(lead, []),
      Story.runs(lead, ["completed"]),
    ),
  );

  it.effect("a follower that settled on its own is woken", () =>
    story(
      idle(lead),
      idle(worker),
      Story.follow(lead, worker),
      Story.follow(worker, lead),
      Story.when(Thread.autoSettle(lead)),
      unloaded(lead),
      Story.when(Thread.autoSettle(worker)),
      unloaded(worker),
      turn(worker, "build it"),
      Story.deliverFollowNotices(),
      noticed(lead),
    ),
  );

  it.effect("a follower without a worktree to run in isn't told yet", () =>
    story(
      idle(lead),
      idle(worker),
      Story.follow(lead, worker),
      Story.when(Thread.sendInNewWorktree(lead, "move it")),
      Story.when(Thread.failWorktreeSetup(lead)),
      turn(worker, "build it"),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed", "failed"]),
    ),
  );

  it.effect("sends one notice when the reply to sending it is lost", () =>
    story(
      idle(lead),
      idle(worker),
      Story.follow(lead, worker),
      turn(worker, "build it"),
      Story.loseReply(/^server:follow-notice:/),
      Story.deliverFollowNotices(),
      Story.deliverFollowNotices(),
      noticed(lead),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["completed", "completed"]),
      Story.projection(lead, (p) => {
        assert.lengthOf(
          p.messages.filter((message) => message.notification !== undefined),
          1,
        );
      }),
    ),
  );

  describe("a follower that hit its usage limit", () => {
    const hitsLimit = (resetInMs?: number, promptDropped?: true) =>
      Story.emit(
        Provider.turnFailed(lead, {
          message: "Usage limit reached",
          class: "usage_limit",
          code: "usage_limit",
          ...(resetInMs === undefined ? {} : { resetInMs }),
          ...(promptDropped === undefined ? {} : { promptDropped }),
        }),
      );
    const limitedAt = (promptDropped?: true) => [
      ...idle(worker),
      ...Story.runningTurn(lead, "coordinate"),
      Story.follow(lead, worker),
      hitsLimit(60_000, promptDropped),
      ...turn(worker, "build it"),
    ];
    const limited = limitedAt();
    const switched = [
      Story.when(
        Thread.switchProvider(lead, {
          instanceId: ProviderInstanceId.make("claude"),
          model: "claude-opus-5-6",
        }),
      ),
      Story.advance("1 second"),
      Story.deliverFollowNotices(),
      Story.call(Provider.unloadThread, { threadId: lead }),
      Story.succeed(Provider.unloadThread),
    ];

    it.effect("hears once it went on, not when the limit resets", () =>
      story(
        limited,
        Story.advance("61 seconds"),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["failed"]),
        turn(lead, "carry on"),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("isn't told before T3 Code tries again to resume it", () =>
      story(
        limited,
        Story.when(Thread.resumeAfterLimit(lead)),
        Story.advance("61 seconds"),
        // The provider still refuses, and doesn't say until when.
        Story.when(
          Thread.send(lead, "Continue where you left off.", {
            createdBy: "agent",
            creationSource: "server",
          }),
        ),
        Story.turnStarts(lead),
        hitsLimit(),
        Story.advance("1 second"),
        Story.deliverFollowNotices(),
        Story.advance("1 hour"),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["failed", "failed"]),
      ),
    );

    it.effect("hears when its turn failed for another reason in the end", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "coordinate"),
        Story.follow(lead, worker),
        turn(worker, "build it"),
        Story.when(Thread.restart(lead, "review it")),
        Story.call(Provider.interruptTurn, { threadId: lead }),
        Story.emit(
          Provider.noWait(
            Provider.turnFailed(lead, {
              message: "Usage limit reached",
              class: "usage_limit",
              code: "usage_limit",
            }),
          ),
        ),
        Story.succeed(Provider.interruptTurn),
        Story.turnStarts(lead, /review it$/),
        Story.advance("1 second"),
        Story.emit(Provider.turnFailed(lead, { message: "Out of memory", class: "unknown" })),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, /Threads you follow finished a turn:/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.runs(lead, ["failed", "completed"]),
      ),
    );

    it.effect("hears at once after it switched to another provider", () =>
      switchable(
        limited,
        Story.when(Thread.resumeAfterLimit(lead)),
        switched,
        Story.turnStarts(lead, /Threads you follow finished a turn:/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.runs(lead, ["failed", "completed"]),
      ),
    );

    it.effect("but not while the first provider never read what somebody asked", () =>
      switchable(
        limitedAt(true),
        switched,
        Story.runs(lead, ["failed"]),
        Story.when(Thread.continue(lead)),
        Story.turnStarts(lead, /coordinate$/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );
  });

  describe("a follower whose workspace is missing", () => {
    const inWorkspace = Effect.fn("inWorkspace")(
      function* <E, R>(steps: (cwd: string) => Effect.Effect<void, E, R>) {
        const fs = yield* FileSystem.FileSystem;
        yield* steps(yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-follow-" }));
      },
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );

    it.effect("hears once someone resumed the request that failed on it", () =>
      inWorkspace((cwd) =>
        story(
          idle(worker),
          Story.when(Thread.create(lead, { worktreePath: `${cwd}/removed` })),
          Story.follow(lead, worker),
          Story.when(Thread.send(lead, "review it")),
          turn(worker, "build it"),
          Story.advance("30 seconds"),
          Story.deliverFollowNotices(),
          Story.when(Thread.updateMetadata(lead, { worktreePath: cwd })),
          Story.advance("30 seconds"),
          Story.deliverFollowNotices(),
          Story.runs(lead, ["failed"]),
          Story.when(Thread.continue(lead)),
          Story.turnStarts(lead, /review it$/),
          Story.emit(Provider.turnCompleted(lead)),
          Story.deliverFollowNotices(),
          noticed(lead),
        ),
      ),
    );

    it.effect("can still resume a request sent at the same moment as a notice", () =>
      inWorkspace((cwd) =>
        story(
          idle(worker),
          Story.when(Thread.create(lead, { worktreePath: `${cwd}/removed` })),
          Story.follow(lead, worker),
          turn(worker, "build it"),
          Story.deliverFollowNotices(Story.when(Thread.send(lead, "review it"))),
          Story.when(Thread.updateMetadata(lead, { worktreePath: cwd })),
          Story.when(Thread.continue(lead)),
          Story.turnStarts(lead, /review it$/),
          Story.runs(lead, ["failed", "running"]),
        ),
      ),
    );
  });

  describe("a follower whose turn ended without a Stop", () => {
    const resumed = [
      Story.advance("1 second"),
      ...turn(worker, "build it"),
      Story.deliverFollowNotices(),
      Story.advance("30 seconds"),
      Story.deliverFollowNotices(),
      Story.runs(lead, ["interrupted"]),
      Story.when(Thread.continue(lead)),
      ...Story.turnStarts(lead, /review it$/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.deliverFollowNotices(),
      ...noticed(lead),
    ];

    it.effect("hears once someone resumed the request that its provider never read", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "review it"),
        Story.follow(lead, worker),
        Story.emit(Provider.turnInterrupted(lead, { promptDropped: true })),
        resumed,
      ),
    );

    it.effect("also when the provider only read what that request replaced", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "look at it"),
        Story.follow(lead, worker),
        Story.when(Thread.restart(lead, "review it")),
        Story.turnInterrupts(lead),
        Story.turnStarts(lead, /review it$/),
        Story.emit(Provider.turnInterrupted(lead, { promptDropped: true })),
        resumed,
      ),
    );

    it.effect("also when the turn still owes a result as data", () =>
      resumable(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        Story.when(Thread.send(lead, "review it", { outputSchema: { type: "object" } })),
        Story.turnStarts(lead, /review it/),
        Story.emit(Provider.turnInterrupted(lead)),
        Story.advance("1 second"),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "interrupted"]),
        resume(lead),
        Story.projection(lead, (p) =>
          assert.deepEqual(p.runs.at(-1)?.outputSchema, { type: "object" }),
        ),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("also when T3 Code sent what the provider never read", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        Story.when(Thread.queue(lead, "work finished", backgroundWork)),
        Story.turnStarts(lead, /work finished/),
        Story.emit(Provider.turnInterrupted(lead, { promptDropped: true })),
        Story.advance("1 second"),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "interrupted"]),
        Story.when(Thread.continue(lead)),
        Story.turnStarts(lead, /work finished/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("also when a schedule's own session can go on", () =>
      resumable(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        Story.when(Thread.send(lead, "check the branches", daily)),
        Story.turnStarts(lead, /check the branches/),
        Story.when(Thread.restart(lead, "only the old ones")),
        Story.turnInterrupts(lead),
        Story.turnStarts(lead, /only the old ones$/),
        Story.emit(Provider.turnInterrupted(lead)),
        Story.advance("1 second"),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "interrupted"]),
        resume(lead),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("hears at once in a session that a schedule only sent something to", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        Story.when(Thread.send(lead, "review it", { freshContext: true })),
        Story.turnStarts(lead, "review it"),
        Story.when(
          Thread.steer(lead, "check the branches", { scheduledTaskId: daily.scheduledTaskId }),
        ),
        Story.call(Provider.steerTurn, { threadId: lead }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnInterrupted(lead)),
        Story.advance("1 second"),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("hears at once in a conversation that a schedule started", () =>
      story(
        idle(worker),
        Story.when(Thread.create(lead)),
        Story.when(Thread.send(lead, "review it", { scheduledTaskId: daily.scheduledTaskId })),
        Story.turnStarts(lead, /review it/),
        Story.follow(lead, worker),
        Story.emit(Provider.turnInterrupted(lead)),
        Story.advance("1 second"),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("hears at once when the provider had read the request", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "review it"),
        Story.follow(lead, worker),
        Story.emit(Provider.turnInterrupted(lead)),
        Story.advance("1 second"),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );
  });

  it.effect("a notice continues the conversation, not a schedule's own session", () =>
    story(
      idle(lead),
      idle(worker),
      Story.follow(lead, worker),
      Story.when(Thread.send(lead, "check the branches", daily)),
      Story.turnStarts(lead, /check the branches/),
      Story.emit(Provider.turnCompleted(lead)),
      turn(worker, "build it"),
      Story.deliverFollowNotices(),
      Story.turnStarts(lead, /Threads you follow finished a turn:/),
      Story.projection(lead, ({ runs }) => {
        assert.notEqual(runs[1]?.providerThreadId, runs[0]?.providerThreadId);
        assert.equal(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
      }),
    ),
  );

  describe("a notice that its provider refuses", () => {
    /** T3 Code puts what the provider missed before it. */
    const AGAIN = /Threads you follow finished a turn:/;
    const refused = (error: ReturnType<typeof Provider.startError>) => [
      ...idle(lead),
      ...idle(worker),
      Story.follow(lead, worker),
      ...turn(worker, "build it"),
      Story.deliverFollowNotices(),
      Story.call(Provider.startTurn, { threadId: lead, text: NOTICE }),
      Story.fail(Provider.startTurn, error),
    ];

    /** The provider starts a turn, then ends it without keeping its message. */
    const dropped = (text: typeof AGAIN) => [
      ...Story.turnStarts(lead, text),
      Story.emit(Provider.turnInterrupted(lead, { promptDropped: true })),
      Story.advance("1 second"),
    ];

    it.effect("is sent once more", () =>
      story(
        refused(Provider.startError("Rejected", { refusedBeforePrompt: true })),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, AGAIN),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "failed", "completed"]),
      ),
    );

    it.effect("is sent once more in a thread that only a schedule started", () =>
      story(
        idle(worker),
        Story.when(Thread.create(lead)),
        Story.when(Thread.send(lead, "check the branches", { ...daily, freshContext: false })),
        Story.turnStarts(lead, /check the branches/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.follow(lead, worker),
        Story.when(Thread.send(lead, "check the branches", daily)),
        Story.turnStarts(lead, /check the branches/),
        Story.emit(Provider.turnCompleted(lead)),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        dropped(AGAIN),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, AGAIN),
        Story.emit(Provider.turnCompleted(lead)),
        Story.runs(lead, ["completed", "completed", "interrupted", "completed"]),
      ),
    );

    it.effect("isn't sent a third time", () =>
      story(
        refused(Provider.startError("Rejected", { refusedBeforePrompt: true })),
        Story.advance("1 second"),
        Story.deliverFollowNotices(),
        Story.call(Provider.startTurn, { threadId: lead, text: AGAIN }),
        Story.fail(Provider.startTurn, Provider.startError("Rejected")),
        Story.deliverFollowNotices(),
        Story.advance("30 seconds"),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "failed", "failed"]),
      ),
    );

    it.effect("isn't sent again when the agent fails after reading it", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, NOTICE),
        Story.emit(Provider.turnFailed(lead, { message: "Out of memory", class: "unknown" })),
        Story.deliverFollowNotices(),
        Story.advance("30 seconds"),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "failed"]),
      ),
    );

    const droppedOnce = [
      ...idle(lead),
      ...idle(worker),
      Story.follow(lead, worker),
      ...turn(worker, "build it"),
      Story.deliverFollowNotices(),
      ...dropped(AGAIN),
    ];

    it.effect("is sent once more when the turn ends without it", () =>
      story(
        droppedOnce,
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, AGAIN),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "interrupted", "completed"]),
      ),
    );

    it.effect("isn't sent again once someone resumed its turn", () =>
      story(
        droppedOnce,
        Story.when(Thread.continue(lead)),
        // This one doesn't arrive either.
        dropped(AGAIN),
        Story.when(Thread.continue(lead)),
        Story.turnStarts(lead, AGAIN),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.advance("30 seconds"),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "interrupted", "interrupted", "completed"]),
      ),
    );

    it.effect("is sent once more when someone restarted its turn with another message", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, NOTICE),
        Story.when(Thread.restart(lead, "review it")),
        Story.call(Provider.interruptTurn, { threadId: lead }),
        Story.emit(Provider.turnInterrupted(lead, { promptDropped: true })),
        Story.succeed(Provider.interruptTurn),
        Story.turnStarts(lead, /review it$/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, AGAIN),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "completed", "completed"]),
      ),
    );

    it.effect("isn't sent again when someone restarted its turn after the agent read it", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, NOTICE),
        Story.when(Thread.restart(lead, "review it")),
        Story.turnInterrupts(lead),
        Story.turnStarts(lead, /review it$/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "completed"]),
      ),
    );

    it.effect("is sent once more when someone resumed the message that replaced it", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, NOTICE),
        Story.when(Thread.restart(lead, "review it")),
        Story.call(Provider.interruptTurn, { threadId: lead }),
        Story.emit(Provider.turnInterrupted(lead, { promptDropped: true })),
        Story.succeed(Provider.interruptTurn),
        Story.turnStarts(lead, /review it$/),
        Story.emit(Provider.turnInterrupted(lead, { promptDropped: true })),
        Story.advance("1 second"),
        Story.when(Thread.continue(lead)),
        Story.turnStarts(lead, /review it$/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, AGAIN),
        Story.emit(Provider.turnCompleted(lead)),
        Story.runs(lead, ["completed", "interrupted", "completed", "completed"]),
      ),
    );

    it.effect("is sent once more when Stop kept the provider from reading it", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.call(Provider.startTurn, { threadId: lead, text: NOTICE }),
        Story.succeed(Provider.startTurn),
        Story.when(Thread.stop(lead)),
        Story.emit(Provider.turnRunning(lead)),
        Story.call(Provider.interruptTurn, { threadId: lead }),
        // The provider hasn't said yet whether it kept the message.
        Story.deliverFollowNotices(),
        Story.emit(Provider.turnInterrupted(lead, { promptDropped: true })),
        Story.succeed(Provider.interruptTurn),
        Story.advance("1 second"),
        Story.when(Thread.send(lead, "review it")),
        Story.turnStarts(lead, /review it$/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, AGAIN),
        Story.emit(Provider.turnCompleted(lead)),
        Story.runs(lead, ["completed", "interrupted", "completed", "completed"]),
      ),
    );

    it.effect("is still sent after a turn about something else", () =>
      story(
        droppedOnce,
        Story.when(Thread.send(lead, "review it")),
        Story.turnStarts(lead, /review it$/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, AGAIN),
        Story.emit(Provider.turnCompleted(lead)),
        Story.runs(lead, ["completed", "interrupted", "completed", "completed"]),
      ),
    );
  });

  describe("a server restart", () => {
    /** The restart comes before the provider accepts the notice. */
    const cutOff = [
      Story.advance("1 second"),
      Story.deliverFollowNotices(),
      Story.call(Provider.startTurn, { threadId: lead, text: NOTICE }),
      Story.reconcile("startup", { abortInFlightCalls: true }),
    ];
    const followedLead = [
      ...idle(lead),
      ...idle(worker),
      ...idle(other),
      Story.follow(lead, worker),
      Story.follow(other, lead),
    ];

    it.effect("doesn't lose a notice that the agent never got", () =>
      story(
        followedLead,
        turn(worker, "build it"),
        cutOff,
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, /worker\): completed\nRead one/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.runs(lead, ["completed", "cancelled", "completed"]),
        // Its followers hear of that turn like of any other.
        Story.deliverFollowNotices(),
        noticed(other),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "cancelled", "completed"]),
      ),
    );

    it.effect("doesn't send a notice again and again", () =>
      story(
        followedLead,
        turn(worker, "build it"),
        cutOff,
        cutOff,
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "cancelled", "cancelled"]),
        turn(worker, "test it"),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    const questions = [{ id: "q", header: "Tests", question: "Run them?", options: [] }];
    it.effect("doesn't wait for an answer that the turn didn't wait for either", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "review it"),
        Story.follow(lead, worker),
        Story.emit(
          Provider.userInputRequest(lead, { id: "ask", responseMode: "message", questions }),
        ),
        Story.emit(Provider.turnCompleted(lead)),
        Story.reconcile("startup"),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("doesn't wait for an answer once someone dismissed the question", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "review it"),
        Story.follow(lead, worker),
        Story.emit(Provider.userInputRequest(lead, { id: "ask", questions })),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["cancelled"]),
        Story.when(Thread.dismissQuestion(lead, "ask")),
        Story.advance("30 seconds"),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("doesn't wait for an answer once the thread went on without it", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "review it"),
        Story.follow(lead, worker),
        Story.emit(Provider.userInputRequest(lead, { id: "ask", questions })),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["cancelled"]),
        Story.when(Thread.send(lead, "just merge it")),
        Story.turnStarts(lead, /just merge it/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.projection(lead, ({ runtimeRequests }) => {
          assert.deepStrictEqual(
            runtimeRequests.map((request) => request.status),
            ["pending"],
          );
        }),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("leaves a thread alone that waits for an answer since then", () => {
      const child = Thread.ref("child");
      return story(
        idle(worker),
        Story.runningTurn(lead, "delegate"),
        Story.when(Thread.delegate(lead, "review it", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(lead)),
        Story.follow(child, worker),
        Story.emit(Provider.userInputRequest(child, { id: "ask", questions })),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.advance("30 seconds"),
        Story.deliverFollowNotices(),
        Story.runs(child, ["cancelled"]),
        Story.runs(lead, ["completed"]),
        Story.when(
          Thread.respond(child, "ask", {
            answers: { q: "Yes" },
            createdBy: "user",
            creationSource: "web",
          }),
        ),
        Story.turnStarts(child, /Yes/),
        Story.emit(Provider.assistantMessage(child, "REVIEWED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(lead, /REVIEWED/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        noticed(child),
        Story.turnStarts(lead),
      );
    });

    it.effect("isn't a finished turn when the turn continues", () =>
      story(
        idle(lead),
        Story.runningTurn(worker, "build it"),
        Story.follow(lead, worker),
        Story.reconcile("startup"),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed"]),
        Story.turnStarts(worker),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed"]),
        Story.emit(Provider.turnCompleted(worker)),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, /worker\): completed\nRead one/),
        Story.emit(Provider.turnCompleted(lead)),
      ),
    );

    it.effect("holds back an earlier turn until the interrupted one ends", () =>
      story(
        idle(lead),
        idle(worker),
        Story.follow(lead, worker),
        turn(worker, "plan it"),
        Story.when(Thread.send(worker, "build it")),
        Story.turnStarts(worker, "build it"),
        Story.reconcile("startup"),
        Story.deliverFollowNotices(),
        Story.turnStarts(worker),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed"]),
        Story.emit(Provider.turnCompleted(worker)),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, /worker\): completed\nRead one/),
        Story.emit(Provider.turnCompleted(lead)),
      ),
    );

    it.effect("isn't told when the turn ended before notices are checked", () =>
      story(
        idle(lead),
        Story.runningTurn(worker, "build it"),
        Story.follow(lead, worker),
        Story.reconcile("startup"),
        Story.turnStarts(worker),
        Story.emit(Provider.turnCompleted(worker)),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, /worker\): completed\nRead one/),
        Story.emit(Provider.turnCompleted(lead)),
      ),
    );

    const timedOut = {
      message: "The provider timed out.",
      class: "transport_error",
      promptDropped: true,
    } as const;
    it.effect("isn't a finished turn while a failed continuation is tried again", () =>
      story(
        idle(lead),
        Story.runningTurn(worker, "build it"),
        Story.follow(lead, worker),
        Story.reconcile("startup"),
        Story.turnStarts(worker),
        Story.emit(Provider.turnFailed(worker, timedOut)),
        Story.runs(worker, ["cancelled", "failed"]),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed"]),
        Story.advance("61 seconds"),
        Story.turnStarts(worker),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed"]),
        Story.emit(Provider.turnCompleted(worker)),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, /worker\): completed\nRead one/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed", "completed"]),
      ),
    );

    it.effect("is one when its continuation fails for good", () =>
      story(
        idle(lead),
        Story.runningTurn(worker, "build it"),
        Story.follow(lead, worker),
        Story.reconcile("startup"),
        Story.turnStarts(worker),
        Story.emit(Provider.turnFailed(worker, { ...timedOut, class: "validation_error" })),
        // A retry is stored a moment after the failure, so at first there could still be one.
        Story.deliverFollowNotices(),
        Story.runs(lead, ["completed"]),
        Story.advance("30 seconds"),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, /worker\): failed\nRead one/),
        Story.emit(Provider.turnCompleted(lead)),
      ),
    );

    it.effect("continues the follower's own turn before a notice", () =>
      story(
        idle(worker),
        Story.runningTurn(lead, "review it"),
        Story.follow(lead, worker),
        Story.reconcile("startup"),
        Story.turnStarts(lead),
        Story.emit(Provider.turnFailed(lead, timedOut)),
        turn(worker, "build it"),
        Story.deliverFollowNotices(),
        Story.runs(lead, ["cancelled", "failed"]),
        Story.advance("61 seconds"),
        Story.turnStarts(lead, /^(?!Threads you follow)/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.deliverFollowNotices(),
        noticed(lead),
      ),
    );

    it.effect("is one when nothing continues it", () =>
      Story.make({ name: "thread-follow-no-continue", continueThreadsAfterServerUpdate: false })(
        idle(lead),
        Story.runningTurn(worker, "build it"),
        Story.follow(lead, worker),
        Story.reconcile("startup"),
        Story.deliverFollowNotices(),
        Story.turnStarts(lead, /worker\): cancelled/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.following(lead, [worker]),
      ),
    );
  });
});
