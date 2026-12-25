import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const createThreadFollows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE thread_follows (
      follower_thread_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (follower_thread_id, target_thread_id),
      CHECK (follower_thread_id <> target_thread_id)
    )
  `;
  yield* sql`CREATE INDEX idx_thread_follows_target ON thread_follows(target_thread_id)`;
  // The finished turns a follower has not been told about, and the turn that is telling it.
  yield* sql`
    CREATE TABLE thread_follow_finishes (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      follower_thread_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      notice_run_id TEXT,
      UNIQUE (follower_thread_id, target_thread_id, run_id),
      FOREIGN KEY (follower_thread_id, target_thread_id)
        REFERENCES thread_follows(follower_thread_id, target_thread_id) ON DELETE CASCADE
    )
  `;
});
