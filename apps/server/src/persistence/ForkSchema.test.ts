import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import {
  type ForkIncrementalMigration,
  forkBaselineManifest,
  forkMigrationManifest,
} from "./ForkSchema.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const memory = NodeSqliteClient.layer({ filename: ":memory:" });
const upstream = runMigrations({ toMigrationInclusive: migrationManifest.at(-1)![0] });
const releasedFork = Effect.gen(function* () {
  yield* upstream;
  const sql = yield* SqlClient.SqlClient;
  const fixture = yield* (yield* FileSystem.FileSystem).readFileString(
    (yield* Path.Path).join(import.meta.dirname, "fixtures", "fork-f16.sql"),
  );
  for (const statement of fixture.split(";").filter((part) => part.trim())) {
    yield* sql.unsafe(statement);
  }
});
const ledgers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    upstream: yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
    fork: yield* sql`SELECT * FROM effect_sql_fork_migrations ORDER BY migration_id`,
  };
});
const catalog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ name: string; sql: string }>`
    SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name`;
  return rows.map(({ name, sql }) => [
    name,
    sql
      .match(/'(?:''|[^'])*'|\w+|[^\s"]/g)
      ?.map((token) => (token.startsWith("'") ? token : token.toLowerCase())),
  ]);
});

it.effect.each([false, true])(
  "matches the released F16 catalog, existing upstream = %s",
  (existing) =>
    Effect.gen(function* () {
      const expected = yield* releasedFork.pipe(
        Effect.andThen(Effect.all([catalog, ledgers])),
        Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
      );
      if (existing) {
        yield* upstream;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`ALTER TABLE projection_thread_messages ADD COLUMN system_event_json TEXT`;
      }
      yield* runMigrations({ forkMigrations: [] });
      assert.deepStrictEqual(yield* catalog, expected[0]);
      const { upstream: main, fork } = yield* ledgers;
      assert.deepStrictEqual(
        main.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        fork.map((row) => [row.migration_id, row.name]),
        expected[1].fork.map((row) => [row.migration_id, row.name]),
      );
    }).pipe(Effect.provide([memory, NodeServices.layer])),
);

it.effect("rolls back every fork object when bootstrap fails, then retries", () =>
  Effect.gen(function* () {
    yield* upstream;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE projection_thread_messages RENAME TO parked_messages`;
    const before = yield* catalog;
    assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations({ forkMigrations: [] }))));
    assert.deepStrictEqual(yield* catalog, before);
    yield* sql`ALTER TABLE parked_messages RENAME TO projection_thread_messages`;
    yield* runMigrations({ forkMigrations: [] });
    assert.lengthOf((yield* ledgers).fork, 16);
  }).pipe(Effect.provide(memory)),
);

it.effect("adopts a populated released database without reading saved images or writing rows", () =>
  Effect.gen(function* () {
    yield* releasedFork;
    const sql = yield* SqlClient.SqlClient;
    const condition = JSON.stringify({
      type: "computer",
      totalUsage: {
        inputTokens: 19,
        cachedInputTokens: 5,
        cacheWriteInputTokens: 7,
        outputTokens: 2,
      },
    });
    const images = JSON.stringify([
      {
        id: "screen",
        mimeType: "image/png",
        dataBase64: "AQID",
        sizeBytes: 3,
        encoding: { format: "png" },
      },
    ]);
    yield* sql`INSERT INTO thread_monitors (monitor_id,thread_id,label,condition_type,condition_json,continuation_mode,status,created_at,updated_at)
      VALUES ('watch','thread','Screen','computer',${condition},'record-only','active','before','before')`;
    yield* sql`INSERT INTO thread_monitor_computer_evidence (monitor_id,baseline_images_json) VALUES ('watch', ${images})`;
    for (const name of ["preview_sessions", "tool_runs"]) {
      yield* sql`CREATE TABLE ${sql(name)} (id TEXT PRIMARY KEY)`;
      yield* sql`INSERT INTO ${sql(name)} VALUES ('retained')`;
    }
    const before = yield* ledgers;
    const queries: string[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string") queries.push(query);
        };
        return span;
      },
    });
    yield* sql`PRAGMA query_only = ON`;
    assert.deepStrictEqual(
      yield* runMigrations({ forkMigrations: [] }).pipe(Effect.withTracer(tracer)),
      [],
    );
    assert.isTrue(queries.some((query) => query.includes("effect_sql_fork_migrations")));
    assert.isFalse(
      queries.some((query) =>
        /(?:FROM|JOIN)\s+["`[]?thread_monitor(?:s|_computer_evidence)\b/i.test(query),
      ),
    );
    assert.deepStrictEqual(yield* ledgers, before);
    assert.deepStrictEqual(yield* sql`SELECT status, condition_json FROM thread_monitors`, [
      { status: "active", condition_json: condition },
    ]);
    assert.deepStrictEqual(
      yield* sql`SELECT baseline_images_json FROM thread_monitor_computer_evidence`,
      [{ baseline_images_json: images }],
    );
    assert.deepStrictEqual(
      yield* sql`SELECT * FROM preview_sessions INTERSECT SELECT * FROM tool_runs`,
      [{ id: "retained" }],
    );
  }).pipe(Effect.provide([memory, NodeServices.layer])),
);

