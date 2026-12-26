import * as CliError from "effect/cli/CliError";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { desktopAuthorizationActivitySql } from "./desktopAuthorizationActivity.ts";
import { reconciledV2PreviewHistory } from "./reconcileV2PreviewMigration.ts";
import { createThreadFollows } from "./threadFollowsSchema.ts";

export const forkBaselineManifest = [
  [1, "ThreadMonitors"],
  [2, "ThreadMonitorDelivery"],
  [3, "ComputerThreadMonitors"],
  [4, "ComputerMonitorEvaluationThrottle"],
  [5, "AdaptiveComputerMonitors"],
  [6, "ComputerMonitorImageEncoding"],
  [7, "ProjectionThreadMessageSystemEvents"],
  [8, "ComputerMonitorCacheWriteUsage"],
  [9, "UserDesktops"],
  [10, "UserDesktopAccessAudit"],
  [11, "PreviewSessions"],
  [12, "ToolRuns"],
  [13, "ThreadMonitorCancellation"],
  [14, "ThreadRunMonitors"],
  [15, "DesktopAuthorizationActivity"],
  [16, "ProcessMonitors"],
] as const;

export interface ForkIncrementalMigration {
  readonly id: number;
  readonly name: string;
  /** Table and index names created by this migration, checked strictly during preflight. */
  readonly objects?: ReadonlyArray<string>;
  readonly up: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>;
}

/**
 * Post-F16 fork migrations applied incrementally, each in its own transaction,
 * after upstream migrations and the F1..F16 baseline are present.
 */
