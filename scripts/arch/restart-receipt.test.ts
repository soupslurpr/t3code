// @effect-diagnostics nodeBuiltinImport:off - Exercise the exact SQLite projections on disposable databases.
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import { activeRunFixture, handoff, recordProviderOutput } from "./restartTestkit.ts";
import { readRestartReceipt } from "./restart-receipt.ts";
import { verifyRestartContinuation } from "./restart-continuation.ts";

const endedAt = "2030-01-01T00:02:00.000Z";
function retireSource(
  db: NodeSqlite.DatabaseSync,
  status: "completed" | "cancelled" | "failed" | "interrupted" = "cancelled",
) {
  db.prepare(
    "UPDATE orchestration_v2_projection_runs SET status=?, completed_at=? WHERE run_id='active-run'",
  ).run(status, endedAt);
  db.prepare(
    "UPDATE orchestration_v2_projection_provider_turns SET status=? WHERE provider_turn_id='active-turn'",
  ).run(status);
}

function recordRun(
  db: NodeSqlite.DatabaseSync,
  id: string,
  options: {
    parent?: string;
    thread?: string;
    status?: string;
    turn?: string;
    completedAt?: string;
    ordinal?: number;
  } = {},
) {
  const {
    parent,
    thread = "same-thread",
    status = "running",
    turn,
    completedAt,
    ordinal = 2,
  } = options;
  const messageId = parent ? `message:restart-continuation:${parent}` : `input:${id}`;
  const attempt = `attempt:${id}`;
  const startedAt = completedAt ?? "2030-01-01T00:03:00.000Z";
  db.prepare(
    "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, 'root-provider-thread', ?, ?, ?)",
  ).run(
    id,
    thread,
    ordinal,
    status,
    completedAt ?? null,
    JSON.stringify({
      userMessageId: messageId,
      startedAt: status === "queued" ? null : startedAt,
      activeAttemptId: attempt,
      restartContinuationOfRunId: parent,
    }),
  );
  db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, 'user', ?)").run(
    messageId,
    thread,
    id,
    JSON.stringify(
      parent
        ? {
            createdBy: "agent",
            creationSource: "server",
            notification: { source: { kind: "system" } },
          }
        : { createdBy: "user", creationSource: "client" },
    ),
  );
  db.prepare("INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?)").run(
    attempt,
    id,
    thread,
  );
  if (turn !== undefined) {
    db.prepare(
      "INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id,provider_thread_id,run_attempt_id,thread_id,status,ordinal,started_at) VALUES (?, 'root-provider-thread', ?, ?, ?, 1, ?)",
    ).run(`turn:${id}`, attempt, thread, turn, turn === "pending" ? null : startedAt);
  }
}

it("rejects a provisional provider turn at scheduling, worker recheck and original settlement", () => {
  using fixture = activeRunFixture();
  const plan = handoff(fixture);
  fixture.database.exec("DELETE FROM orchestration_v2_projection_turn_items");
  assert.throws(() => handoff(fixture), "provider execution");
  assert.throws(() => verifyRestartContinuation(plan, fixture.policyPath), "provider execution");
  retireSource(fixture.database, "failed");
  assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  recordRun(fixture.database, "replacement", { parent: "active-run", turn: "completed" });
  recordProviderOutput(fixture.database, "replacement", "turn:replacement");
  assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
});

it.each(["continued", "superseded"] as const)(
  "keeps a provisional %s provider turn pending through a pre-prompt failure",
  (disposition) => {
    using fixture = activeRunFixture();
    const plan = handoff(fixture);
    const db = fixture.database;
    retireSource(db);
    recordRun(db, "provisional", {
      ...(disposition === "continued" ? { parent: "active-run" } : {}),
      turn: "running",
    });
    assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
    db.exec(`UPDATE orchestration_v2_projection_runs SET status='failed',completed_at='2031-01-01' WHERE run_id='provisional';
      UPDATE orchestration_v2_projection_provider_turns SET status='failed' WHERE provider_turn_id='turn:provisional'`);
    assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  },
);

