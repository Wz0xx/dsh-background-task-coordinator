/**
 * SQLite 存储层 — 基于 Node 24 内置 node:sqlite（DatabaseSync）。
 *
 * 选型依据: DSH 0.2.1-rc.4 宿主 Node v24.21.0, node:sqlite 已稳定;
 * 零原生依赖、零编译, 优于 better-sqlite3。
 *
 * 设计:
 *  - 同步 API（DatabaseSync）, 协调器在单进程内使用, 无高并发竞争;
 *    批量写入用事务包裹。
 *  - 表: tasks / task_events / task_messages / task_context / resource_locks / idempotency
 *  - WAL 模式, 断电安全。
 *  - 幂等键表独立于业务表: insert or ignore, 冲突即说明已处理过。
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { spawn } from "node:child_process";
import {
  ManagedTask,
  TaskEvent,
  TaskEventType,
  AppendedMessage,
  TaskContext,
  ResourceLock,
  TaskId,
  TaskStatus,
} from "../types.js";

export interface DatabaseOptions {
  tightenWindowsAcl?: boolean;
}

export class CoordinatorDatabase {
  readonly db: DatabaseSync;
  readonly path: string;
  private closed = false;
  readonly permissionReport: { platform: NodeJS.Platform; applied: string[]; skipped: string | null } = {
    platform: process.platform,
    applied: [],
    skipped: null,
  };

  private tightenPermissions(dbPath: string, options: DatabaseOptions = {}): void {
    if (dbPath === ":memory:") {
      this.permissionReport.skipped = "in-memory";
      return;
    }
    if (process.platform !== "win32") {
      try {
        chmodSync(dirname(dbPath), 0o700);
        this.permissionReport.applied.push("dir:0700");
      } catch { /* 尽力而为 */ }
      for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        try {
          chmodSync(p, 0o600);
          this.permissionReport.applied.push(`${p.endsWith("-wal") ? "wal" : p.endsWith("-shm") ? "shm" : "db"}:0600`);
        } catch { /* 边车文件可能尚未生成 */ }
      }
      return;
    }
    if (options.tightenWindowsAcl === true) {
      const user = process.env.USERNAME;
      if (!user) {
        this.permissionReport.skipped = "win32: no USERNAME";
        return;
      }
      for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        try {
          const child = spawn("icacls", [p, "/inheritance:r", "/grant:r", `${user}:(F)`], {
            stdio: "ignore",
            windowsHide: true,
          });
          child.on("error", () => {});
          if (typeof child.unref === "function") child.unref();
          this.permissionReport.applied.push(`${p.endsWith("-wal") ? "wal" : p.endsWith("-shm") ? "shm" : "db"}:user-only(launched)`);
        } catch { /* 发起失败 */ }
      }
      return;
    }
    this.permissionReport.skipped = "win32: 默认不收窄 ACL（会影响其他身份运行的工具）；需要就设 tightenWindowsAcl: true";
  }

  constructor(dbPath: string, options: DatabaseOptions = {}) {
    this.path = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
    this.tightenPermissions(dbPath, options);
  }

  static inMemory(): CoordinatorDatabase {
    return new CoordinatorDatabase(":memory:");
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        owner_session_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('subagent','job','composite')),
        native_id TEXT,
        native_session_id TEXT,
        title TEXT NOT NULL,
        objective TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'queued','starting','running','waiting_input','cancel_requested',
          'succeeded','failed','cancelled','lost')),
        current_stage TEXT,
        progress_summary TEXT,
        result_summary TEXT,
        error_summary TEXT,
        priority INTEGER NOT NULL DEFAULT 5,
        retry_of TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        children TEXT,          -- JSON TaskId[]
        labels TEXT             -- JSON Record<string,string>
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_conversation ON tasks(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_owner ON tasks(owner_session_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_tasks_native ON tasks(native_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_native_session ON tasks(native_session_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_status_created ON tasks(status, created_at);

      CREATE TABLE IF NOT EXISTS task_events (
        event_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        event_type TEXT NOT NULL,
        payload TEXT,           -- JSON
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id, created_at);

      CREATE TABLE IF NOT EXISTS task_messages (
        message_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        sender TEXT NOT NULL,
        content TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'pending','delivered','undeliverable','cancelled')),
        channel TEXT,
        reason TEXT,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_messages_task ON task_messages(task_id, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_task_key
        ON task_messages(task_id, idempotency_key);
      CREATE INDEX IF NOT EXISTS idx_messages_task ON task_messages(task_id, created_at);

      CREATE TABLE IF NOT EXISTS task_context (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id),
        version INTEGER NOT NULL DEFAULT 1,
        objective TEXT NOT NULL,
        current_stage TEXT,
        done TEXT NOT NULL DEFAULT '[]',        -- JSON string[]
        decisions TEXT NOT NULL DEFAULT '[]',
        changed_files TEXT NOT NULL DEFAULT '[]',
        pending_issues TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS resource_locks (
        resource_key TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        owner_session_id TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        lease_until INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_locks_task ON resource_locks(task_id);

      CREATE TABLE IF NOT EXISTS idempotency (
        scope TEXT NOT NULL,    -- 'notice' | 'message' | 'create'
        key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (scope, key)
      );
    `);
    this.migrateMessagesUnique();
  }

  private migrateMessagesUnique(): void {
    const KEY = "schema.task_messages.unique";
    const TARGET = 3;
    const getVersion = (): number => {
      const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(KEY) as { value: string } | undefined;
      return row ? Number(row.value) : 0;
    };
    const setVersion = (v: number): void => {
      this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(KEY, String(v));
    };
    const inspect = () => {
      const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'task_messages'").get() as { sql?: string } | undefined;
      const sql = String(row?.sql ?? "");
      if (!sql) return { exists: false, hasColumnUnique: false, hasFk: false, hasCheck: false };
      return {
        exists: true,
        hasColumnUnique: /idempotency_key\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(sql),
        hasFk: /REFERENCES\s+tasks\s*\(/i.test(sql),
        hasCheck: /CHECK\s*\(\s*status\s+IN/i.test(sql),
      };
    };
    const st = inspect();
    if (st.exists && !st.hasColumnUnique && st.hasFk && st.hasCheck) {
      if (getVersion() !== TARGET) setVersion(TARGET);
      return;
    }
    if (!st.exists && getVersion() >= TARGET) return;
    if (!st.exists) { setVersion(TARGET); return; }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS task_messages_v2 (
          message_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id),
          sender TEXT NOT NULL,
          content TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN (
            'pending','delivered','undeliverable','cancelled')),
          channel TEXT,
          reason TEXT,
          created_at INTEGER NOT NULL,
          delivered_at INTEGER
        );
      `);
      this.db.exec(`
        INSERT OR IGNORE INTO task_messages_v2
          (message_id, task_id, sender, content, idempotency_key, status, channel, reason, created_at, delivered_at)
        SELECT message_id, task_id, sender, content, idempotency_key, status, channel, reason, created_at, delivered_at
        FROM task_messages;
      `);
      this.db.exec("DROP TABLE task_messages;");
      this.db.exec("ALTER TABLE task_messages_v2 RENAME TO task_messages;");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_messages_task ON task_messages(task_id, created_at);");
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_task_key ON task_messages(task_id, idempotency_key);");
      const after = inspect();
      if (after.hasColumnUnique || !after.hasFk || !after.hasCheck) {
        throw new Error(`迁移后结构仍不完整（unique=${after.hasColumnUnique} fk=${after.hasFk} check=${after.hasCheck}）`);
      }
      setVersion(TARGET);
      this.db.exec("COMMIT");
    } catch (e) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw e;
    }
  }

  // -------------------------------------------------------------------------
  // tasks
  // -------------------------------------------------------------------------

  insertTask(t: ManagedTask): void {
    this.db
      .prepare(
        `INSERT INTO tasks (
           id, conversation_id, owner_session_id, type, native_id, native_session_id,
           title, objective, status, current_stage, progress_summary,
           result_summary, error_summary, priority, retry_of,
           created_at, updated_at, completed_at, children, labels
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        t.id,
        t.conversationId,
        t.ownerSessionId,
        t.type,
        t.nativeId ?? null,
        t.nativeSessionId ?? null,
        t.title,
        t.objective,
        t.status,
        t.currentStage ?? null,
        t.progressSummary ?? null,
        t.resultSummary ?? null,
        t.errorSummary ?? null,
        t.priority,
        t.retryOf ?? null,
        t.createdAt,
        t.updatedAt,
        t.completedAt ?? null,
        t.children ? JSON.stringify(t.children) : null,
        t.labels ? JSON.stringify(t.labels) : null,
      );
  }

  updateTaskFields(
    id: TaskId,
    fields: Partial<
      Pick<
        ManagedTask,
        | "status"
        | "nativeId"
        | "nativeSessionId"
        | "currentStage"
        | "progressSummary"
        | "resultSummary"
        | "errorSummary"
        | "completedAt"
        | "updatedAt"
      >
    >,
  ): void {
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    const map: Record<string, [string, unknown]> = {
      status: ["status", fields.status],
      nativeId: ["native_id", fields.nativeId],
      nativeSessionId: ["native_session_id", fields.nativeSessionId],
      currentStage: ["current_stage", fields.currentStage],
      progressSummary: ["progress_summary", fields.progressSummary],
      resultSummary: ["result_summary", fields.resultSummary],
      errorSummary: ["error_summary", fields.errorSummary],
      completedAt: ["completed_at", fields.completedAt],
      updatedAt: ["updated_at", fields.updatedAt],
    };
    for (const [k, v] of Object.entries(map)) {
      if (v[1] !== undefined) {
        sets.push(`${v[0]} = ?`);
        vals.push(v[1] === null ? null : (v[1] as string | number));
      }
    }
    if (!sets.length) return;
    vals.push(id);
    this.db
      .prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`)
      .run(...vals);
  }

  getTask(id: TaskId): ManagedTask | undefined {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToTask(row) : undefined;
  }

  listTasks(filter: {
    conversationId?: string;
    ownerSessionId?: string;
    statuses?: TaskStatus[];
    type?: string;
    limit?: number;
  }): ManagedTask[] {
    const where: string[] = [];
    const vals: (string | number)[] = [];
    if (filter.conversationId) {
      where.push("conversation_id = ?");
      vals.push(filter.conversationId);
    }
    if (filter.ownerSessionId) {
      where.push("owner_session_id = ?");
      vals.push(filter.ownerSessionId);
    }
    if (filter.statuses?.length) {
      where.push(
        `status IN (${filter.statuses.map(() => "?").join(",")})`,
      );
      vals.push(...filter.statuses);
    }
    if (filter.type) {
      where.push("type = ?");
      vals.push(filter.type);
    }
    const sql = `SELECT * FROM tasks ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY priority ASC, created_at DESC LIMIT ?`;
    vals.push(filter.limit ?? 100);
    const rows = this.db.prepare(sql).all(...vals) as Record<string, unknown>[];
    return rows.map(rowToTask);
  }

  findActiveByNative(nativeId: string, activeStatuses: TaskStatus[], type?: ManagedTask["type"]): ManagedTask | undefined {
    const sid = String(nativeId ?? "");
    if (!sid || !activeStatuses?.length) return undefined;
    const ph = activeStatuses.map(() => "?").join(",");
    const sql = `SELECT * FROM tasks
                 WHERE (native_id = ? OR native_session_id = ?)
                   AND status IN (${ph})
                   ${type ? "AND type = ?" : ""}
                 ORDER BY created_at DESC LIMIT 1`;
    const params: (string | number)[] = [sid, sid, ...activeStatuses];
    if (type) params.push(type);
    const row = this.db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
    return row ? rowToTask(row) : undefined;
  }

  findAllActiveByNative(nativeId: string, activeStatuses: TaskStatus[], type?: ManagedTask["type"]): ManagedTask[] {
    const sid = String(nativeId ?? "");
    if (!sid || !activeStatuses?.length) return [];
    const ph = activeStatuses.map(() => "?").join(",");
    const sql = `SELECT * FROM tasks
                 WHERE (native_id = ? OR native_session_id = ?)
                   AND status IN (${ph})
                   ${type ? "AND type = ?" : ""}
                 ORDER BY created_at DESC`;
    const params: (string | number)[] = [sid, sid, ...activeStatuses];
    if (type) params.push(type);
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map(rowToTask);
  }

  listActive(activeStatuses: TaskStatus[]): ManagedTask[] {
    if (!activeStatuses?.length) return [];
    const ph = activeStatuses.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE status IN (${ph}) ORDER BY created_at DESC`)
      .all(...activeStatuses) as Record<string, unknown>[];
    return rows.map(rowToTask);
  }

  listRecent(limit = 50, ownerSessionId?: string): ManagedTask[] {
    const n = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 50;
    const rows = (ownerSessionId
      ? this.db.prepare("SELECT * FROM tasks WHERE owner_session_id = ? ORDER BY created_at DESC LIMIT ?").all(String(ownerSessionId), n)
      : this.db.prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?").all(n)) as Record<string, unknown>[];
    return rows.map(rowToTask);
  }

  activeTaskCount(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM tasks WHERE status IN ('queued','starting','running','waiting_input','cancel_requested')",
      )
      .get() as { n: number };
    return row.n;
  }

  // -------------------------------------------------------------------------
  // task_events
  // -------------------------------------------------------------------------

  insertEvent(e: TaskEvent): void {
    this.db
      .prepare(
        "INSERT INTO task_events (event_id, task_id, event_type, payload, created_at) VALUES (?,?,?,?,?)",
      )
      .run(e.eventId, e.taskId, e.eventType, e.payload ? JSON.stringify(e.payload) : null, e.createdAt);
  }

  listEvents(taskId: TaskId, limit = 200): TaskEvent[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM task_events WHERE task_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?",
      )
      .all(taskId, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      eventId: r.event_id as string,
      taskId: r.task_id as string,
      eventType: r.event_type as TaskEventType,
      payload: r.payload ? (JSON.parse(r.payload as string) as Record<string, unknown>) : undefined,
      createdAt: r.created_at as number,
    }));
  }

  listRecentEvents(taskId: TaskId, limit = 5): TaskEvent[] {
    const n = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 5;
    const rows = this.db
      .prepare(
        "SELECT * FROM task_events WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .all(taskId, n) as Record<string, unknown>[];
    return rows.reverse().map((r) => ({
      eventId: r.event_id as string,
      taskId: r.task_id as string,
      eventType: r.event_type as TaskEventType,
      payload: r.payload ? (JSON.parse(r.payload as string) as Record<string, unknown>) : undefined,
      createdAt: r.created_at as number,
    }));
  }

  // -------------------------------------------------------------------------
  // task_messages
  // -------------------------------------------------------------------------

  insertMessage(m: AppendedMessage): boolean {
    const res = this.db
      .prepare(
        "INSERT OR IGNORE INTO task_messages (message_id, task_id, sender, content, idempotency_key, status, channel, reason, created_at, delivered_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        m.messageId,
        m.taskId,
        m.sender,
        m.content,
        m.idempotencyKey,
        m.status,
        m.channel ?? null,
        m.reason ?? null,
        m.createdAt,
        m.deliveredAt ?? null,
      );
    return Number(res.changes) === 1;
  }

  updateMessage(
    messageId: string,
    fields: Partial<Pick<AppendedMessage, "status" | "channel" | "reason" | "deliveredAt" | "content">>,
  ): void {
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    if (fields.status !== undefined) { sets.push("status = ?"); vals.push(fields.status); }
    if (fields.channel !== undefined) { sets.push("channel = ?"); vals.push(fields.channel); }
    if (fields.reason !== undefined) { sets.push("reason = ?"); vals.push(fields.reason); }
    if (fields.deliveredAt !== undefined) { sets.push("delivered_at = ?"); vals.push(fields.deliveredAt); }
    if (fields.content !== undefined) { sets.push("content = ?"); vals.push(fields.content); }
    if (!sets.length) return;
    vals.push(messageId);
    this.db.prepare(`UPDATE task_messages SET ${sets.join(", ")} WHERE message_id = ?`).run(...vals);
  }

  findTaskByNativeSessionOtherOwner(nativeSessionId: string, ownerSessionId?: string): ManagedTask | undefined {
    if (!nativeSessionId) return undefined;
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE native_session_id = ? AND owner_session_id != '' AND owner_session_id != ? LIMIT 1")
      .get(String(nativeSessionId), String(ownerSessionId ?? "")) as Record<string, unknown> | undefined;
    return row ? rowToTask(row) : undefined;
  }

  checkpoint(): void {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch { /* ignore */ }
  }

  deleteMessage(messageId: string): number {
    const res = this.db.prepare("DELETE FROM task_messages WHERE message_id = ?").run(messageId);
    return Number(res.changes);
  }

  listPendingMessages(taskId: TaskId): AppendedMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM task_messages WHERE task_id = ? AND status = 'pending' ORDER BY created_at ASC")
      .all(taskId) as Record<string, unknown>[];
    return rows.map((r) => ({
      messageId: r.message_id as string,
      taskId: r.task_id as string,
      sender: r.sender as string,
      content: r.content as string,
      idempotencyKey: r.idempotency_key as string,
      status: r.status as AppendedMessage["status"],
      channel: (r.channel as AppendedMessage["channel"]) ?? undefined,
      reason: (r.reason as string) ?? undefined,
      createdAt: r.created_at as number,
      deliveredAt: (r.delivered_at as number) ?? undefined,
    }));
  }

  listMessages(taskId: TaskId): AppendedMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM task_messages WHERE task_id = ? ORDER BY created_at ASC")
      .all(taskId) as Record<string, unknown>[];
    return rows.map((r) => ({
      messageId: r.message_id as string,
      taskId: r.task_id as string,
      sender: r.sender as string,
      content: r.content as string,
      idempotencyKey: r.idempotency_key as string,
      status: r.status as AppendedMessage["status"],
      channel: (r.channel as AppendedMessage["channel"]) ?? undefined,
      reason: (r.reason as string) ?? undefined,
      createdAt: r.created_at as number,
      deliveredAt: (r.deliveredAt as number) ?? (r.delivered_at as number) ?? undefined,
    }));
  }

  // -------------------------------------------------------------------------
  // task_context
  // -------------------------------------------------------------------------

  insertContext(c: TaskContext): void {
    this.db
      .prepare(
        "INSERT INTO task_context (task_id, version, objective, current_stage, done, decisions, changed_files, pending_issues, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run(
        c.taskId,
        c.version,
        c.objective,
        c.currentStage ?? null,
        JSON.stringify(c.done),
        JSON.stringify(c.decisions),
        JSON.stringify(c.changedFiles),
        JSON.stringify(c.pendingIssues),
        c.updatedAt,
      );
  }

  getContext(taskId: TaskId): (TaskContext & { version: number }) | undefined {
    const row = this.db
      .prepare("SELECT * FROM task_context WHERE task_id = ?")
      .get(taskId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      taskId: row.task_id as string,
      version: row.version as number,
      objective: row.objective as string,
      currentStage: (row.current_stage as string) ?? undefined,
      done: JSON.parse(row.done as string) as string[],
      decisions: JSON.parse(row.decisions as string) as string[],
      changedFiles: JSON.parse(row.changed_files as string) as string[],
      pendingIssues: JSON.parse(row.pending_issues as string) as string[],
      updatedAt: row.updated_at as number,
    };
  }

  /**
   * 带版本校验的整存整取更新: version 不符返回 false（并发冲突）。
   * expectedVersion === 0 表示首写（库里还没有该任务的 context 行），
   * 走 INSERT 落 version=1；已有行则 UPDATE 校验 version。
   */
  updateContextOptimistic(
    expectedVersion: number,
    c: TaskContext,
  ): boolean {
    if (expectedVersion === 0) {
      const res = this.db
        .prepare(
          "INSERT OR IGNORE INTO task_context (task_id, version, objective, current_stage, done, decisions, changed_files, pending_issues, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
        )
        .run(
          c.taskId,
          1,
          c.objective,
          c.currentStage ?? null,
          JSON.stringify(c.done),
          JSON.stringify(c.decisions),
          JSON.stringify(c.changedFiles),
          JSON.stringify(c.pendingIssues),
          c.updatedAt,
        );
      return Number(res.changes) === 1;
    }
    const res = this.db
      .prepare(
        `UPDATE task_context SET version=?, objective=?, current_stage=?, done=?, decisions=?,
         changed_files=?, pending_issues=?, updated_at=? WHERE task_id=? AND version=?`,
      )
      .run(
        expectedVersion + 1,
        c.objective,
        c.currentStage ?? null,
        JSON.stringify(c.done),
        JSON.stringify(c.decisions),
        JSON.stringify(c.changedFiles),
        JSON.stringify(c.pendingIssues),
        c.updatedAt,
        c.taskId,
        expectedVersion,
      );
    return Number(res.changes) === 1;
  }

  // -------------------------------------------------------------------------
  // resource_locks
  // -------------------------------------------------------------------------

  tryAcquireLock(lock: ResourceLock): boolean {
    // 过期租约可被接管: DELETE 后再 INSERT, 包在事务里。
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("DELETE FROM resource_locks WHERE resource_key = ? AND lease_until < ?")
        .run(lock.resourceKey, lock.acquiredAt);
      const res = this.db
        .prepare(
          "INSERT OR IGNORE INTO resource_locks (resource_key, task_id, owner_session_id, acquired_at, lease_until) VALUES (?,?,?,?,?)",
        )
        .run(lock.resourceKey, lock.taskId, lock.ownerSessionId, lock.acquiredAt, lock.leaseUntil);
      this.db.exec("COMMIT");
      return Number(res.changes) === 1;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  releaseLocksForTask(taskId: TaskId): number {
    const res = this.db
      .prepare("DELETE FROM resource_locks WHERE task_id = ?")
      .run(taskId);
    return Number(res.changes);
  }

  renewLock(resourceKey: string, taskId: TaskId, leaseUntil: number): boolean {
    const res = this.db
      .prepare(
        "UPDATE resource_locks SET lease_until = ? WHERE resource_key = ? AND task_id = ?",
      )
      .run(leaseUntil, resourceKey, taskId);
    return Number(res.changes) === 1;
  }

  listLocks(): ResourceLock[] {
    const rows = this.db.prepare("SELECT * FROM resource_locks").all() as Record<string, unknown>[];
    return rows.map((r) => ({
      resourceKey: r.resource_key as string,
      taskId: r.task_id as string,
      ownerSessionId: r.owner_session_id as string,
      acquiredAt: r.acquired_at as number,
      leaseUntil: r.lease_until as number,
    }));
  }

  // -------------------------------------------------------------------------
  // 幂等
  // -------------------------------------------------------------------------

  /** 幂等登记: 首次登记返回 true, 重复登记返回 false。 */
  claimIdempotency(scope: string, key: string, now: number): boolean {
    const res = this.db
      .prepare("INSERT OR IGNORE INTO idempotency (scope, key, created_at) VALUES (?,?,?)")
      .run(scope, key, now);
    return Number(res.changes) === 1;
  }

  // -------------------------------------------------------------------------
  // 维护
  // -------------------------------------------------------------------------

  purgeHistoryOlderThan(cutoff: number): { tasks: number; events: number; idempotency: number } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const expired = this.db
        .prepare(
          "SELECT id FROM tasks WHERE status IN ('succeeded','failed','cancelled','lost') AND completed_at IS NOT NULL AND completed_at < ?",
        )
        .all(cutoff) as { id: string }[];
      let tasks = 0;
      let events = 0;
      for (const { id } of expired) {
        events += Number(this.db.prepare("DELETE FROM task_events WHERE task_id = ?").run(id).changes);
        this.db.prepare("DELETE FROM task_messages WHERE task_id = ?").run(id);
        this.db.prepare("DELETE FROM task_context WHERE task_id = ?").run(id);
        this.db.prepare("DELETE FROM resource_locks WHERE task_id = ?").run(id);
        tasks += Number(this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id).changes);
      }
      const idem = Number(this.db.prepare("DELETE FROM idempotency WHERE created_at < ?").run(cutoff).changes);
      this.db.exec("COMMIT");
      return { tasks, events, idempotency: idem };
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  stats(): { tasks: number; active: number; events: number; messages: number; pendingMessages: number; idempotency: number } {
    const one = (sql: string): number => {
      try {
        const r = this.db.prepare(sql).get() as { n?: number } | undefined;
        return Number(r?.n ?? 0);
      } catch {
        return 0;
      }
    };
    return {
      tasks: one("SELECT COUNT(*) AS n FROM tasks"),
      active: one("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('queued','starting','running','waiting_input','cancel_requested')"),
      events: one("SELECT COUNT(*) AS n FROM task_events"),
      messages: one("SELECT COUNT(*) AS n FROM task_messages"),
      pendingMessages: one("SELECT COUNT(*) AS n FROM task_messages WHERE status = 'pending'"),
      idempotency: one("SELECT COUNT(*) AS n FROM idempotency"),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch { /* ignore */ }
    try {
      this.db.close();
    } catch { /* ignore */ }
  }
}

function rowToTask(r: Record<string, unknown>): ManagedTask {
  return {
    id: r.id as string,
    conversationId: r.conversation_id as string,
    ownerSessionId: r.owner_session_id as string,
    type: r.type as ManagedTask["type"],
    nativeId: (r.native_id as string) ?? undefined,
    nativeSessionId: (r.native_session_id as string) ?? undefined,
    title: r.title as string,
    objective: r.objective as string,
    status: r.status as TaskStatus,
    currentStage: (r.current_stage as string) ?? undefined,
    progressSummary: (r.progress_summary as string) ?? undefined,
    resultSummary: (r.result_summary as string) ?? undefined,
    errorSummary: (r.error_summary as string) ?? undefined,
    priority: r.priority as number,
    retryOf: (r.retry_of as string) ?? undefined,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
    completedAt: (r.completed_at as number) ?? undefined,
    children: r.children ? (JSON.parse(r.children as string) as TaskId[]) : undefined,
    labels: r.labels ? (JSON.parse(r.labels as string) as Record<string, string>) : undefined,
  };
}