export const forkIncrementalMigrations: ReadonlyArray<ForkIncrementalMigration> = [
  {
    id: 17,
    name: "ThreadFollows",
    objects: ["thread_follows", "idx_thread_follows_target", "thread_follow_finishes"],
    up: createThreadFollows,
  },
  {
    id: 18,
    name: "ThreadAliases",
    // Retain the original schema for compatibility with already-migrated 185/18
    // databases and reversible rollbacks; runtime thread aliases were removed
    // and any existing rows are left untouched.
    objects: ["thread_aliases", "idx_thread_aliases_thread"],
    up: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE thread_aliases (
        alias TEXT PRIMARY KEY NOT NULL
          CHECK(length(alias) BETWEEN 3 AND 64 AND alias GLOB '@[a-z0-9]*'
                AND substr(alias, 2) NOT GLOB '*[^a-z0-9._/-]*'),
        thread_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`;
      yield* sql`CREATE INDEX idx_thread_aliases_thread ON thread_aliases(thread_id, alias)`;
    }),
  },
];

export const buildForkMigrationManifest = (
  incremental: ReadonlyArray<ForkIncrementalMigration> = forkIncrementalMigrations,
): ReadonlyArray<readonly [number, string]> => [
  ...forkBaselineManifest,
  ...incremental.map((entry) => [entry.id, entry.name] as const),
];

export const forkMigrationManifest: ReadonlyArray<readonly [number, string]> =
  buildForkMigrationManifest();

const tables = {
  effect_sql_fork_migrations: `migration_id INTEGER PRIMARY KEY NOT NULL,
    created_at DATETIME NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL`,
  thread_monitors: `
    monitor_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    label TEXT NOT NULL,
    condition_type TEXT NOT NULL CHECK (condition_type IN ('time', 'signal', 'computer', 'thread-run', 'process')),
    condition_json TEXT, wake_at TEXT,
    continuation_mode TEXT NOT NULL CHECK (continuation_mode IN ('resume-thread', 'record-only')),
    resume_prompt TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'triggered', 'delivered', 'cancelled', 'failed')),
    trigger_reason TEXT CHECK (trigger_reason IN ('signal', 'deadline', 'condition')),
    trigger_summary TEXT, trigger_evidence TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    triggered_at TEXT, delivered_at TEXT, cancelled_at TEXT, last_error TEXT,
    delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
    delivery_group_id TEXT, delivery_retry_at TEXT,
    delivery_failure_count INTEGER NOT NULL DEFAULT 0 CHECK (delivery_failure_count >= 0),
    cancellation_requested INTEGER NOT NULL DEFAULT 0,
    CHECK (condition_type IN ('signal', 'computer', 'thread-run', 'process') OR wake_at IS NOT NULL),
    CHECK (condition_type NOT IN ('computer', 'thread-run', 'process') OR condition_json IS NOT NULL),
    CHECK (continuation_mode = 'record-only' OR resume_prompt IS NOT NULL)`,
  thread_monitor_computer_evidence: `
    monitor_id TEXT PRIMARY KEY REFERENCES thread_monitors(monitor_id) ON DELETE CASCADE,
    baseline_images_json TEXT NOT NULL DEFAULT '[]', previous_images_json TEXT NOT NULL DEFAULT '[]',
    current_images_json TEXT NOT NULL DEFAULT '[]', terminal_images_json TEXT NOT NULL DEFAULT '[]'`,
  user_desktops: `
    desktop_id TEXT PRIMARY KEY, default_label TEXT NOT NULL, custom_label TEXT,
    platform TEXT NOT NULL, capabilities_json TEXT NOT NULL, last_seen_at TEXT NOT NULL, last_active_at TEXT`,
  user_desktop_access_audit: `
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, desktop_id TEXT NOT NULL, occurred_at TEXT NOT NULL,
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('agent', 'human')),
    action TEXT NOT NULL CHECK (action IN ('view-granted', 'control-granted', 'control-released',
      'control-returned-to-agent', 'access-released', 'all-access-ended', 'view-remembered',
      'control-remembered', 'approval-forgotten')),
    thread_id TEXT, actor_label TEXT, takeover INTEGER NOT NULL CHECK (takeover IN (0, 1)),
    FOREIGN KEY (desktop_id) REFERENCES user_desktops(desktop_id) ON DELETE CASCADE`,
};
const indexes = {
  idx_thread_monitors_thread_status_created: "thread_monitors(thread_id, status, created_at DESC)",
  idx_thread_monitors_status_wake: "thread_monitors(status, wake_at)",
  idx_thread_monitors_delivery_group: "thread_monitors(delivery_group_id)",
  idx_thread_monitors_cancellation_requested:
    "thread_monitors(monitor_id) WHERE cancellation_requested = 1",
  idx_thread_monitors_process_release: `thread_monitors(wake_at)
    WHERE condition_type = 'process' AND json_extract(condition_json, '$.released') = 0
    AND status NOT IN ('active', 'triggered')`,
  idx_user_desktops_last_seen: "user_desktops(last_seen_at DESC, desktop_id ASC)",
  idx_user_desktop_access_audit_recent: "user_desktop_access_audit(desktop_id, sequence DESC)",
  desktop_authorization_activity_idx: `orchestration_events(stream_id, (${desktopAuthorizationActivitySql}) DESC, sequence ASC)
    WHERE aggregate_kind = 'thread' AND (${desktopAuthorizationActivitySql}) IS NOT NULL`,
  desktop_activity_updated_idx:
    "orchestration_v2_projection_turn_items(thread_id, updated_at DESC, ordinal DESC, turn_item_id DESC)",
};
const catalog = new Map([
  ...Object.entries(tables).map(
    ([name, columns]) => [name, `CREATE TABLE ${name} (${columns})`] as const,
  ),
  ...Object.entries(indexes).map(
    ([name, target]) => [name, `CREATE INDEX ${name} ON ${target}`] as const,
  ),
]);
const retired = ["preview_sessions", "tool_runs"];
const baselineCatalogNames = [...catalog.keys(), ...retired, "effect_sql_migrations"];

// SQLite quotes a renamed table. Keep string literals (including JSON paths) byte-exact.
const normalize = (ddl: string) =>
  JSON.stringify(
    ddl
      .match(/'(?:''|[^'])*'|"(?:""|[^"])*"|\w+|[^\s]/g)
      ?.map((token) =>
        token.startsWith("'") ? token : token.replace(/^"(\w+)"$/, "$1").toLowerCase(),
      ),
  );
const normalizedCatalog = new Map([...catalog].map(([name, ddl]) => [name, normalize(ddl)]));
class ForkSchemaError extends Migrator.MigrationError {
  override get [CliError.userMessage]() {
    return this.message;
  }
}
const invalid = (message: string) =>
  new ForkSchemaError({ kind: "BadState", message: `Cannot adopt migration history: ${message}.` });
type Manifest = ReadonlyArray<readonly [number, string]>;
type Identity = { readonly id: number; readonly name: string };

function validateIncrementalDefinitions(
  incremental: ReadonlyArray<ForkIncrementalMigration>,
): ForkSchemaError | undefined {
  let expectedId = forkBaselineManifest.length + 1;
  for (const entry of incremental) {
    if (entry.id !== expectedId || !entry.name.trim()) {
      return invalid(
        `invalid incremental fork migration manifest entry ${entry.id}_${entry.name} (expected id ${expectedId})`,
      );
    }
    expectedId++;
  }
  return undefined;
}

function divergence(
  table: string,
  rows: ReadonlyArray<Identity>,
  manifest: Manifest,
  minLength: number,
) {
  const limit = Math.max(rows.length, minLength);
  for (let index = 0; index < limit; index++) {
    const row = rows[index];
    const expected = manifest[index];
    if (!expected || row?.id !== expected[0] || row.name !== expected[1]) {
      return invalid(
        `${table} expected ${expected?.join("_") ?? "end of ledger"}, found ${row ? `${row.id}_${row.name}` : "end of ledger"}`,
      );
    }
  }
}

export const inspectForkSchema = Effect.fn("inspectForkSchema")(function* (
  manifest: Manifest,
  incremental: ReadonlyArray<ForkIncrementalMigration> = forkIncrementalMigrations,
) {
  const definitionError = validateIncrementalDefinitions(incremental);
  if (definitionError) return yield* definitionError;

  const sql = yield* SqlClient.SqlClient;
  const declaredIncrementalObjects = incremental.flatMap((entry) => entry.objects ?? []);
  const lookupNames = [...new Set([...baselineCatalogNames, ...declaredIncrementalObjects])];
  const tableLookupNames = [...new Set([...Object.keys(tables), ...declaredIncrementalObjects])];
  const objects = yield* sql<{ name: string; sql: string }>`
    SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND
      (name COLLATE NOCASE IN ${sql.in(lookupNames)} OR tbl_name COLLATE NOCASE IN ${sql.in(tableLookupNames)})
    ORDER BY name`;
  const existing = new Map(objects.map((row) => [row.name, row.sql]));
  const existingLower = new Map(objects.map((row) => [row.name.toLowerCase(), row.name]));
  const upstream = existing.has("effect_sql_migrations")
    ? yield* sql<Identity>`SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id`
    : [];
  const reconciled = reconciledV2PreviewHistory(upstream);
  if (!reconciled)
    return yield* invalid(
      `unexpected V2 preview entries ${upstream
        .filter((row) => row.id >= 53)
        .map((row) => `${row.id}_${row.name}`)
        .join(", ")}`,
    );
  const upstreamError = divergence("effect_sql_migrations", reconciled, manifest, 0);
  if (upstreamError) return yield* upstreamError;
  if (!upstream.length) {
    const [orphan] = yield* sql<{ name: string }>`SELECT name FROM sqlite_schema
      WHERE name NOT GLOB 'sqlite_*' AND name != 'effect_sql_migrations' ORDER BY name LIMIT 1`;
    if (orphan) return yield* invalid(`${orphan.name} without an upstream migration history`);
  }
  const installed = existing.has("effect_sql_fork_migrations");
  existing.delete("effect_sql_migrations");
  existingLower.delete("effect_sql_migrations");
  const firstForkObject = existing.keys().next().value;
  if (!installed && firstForkObject)
    return yield* invalid(`${firstForkObject} without a fork ledger`);

  let pendingForkMigrations: ReadonlyArray<ForkIncrementalMigration> = incremental;
  if (installed) {
    for (const [name, expected] of normalizedCatalog) {
      const ddl = existing.get(name);
      if (ddl === undefined || normalize(ddl) !== expected)
        return yield* invalid(`unexpected or missing schema for ${name}`);
    }
    const fork =
      yield* sql<Identity>`SELECT migration_id AS id, name FROM effect_sql_fork_migrations ORDER BY migration_id`;
    const fullForkManifest = buildForkMigrationManifest(incremental);
    const forkError = divergence(
      "effect_sql_fork_migrations",
      fork,
      fullForkManifest,
      forkBaselineManifest.length,
    );
    if (forkError) return yield* forkError;

    const appliedIds = new Set(fork.map((row) => row.id));
    const allowedIncrementalObjects = new Set<string>();
    for (const entry of incremental) {
      const owned = entry.objects ?? [];
      if (appliedIds.has(entry.id)) {
        for (const objectName of owned) {
          const lower = objectName.toLowerCase();
          if (!existingLower.has(lower)) {
            return yield* invalid(`unexpected or missing schema for ${objectName}`);
          }
          allowedIncrementalObjects.add(lower);
        }
      } else {
        for (const objectName of owned) {
          const existingName = existingLower.get(objectName.toLowerCase());
          if (existingName !== undefined) {
            return yield* invalid(`unexpected fork schema object ${existingName}`);
          }
        }
      }
    }

    for (const name of existing.keys()) {
      if (
        !catalog.has(name) &&
        !retired.includes(name) &&
        !allowedIncrementalObjects.has(name.toLowerCase())
      ) {
        return yield* invalid(`unexpected fork schema object ${name}`);
      }
    }
    pendingForkMigrations = incremental.filter((entry) => !appliedIds.has(entry.id));
  }
  const [column] = yield* sql<{
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
    hidden: number;
  }>`
    SELECT type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo('projection_thread_messages')
    WHERE name = 'system_event_json' COLLATE NOCASE`;
  if (
    column
      ? column.type.toUpperCase() !== "TEXT" ||
        column.notnull ||
        column.dflt_value !== null ||
        column.pk ||
        column.hidden
      : installed
  ) {
    return yield* invalid("unexpected or missing projection_thread_messages.system_event_json");
  }
  return {
    upstream,
    preview: reconciled !== upstream,
    installed,
    hasColumn: column !== undefined,
    pendingForkMigrations,
  };
});

export const bootstrapForkSchema = Effect.fn("bootstrapForkSchema")(function* (
  manifest: Manifest,
  incremental: ReadonlyArray<ForkIncrementalMigration> = forkIncrementalMigrations,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      // Another startup may have completed the bootstrap since the read-only preflight.
      const state = yield* inspectForkSchema(manifest, incremental);
      if (state.installed) return [];
      if (state.upstream.length !== manifest.length || state.preview)
        return yield* invalid("incomplete upstream migrations before fork bootstrap");
      for (const ddl of catalog.values()) yield* sql.unsafe(ddl);
      if (!state.hasColumn)
        yield* sql`ALTER TABLE projection_thread_messages ADD COLUMN system_event_json TEXT`;
      for (const [id, name] of forkBaselineManifest) {
        yield* sql`INSERT INTO effect_sql_fork_migrations (migration_id, name) VALUES (${id}, ${name})`;
      }
      return forkBaselineManifest;
    }),
  );
});

const snapshotSchemaObjects = Effect.fn("ForkSchema.snapshotSchemaObjects")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly type: string; readonly name: string }>`
    SELECT type, name FROM sqlite_master
    WHERE type IN ('table', 'index', 'trigger', 'view') AND name NOT GLOB 'sqlite_*'
    ORDER BY type, name
  `;
  return new Map(rows.map((row) => [`${row.type}:${row.name}`, row] as const));
});

export const applyForkMigration = Effect.fn("applyForkMigration")(function* (
  manifest: Manifest,
  migration: ForkIncrementalMigration,
  incremental: ReadonlyArray<ForkIncrementalMigration> = forkIncrementalMigrations,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const state = yield* inspectForkSchema(manifest, incremental);
      if (!state.installed) {
        return yield* invalid("fork baseline missing before incremental migration");
      }
      if (state.upstream.length !== manifest.length || state.preview) {
        return yield* invalid("incomplete upstream migrations before incremental fork migration");
      }
      if (!state.pendingForkMigrations.some((entry) => entry.id === migration.id)) {
        return [];
      }
      const next = state.pendingForkMigrations[0];
      if (next?.id !== migration.id || next.name !== migration.name) {
        return yield* invalid(
          `out-of-order incremental fork migration ${migration.id}_${migration.name}`,
        );
      }
      const expectedRemaining = state.pendingForkMigrations.slice(1);
      const beforeObjects = yield* snapshotSchemaObjects();
      yield* migration.up;
      yield* sql`INSERT INTO effect_sql_fork_migrations (migration_id, name) VALUES (${migration.id}, ${migration.name})`;
      // Compare the full SQLite catalog before/after and re-validate the complete schema, upstream
      // ledger, and exact remaining pending sequence inside the transaction so undeclared objects,
      // same-named triggers/views, accidental drops, or ledger mutations roll back atomically.
      const afterObjects = yield* snapshotSchemaObjects();
      const declaredNames = new Set(migration.objects ?? []);
      const addedDeclaredNames = new Set<string>();
      for (const [key, row] of afterObjects) {
        if (beforeObjects.has(key)) continue;
        if (
          (row.type !== "table" && row.type !== "index") ||
          !declaredNames.has(row.name) ||
          addedDeclaredNames.has(row.name)
        ) {
          return yield* invalid(
            `unexpected schema object added by fork migration ${migration.id}_${migration.name}: ${row.type} ${row.name}`,
          );
        }
        addedDeclaredNames.add(row.name);
      }
      for (const [key, row] of beforeObjects) {
        if (!afterObjects.has(key)) {
          return yield* invalid(
            `schema object removed by fork migration ${migration.id}_${migration.name}: ${row.type} ${row.name}`,
          );
        }
      }
      const postState = yield* inspectForkSchema(manifest, incremental);
      const advancedExactlyOnce =
        postState.pendingForkMigrations.length === expectedRemaining.length &&
        postState.pendingForkMigrations.every(
          (entry, index) =>
            entry.id === expectedRemaining[index]?.id &&
            entry.name === expectedRemaining[index]?.name,
        );
      if (
        !postState.installed ||
        postState.upstream.length !== manifest.length ||
        postState.preview ||
        !advancedExactlyOnce
      ) {
        return yield* invalid(
          `fork migration ${migration.id}_${migration.name} left upstream or fork ledger inconsistent`,
        );
      }
      return [[migration.id, migration.name] as const];
    }),
  );
});