it("waits for provider acceptance of the captured run's durable continuation, including a successful retry", () => {
  using fixture = activeRunFixture();
  const plan = handoff(fixture);
  const db = fixture.database;
  assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  retireSource(db);
  assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  recordRun(db, "failed-start", { parent: "active-run", status: "failed", completedAt: endedAt });
  assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  db.exec(`INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id,provider_thread_id,run_attempt_id,thread_id,status,ordinal,started_at) VALUES
    ('never-started','root-provider-thread','attempt:failed-start','same-thread','pending',1,NULL);
    UPDATE orchestration_v2_projection_provider_turns SET status='cancelled' WHERE provider_turn_id='never-started'`);
  assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  recordRun(db, "retry", { parent: "failed-start", ordinal: 3 });
  assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  db.exec(
    "INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id,provider_thread_id,run_attempt_id,thread_id,status,ordinal,started_at) VALUES ('accepted','root-provider-thread','attempt:retry','same-thread','running',1,'2030-01-01T00:03:00.000Z')",
  );
  recordProviderOutput(db, "retry", "accepted");
  assert.deepEqual(readRestartReceipt(plan), { status: "continued", runId: "retry" });
  const secondRestartAt = "2030-01-01T00:04:00.000Z";
  db.prepare(
    "UPDATE orchestration_v2_projection_runs SET status='cancelled',completed_at=? WHERE run_id='retry'",
  ).run(secondRestartAt);
  db.exec(
    "UPDATE orchestration_v2_projection_provider_turns SET status='cancelled' WHERE provider_turn_id='accepted'",
  );
  recordRun(db, "after-restart", {
    parent: "retry",
    ordinal: 4,
    status: "failed",
    completedAt: secondRestartAt,
  });
  assert.deepEqual(readRestartReceipt(plan), {
    status: "continued",
    runId: "retry",
    terminalOutcome: "cancelled",
  });
  recordRun(db, "last-retry", {
    parent: "after-restart",
    ordinal: 5,
    status: "completed",
    turn: "completed",
    completedAt: secondRestartAt,
  });
  recordProviderOutput(db, "last-retry", "turn:last-retry");
  assert.deepEqual(readRestartReceipt(plan), {
    status: "continued",
    runId: "last-retry",
    terminalOutcome: "completed",
  });
});

it.each(["interrupted", "failed", "cancelled"] as const)(
  "keeps acceptance when a running provider turn reports %s, before and after the app run settles",
  (outcome) => {
    using fixture = activeRunFixture();
    const plan = handoff(fixture);
    const db = fixture.database;
    retireSource(db);
    recordRun(db, "resumed", { parent: "active-run", turn: "running" });
    recordProviderOutput(db, "resumed", "turn:resumed");
    assert.deepEqual(readRestartReceipt(plan), { status: "continued", runId: "resumed" });
    db.prepare(
      "UPDATE orchestration_v2_projection_provider_turns SET status=? WHERE provider_turn_id='turn:resumed'",
    ).run(outcome);
    const receipt = { status: "continued", runId: "resumed", terminalOutcome: outcome } as const;
    assert.deepEqual(readRestartReceipt(plan), receipt);
    db.prepare(
      "UPDATE orchestration_v2_projection_runs SET status=?,completed_at=? WHERE run_id='resumed'",
    ).run(outcome, endedAt);
    assert.deepEqual(readRestartReceipt(plan), receipt);
    db.exec(
      "UPDATE orchestration_v2_projection_provider_turns SET status='pending' WHERE provider_turn_id='turn:resumed'",
    );
    assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  },
);