const nextUpstreamMigrationId = migrationManifest.at(-1)![0] + 1;

it.effect.each([
  [
    "DELETE FROM effect_sql_fork_migrations WHERE migration_id = 8",
    "ComputerMonitorCacheWriteUsage",
  ],
  ["UPDATE effect_sql_fork_migrations SET name = 'UnknownF8' WHERE migration_id = 8", "UnknownF8"],
  [
    `INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${nextUpstreamMigrationId}, 'ThreadMonitors')`,
    `${nextUpstreamMigrationId}_ThreadMonitors`,
  ],
  [
    "DROP INDEX idx_thread_monitors_cancellation_requested",
    "idx_thread_monitors_cancellation_requested",
  ],
  ["DROP TABLE effect_sql_fork_migrations", "without"],
  [
    "ALTER TABLE thread_monitor_computer_evidence ADD COLUMN extra TEXT",
    "thread_monitor_computer_evidence",
  ],
  [
    "DROP INDEX idx_thread_monitors_status_wake; CREATE INDEX idx_thread_monitors_status_wake ON thread_monitors(status, wake_at DESC)",
    "idx_thread_monitors_status_wake",
  ],
] as const)(
  "refuses divergent history before changing the database journal or schema: %s",
  ([change, diagnostic]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dbPath = path.join(yield* fs.makeTempDirectoryScoped(), "fork.sqlite");
      yield* Effect.gen(function* () {
        yield* releasedFork;
        const sql = yield* SqlClient.SqlClient;
        for (const statement of change.split(";")) yield* sql.unsafe(statement);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      const before = yield* fs.readFile(dbPath);
      const opened = yield* Effect.exit(
        Effect.void.pipe(Effect.provide(SqlitePersistence.layerFromPath(dbPath))),
      );
      assert.isTrue(Exit.isFailure(opened));
      assert.include(String(opened), diagnostic);
      assert.deepStrictEqual(yield* fs.readFile(dbPath), before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "refuses an unledgered F16 database in WAL preflight and offline compaction without checkpointing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
      const dbPath = path.join(yield* fs.makeTempDirectoryScoped(), "fork-unledgered.sqlite");
      yield* Effect.gen(function* () {
        yield* releasedFork;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      const target = yield* maintenance.inspect(dbPath);
      const { main, wal } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const main = yield* fs.readFile(dbPath);
        yield* sql`DROP TABLE effect_sql_migrations`;
        return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* fs.writeFile(dbPath, main);
      yield* fs.writeFile(`${dbPath}-wal`, wal);

      const startup = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerFromPath(dbPath)),
        Effect.flip,
      );
      assert.equal(startup._tag, "MigrationError");
      assert.include(startup.message, "without an upstream migration history");
      assert.deepStrictEqual(yield* fs.readFile(dbPath), main);
      assert.deepStrictEqual(yield* fs.readFile(`${dbPath}-wal`), wal);

      const compacted = yield* maintenance.compact(dbPath, target).pipe(Effect.flip);
      assert.equal(compacted._tag, "MigrationError");
      assert.include(compacted.message, "without an upstream migration history");
      assert.deepStrictEqual(yield* fs.readFile(dbPath), main);
      assert.deepStrictEqual(yield* fs.readFile(`${dbPath}-wal`), wal);
    }).pipe(
      Effect.scoped,
      Effect.provide(DatabaseMaintenance.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);

const sampleIncrementalMigrations: ReadonlyArray<ForkIncrementalMigration> = [
  {
    id: 17,
    name: "SampleFollows",
    objects: ["sample_follows", "idx_sample_follows_target"],
    up: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE sample_follows (follower_id TEXT NOT NULL, target_id TEXT NOT NULL, PRIMARY KEY (follower_id, target_id))`;
      yield* sql`CREATE INDEX idx_sample_follows_target ON sample_follows(target_id)`;
    }),
  },
  {
    id: 18,
    name: "SampleAliases",
    objects: ["sample_aliases", "idx_sample_aliases_target"],
    up: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE sample_aliases (alias TEXT PRIMARY KEY, thread_id TEXT NOT NULL)`;
      yield* sql`CREATE UNIQUE INDEX idx_sample_aliases_target ON sample_aliases(thread_id)`;
    }),
  },
];

it.effect(
  "upgrades a released F16 database incrementally through F17 and F18 preserving rows",
  () =>
    Effect.gen(function* () {
      yield* releasedFork;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO thread_monitors (monitor_id,thread_id,label,condition_type,condition_json,continuation_mode,status,created_at,updated_at)
      VALUES ('watch-1','thread-1','Keep','signal',NULL,'record-only','active','t0','t0')`;

      const executed = yield* runMigrations({ forkMigrations: sampleIncrementalMigrations });
      assert.deepStrictEqual(executed, [
        [17, "SampleFollows"],
        [18, "SampleAliases"],
      ]);

      const { fork } = yield* ledgers;
      assert.deepStrictEqual(
        fork.map((row) => [row.migration_id, row.name] as const),
        [...forkBaselineManifest, [17, "SampleFollows"] as const, [18, "SampleAliases"] as const],
      );
      assert.deepStrictEqual(yield* sql`SELECT monitor_id, status FROM thread_monitors`, [
        { monitor_id: "watch-1", status: "active" },
      ]);

      yield* sql`INSERT INTO sample_follows (follower_id, target_id) VALUES ('a', 'b')`;
      yield* sql`INSERT INTO sample_aliases (alias, thread_id) VALUES ('short', 'thread-1')`;

      // Re-running is a read-only no-op once current.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(
        yield* runMigrations({ forkMigrations: sampleIncrementalMigrations }),
        [],
      );
    }).pipe(Effect.provide([memory, NodeServices.layer])),
);

it.effect("bootstraps a fresh database through F1..F16 and all incremental fork migrations", () =>
  Effect.gen(function* () {
    const executed = yield* runMigrations({ forkMigrations: sampleIncrementalMigrations });
    assert.deepStrictEqual(executed.slice(-18), [
      ...forkBaselineManifest,
      [17, "SampleFollows"],
      [18, "SampleAliases"],
    ]);
    const { fork } = yield* ledgers;
    assert.lengthOf(fork, 18);
  }).pipe(Effect.provide([memory, NodeServices.layer])),
);

it.effect("commits F17 before a failing F18 rolls back and resumes cleanly at F18", () =>
  Effect.gen(function* () {
    yield* releasedFork;
    const sql = yield* SqlClient.SqlClient;
    let shouldFail = true;
    const migrations: ReadonlyArray<ForkIncrementalMigration> = [
      sampleIncrementalMigrations[0]!,
      {
        id: 18,
        name: "SampleAliases",
        objects: ["sample_aliases"],
        up: Effect.gen(function* () {
          yield* sql`CREATE TABLE sample_aliases (alias TEXT PRIMARY KEY, thread_id TEXT NOT NULL)`;
          if (shouldFail) {
            yield* sql.unsafe("SELECT * FROM nonexistent_table_forces_rollback");
          }
        }),
      },
    ];

    const firstExit = yield* Effect.exit(runMigrations({ forkMigrations: migrations }));
    assert.isTrue(Exit.isFailure(firstExit));
    // F17 committed cleanly, F18 rolled back cleanly (table + ledger row absent).
    assert.deepStrictEqual(
      (yield* ledgers).fork.map((row) => [row.migration_id, row.name] as const),
      [...forkBaselineManifest, [17, "SampleFollows"] as const],
    );
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_schema WHERE name IN ('sample_follows', 'sample_aliases') ORDER BY name`,
      [{ name: "sample_follows" }],
    );

    shouldFail = false;
    const second = yield* runMigrations({ forkMigrations: migrations });
    assert.deepStrictEqual(second, [[18, "SampleAliases"]]);
    assert.lengthOf((yield* ledgers).fork, 18);
  }).pipe(Effect.provide([memory, NodeServices.layer])),
);

it.effect.each([
  [
    "future fork migration unknown to this build",
    "INSERT INTO effect_sql_fork_migrations (migration_id, name) VALUES (19, 'FutureForkFeature')",
    "19_FutureForkFeature",
  ],
  [
    "wrong name at incremental slot 17",
    "INSERT INTO effect_sql_fork_migrations (migration_id, name) VALUES (17, 'WrongName')",
    "17_WrongName",
  ],
  [
    "gap skipping slot 17 directly to 18",
    "INSERT INTO effect_sql_fork_migrations (migration_id, name) VALUES (18, 'SampleAliases')",
    "18_SampleAliases",
  ],
  [
    "orphan table for unapplied incremental migration",
    "CREATE TABLE sample_follows (follower_id TEXT)",
    "sample_follows",
  ],
  [
    "recorded incremental migration missing its declared table",
    "INSERT INTO effect_sql_fork_migrations (migration_id, name) VALUES (17, 'SampleFollows')",
    "sample_follows",
  ],
] as const)("refuses invalid incremental fork history: %s", ([_label, change, diagnostic]) =>
  Effect.gen(function* () {
    yield* releasedFork;
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(change);
    const exit = yield* Effect.exit(runMigrations({ forkMigrations: sampleIncrementalMigrations }));
    assert.isTrue(Exit.isFailure(exit));
    assert.include(String(exit), diagnostic);
  }).pipe(Effect.provide([memory, NodeServices.layer])),
);

it.effect("rolls back if an incremental fork migration omits a declared schema object", () =>
  Effect.gen(function* () {
    yield* releasedFork;
    const migrations: ReadonlyArray<ForkIncrementalMigration> = [
      {
        id: 17,
        name: "IncompleteFollows",
        objects: ["sample_follows", "idx_missing_index"],
        up: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE sample_follows (follower_id TEXT PRIMARY KEY)`;
        }),
      },
    ];

    const exit = yield* Effect.exit(runMigrations({ forkMigrations: migrations }));
    assert.isTrue(Exit.isFailure(exit));
    assert.include(String(exit), "unexpected or missing schema for idx_missing_index");
    assert.lengthOf((yield* ledgers).fork, 16);
    const sql = yield* SqlClient.SqlClient;
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_schema WHERE name = 'sample_follows'`,
      [],
    );
  }).pipe(Effect.provide([memory, NodeServices.layer])),
);

it.effect(
  "rolls back an incremental migration that creates undeclared, premature, or damaging schema changes and permits a corrected retry",
  () =>
    Effect.gen(function* () {
      yield* releasedFork;
      const sql = yield* SqlClient.SqlClient;

      // Case 1: undeclared index on an incremental table rolls back cleanly.
      const withUndeclaredIndex: ReadonlyArray<ForkIncrementalMigration> = [
        {
          id: 17,
          name: "SampleFollows",
          objects: ["sample_follows"],
          up: Effect.gen(function* () {
            yield* sql`CREATE TABLE sample_follows (follower_id TEXT PRIMARY KEY, target_id TEXT NOT NULL)`;
            yield* sql`CREATE INDEX idx_sample_follows_undeclared ON sample_follows(target_id)`;
          }),
        },
      ];
      const undeclaredExit = yield* Effect.exit(
        runMigrations({ forkMigrations: withUndeclaredIndex }),
      );
      assert.isTrue(Exit.isFailure(undeclaredExit));
      assert.include(String(undeclaredExit), "idx_sample_follows_undeclared");
      assert.lengthOf((yield* ledgers).fork, 16);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_schema WHERE name IN ('sample_follows', 'idx_sample_follows_undeclared')`,
        [],
      );

      // Case 2: premature creation of a future migration's table rolls back cleanly.
      const withPrematureFuture: ReadonlyArray<ForkIncrementalMigration> = [
        {
          id: 17,
          name: "SampleFollows",
          objects: ["sample_follows"],
          up: Effect.gen(function* () {
            yield* sql`CREATE TABLE sample_follows (follower_id TEXT PRIMARY KEY)`;
            yield* sql`CREATE TABLE sample_aliases (alias TEXT PRIMARY KEY)`;
          }),
        },
        {
          id: 18,
          name: "SampleAliases",
          objects: ["sample_aliases"],
          up: sql`CREATE TABLE sample_aliases (alias TEXT PRIMARY KEY)`.pipe(Effect.asVoid),
        },
      ];
      const prematureExit = yield* Effect.exit(
        runMigrations({ forkMigrations: withPrematureFuture }),
      );
      assert.isTrue(Exit.isFailure(prematureExit));
      assert.include(String(prematureExit), "sample_aliases");
      assert.lengthOf((yield* ledgers).fork, 16);

      // Case 3: damaging an existing baseline index rolls back cleanly.
      const withBaselineDamage: ReadonlyArray<ForkIncrementalMigration> = [
        {
          id: 17,
          name: "SampleFollows",
          objects: ["sample_follows"],
          up: Effect.gen(function* () {
            yield* sql`CREATE TABLE sample_follows (follower_id TEXT PRIMARY KEY)`;
            yield* sql`DROP INDEX idx_thread_monitors_cancellation_requested`;
          }),
        },
      ];
      const damageExit = yield* Effect.exit(runMigrations({ forkMigrations: withBaselineDamage }));
      assert.isTrue(Exit.isFailure(damageExit));
      assert.include(String(damageExit), "idx_thread_monitors_cancellation_requested");
      assert.lengthOf((yield* ledgers).fork, 16);

      // Case 4: adding an undeclared standalone table rolls back cleanly.
      const withUndeclaredTable: ReadonlyArray<ForkIncrementalMigration> = [
        {
          id: 17,
          name: "SampleFollows",
          objects: ["sample_follows"],
          up: Effect.gen(function* () {
            yield* sql`CREATE TABLE sample_follows (follower_id TEXT PRIMARY KEY)`;
            yield* sql`CREATE TABLE undeclared_side_table (id TEXT PRIMARY KEY)`;
          }),
        },
      ];
      const undeclaredTableExit = yield* Effect.exit(
        runMigrations({ forkMigrations: withUndeclaredTable }),
      );
      assert.isTrue(Exit.isFailure(undeclaredTableExit));
      assert.include(String(undeclaredTableExit), "undeclared_side_table");
      assert.lengthOf((yield* ledgers).fork, 16);
      assert.isEmpty(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'undeclared_side_table'`,
      );

      // Case 5: adding an undeclared index on an upstream table rolls back cleanly.
      const withUndeclaredUpstreamIndex: ReadonlyArray<ForkIncrementalMigration> = [
        {
          id: 17,
          name: "SampleFollows",
          objects: ["sample_follows"],
          up: Effect.gen(function* () {
            yield* sql`CREATE TABLE sample_follows (follower_id TEXT PRIMARY KEY)`;
            yield* sql`CREATE INDEX idx_undeclared_upstream_msg ON projection_thread_messages(message_id)`;
          }),
        },
      ];
      const undeclaredIndexExit = yield* Effect.exit(
        runMigrations({ forkMigrations: withUndeclaredUpstreamIndex }),
      );
      assert.isTrue(Exit.isFailure(undeclaredIndexExit));
      assert.include(String(undeclaredIndexExit), "idx_undeclared_upstream_msg");
      assert.lengthOf((yield* ledgers).fork, 16);
      assert.isEmpty(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'idx_undeclared_upstream_msg'`,
      );

      // Case 6: deleting an upstream migration ledger row rolls back cleanly.
      const withUpstreamLedgerDelete: ReadonlyArray<ForkIncrementalMigration> = [
        {
          id: 17,
          name: "SampleFollows",
          objects: ["sample_follows"],
          up: Effect.gen(function* () {
            yield* sql`CREATE TABLE sample_follows (follower_id TEXT PRIMARY KEY)`;
            yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = (SELECT MAX(migration_id) FROM effect_sql_migrations)`;
          }),
        },
      ];
      const ledgerDeleteExit = yield* Effect.exit(
        runMigrations({ forkMigrations: withUpstreamLedgerDelete }),
      );
      assert.isTrue(Exit.isFailure(ledgerDeleteExit));
      assert.include(String(ledgerDeleteExit), "upstream or fork ledger inconsistent");
      assert.lengthOf((yield* ledgers).fork, 16);
      assert.lengthOf((yield* ledgers).upstream, migrationManifest.length);

      // Case 7: prematurely inserting a subsequent fork migration ledger row rolls back cleanly.
      const withPrematureLedgerInsert: ReadonlyArray<ForkIncrementalMigration> = [
        {
          id: 17,
          name: "SampleFollows",
          objects: ["sample_follows"],
          up: Effect.gen(function* () {
            yield* sql`CREATE TABLE sample_follows (follower_id TEXT PRIMARY KEY)`;
            yield* sql`INSERT INTO effect_sql_fork_migrations (migration_id, name) VALUES (18, 'DataOnlyStep')`;
          }),
        },
        {
          id: 18,
          name: "DataOnlyStep",
          up: Effect.void,
        },
      ];
      const prematureLedgerExit = yield* Effect.exit(
        runMigrations({ forkMigrations: withPrematureLedgerInsert }),
      );
      assert.isTrue(Exit.isFailure(prematureLedgerExit));
      assert.include(String(prematureLedgerExit), "upstream or fork ledger inconsistent");
      assert.lengthOf((yield* ledgers).fork, 16);
      assert.isEmpty(yield* sql`SELECT name FROM sqlite_master WHERE name = 'sample_follows'`);

      // Case 8: undeclared sqlite-prefixed table without underscore (GLOB vs LIKE wildcard) rolls back.
      const withSqlitePrefixTable: ReadonlyArray<ForkIncrementalMigration> = [
        {
          id: 17,
          name: "SampleFollows",
          objects: ["sample_follows"],
          up: Effect.gen(function* () {
            yield* sql`CREATE TABLE sample_follows (follower_id TEXT PRIMARY KEY)`;
            yield* sql`CREATE TABLE sqlitecache (id TEXT PRIMARY KEY)`;
          }),
        },
      ];
      const sqlitePrefixExit = yield* Effect.exit(
        runMigrations({ forkMigrations: withSqlitePrefixTable }),
      );
      assert.isTrue(Exit.isFailure(sqlitePrefixExit));
      assert.include(String(sqlitePrefixExit), "sqlitecache");
      assert.lengthOf((yield* ledgers).fork, 16);
      assert.isEmpty(yield* sql`SELECT name FROM sqlite_master WHERE name = 'sqlitecache'`);

      // Case 9: same-named undeclared trigger alongside declared table rolls back cleanly.
      const withSameNamedTrigger: ReadonlyArray<ForkIncrementalMigration> = [
        {
          id: 17,
          name: "SampleFollows",
          objects: ["sample_follows"],
          up: Effect.gen(function* () {
            yield* sql`CREATE TABLE sample_follows (follower_id TEXT PRIMARY KEY)`;
            yield* sql`CREATE TRIGGER sample_follows AFTER INSERT ON projection_thread_messages BEGIN SELECT 1; END`;
          }),
        },
      ];
      const sameNamedTriggerExit = yield* Effect.exit(
        runMigrations({ forkMigrations: withSameNamedTrigger }),
      );
      assert.isTrue(Exit.isFailure(sameNamedTriggerExit));
      assert.include(String(sameNamedTriggerExit), "trigger sample_follows");
      assert.lengthOf((yield* ledgers).fork, 16);
      assert.isEmpty(yield* sql`SELECT name FROM sqlite_master WHERE name = 'sample_follows'`);

      // Corrected retry succeeds and validates cleanly on the next startup.
      const repaired = yield* runMigrations({ forkMigrations: sampleIncrementalMigrations });
      assert.deepStrictEqual(repaired, [
        [17, "SampleFollows"],
        [18, "SampleAliases"],
      ]);
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(
        yield* runMigrations({ forkMigrations: sampleIncrementalMigrations }),
        [],
      );
    }).pipe(Effect.provide([memory, NodeServices.layer])),
);

it.effect("refuses non-consecutive incremental fork migration definitions", () =>
  Effect.gen(function* () {
    yield* releasedFork;
    const migrations: ReadonlyArray<ForkIncrementalMigration> = [
      {
        id: 18,
        name: "Skipped17",
        up: Effect.void,
      },
    ];
    const exit = yield* Effect.exit(runMigrations({ forkMigrations: migrations }));
    assert.isTrue(Exit.isFailure(exit));
    assert.include(String(exit), "expected id 17");
  }).pipe(Effect.provide([memory, NodeServices.layer])),
);

it.effect(
  "upgrades a released F16 fixture through the active default fork manifest and stays read-only after",
  () =>
    Effect.gen(function* () {
      yield* releasedFork;
      const sql = yield* SqlClient.SqlClient;
      const expectedIncremental = forkMigrationManifest.slice(forkBaselineManifest.length);
      assert.deepStrictEqual(yield* runMigrations(), expectedIncremental);
      assert.lengthOf((yield* ledgers).fork, forkMigrationManifest.length);
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide([memory, NodeServices.layer])),
);