it("rejects missing capture identity, foreign continuations and fabricated source messages", () => {
  using fixture = activeRunFixture();
  const plan = handoff(fixture);
  const db = fixture.database;
  retireSource(db);
  recordRun(db, "foreign", { parent: "active-run", thread: "other-thread", turn: "running" });
  recordProviderOutput(db, "foreign", "turn:foreign", "other-thread");
  assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  db.exec("DELETE FROM orchestration_v2_projection_messages WHERE run_id='foreign'");
  recordRun(db, "same", { parent: "active-run", turn: "running" });
  recordProviderOutput(db, "same", "turn:same");
  db.exec(
    "UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.creationSource','client') WHERE run_id='same' AND role='user'",
  );
  assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  db.exec("DELETE FROM orchestration_v2_projection_run_attempts WHERE attempt_id='active-attempt'");
  assert.deepEqual(readRestartReceipt(plan), { status: "unavailable" });
});

it("recognizes a later executed turn and ignores older work, queued inputs and failed starts", () => {
  using fixture = activeRunFixture();
  const plan = handoff(fixture);
  const db = fixture.database;
  retireSource(db);
  recordRun(db, "earlier", {
    status: "completed",
    turn: "completed",
    completedAt: "2029-01-01T00:00:00.000Z",
    ordinal: 3,
  });
  recordRun(db, "queued", { status: "queued", ordinal: 4 });
  recordRun(db, "failed", { status: "failed", completedAt: endedAt, ordinal: 5 });
  assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  recordRun(db, "later", {
    status: "completed",
    turn: "completed",
    completedAt: endedAt,
    ordinal: 6,
  });
  recordProviderOutput(db, "later", "turn:later");
  assert.deepEqual(readRestartReceipt(plan), {
    status: "superseded",
    runId: "later",
    terminalOutcome: "completed",
  });
  db.exec("UPDATE orchestration_v2_projection_runs SET status='interrupted' WHERE run_id='later'");
  db.exec(
    "UPDATE orchestration_v2_projection_provider_turns SET status='interrupted' WHERE provider_turn_id='turn:later'",
  );
  assert.deepEqual(readRestartReceipt(plan), {
    status: "superseded",
    runId: "later",
    terminalOutcome: "interrupted",
  });
});

it("accepts natural completion only when the captured turn also finished and recovery owes no awaited work", () => {
  using fixture = activeRunFixture();
  const plan = handoff(fixture);
  const db = fixture.database;
  retireSource(db, "completed");
  assert.deepEqual(readRestartReceipt(plan), {
    status: "settled",
    runId: "active-run",
    terminalOutcome: "completed",
  });
  db.exec("UPDATE orchestration_v2_projection_provider_turns SET status='cancelled'");
  assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  db.exec(`UPDATE orchestration_v2_projection_provider_turns SET status='completed';
    UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.restartCancelledBackgroundWork',json('[{"kind":"shell","awaited":true}]'))`);
  assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  db.exec(
    "UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.restartCancelledBackgroundWork[0].awaited',json('false'))",
  );
  assert.deepEqual(readRestartReceipt(plan), {
    status: "settled",
    runId: "active-run",
    terminalOutcome: "completed",
  });
});

it.each(["interrupted", "failed"] as const)(
  "reports the captured provider turn's own %s outcome while a shutdown cancellation still owes recovery",
  (outcome) => {
    using fixture = activeRunFixture();
    const plan = handoff(fixture);
    retireSource(fixture.database, outcome);
    assert.deepEqual(readRestartReceipt(plan), {
      status: "settled",
      runId: "active-run",
      terminalOutcome: outcome,
    });
    retireSource(fixture.database);
    assert.deepEqual(readRestartReceipt(plan), { status: "pending" });
  },
);

it("rejects legacy migration-monitor restart plans explicitly", () => {
  using fixture = activeRunFixture();
  assert.throws(
    () =>
      readRestartReceipt({
        threadId: "same-thread",
        restartDatabasePath: fixture.restartDatabasePath,
        continuation: {
          type: "migration-monitor",
          monitorId: "migration-monitor",
          turnId: "legacy-turn",
          wakeAt: "2030-01-01T00:00:00.000Z",
        } as unknown as ReturnType<typeof handoff>["continuation"],
      }),
    "unsupported legacy migration-monitor restart plan",
  );
});
