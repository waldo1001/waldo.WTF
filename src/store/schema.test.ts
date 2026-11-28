import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  CURRENT_SCHEMA_VERSION,
  ACCOUNTS_FIRST_SEEN_MIGRATION,
  MAIL_STATE_MIGRATION,
  THREAD_NAVIGATION_MIGRATION,
  applyMigrations,
} from "./schema.js";
import { hashToken } from "../auth/oauth/token-hash.js";

function userVersion(db: Database.Database): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  return row.user_version;
}

function objectNames(db: Database.Database, type: "table" | "index"): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all(type) as { name: string }[]
  ).map((r) => r.name);
}

describe("schema / applyMigrations", () => {
  it("advances a fresh db from user_version 0 to CURRENT_SCHEMA_VERSION", () => {
    const db = new Database(":memory:");
    expect(userVersion(db)).toBe(0);
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    expect(CURRENT_SCHEMA_VERSION).toBe(25);
  });

  it("creates all four tables and expected indices", () => {
    const db = new Database(":memory:");
    applyMigrations(db);

    const tables = objectNames(db, "table");
    expect(tables).toEqual(
      expect.arrayContaining(["messages", "sync_state", "sync_log", "accounts"]),
    );

    const indices = objectNames(db, "index");
    expect(indices).toEqual(
      expect.arrayContaining([
        "idx_messages_sent_at",
        "idx_messages_account_source",
        "idx_sync_log_ts",
      ]),
    );
  });

  it("is idempotent — second call is a no-op", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    db.prepare(
      "INSERT INTO accounts (username, display_name, tenant_id, added_at) VALUES (?, ?, ?, ?)",
    ).run("a@example.test", "A", "t1", 1_700_000_000_000);

    expect(() => applyMigrations(db)).not.toThrow();
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);

    const count = (
      db.prepare("SELECT COUNT(*) AS n FROM accounts").get() as { n: number }
    ).n;
    expect(count).toBe(1);
  });

  it("sync_log.status CHECK rejects unknown values", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const insert = db.prepare(
      "INSERT INTO sync_log (ts, account, source, status, messages_added, error_message) VALUES (?, ?, ?, ?, ?, ?)",
    );
    expect(() =>
      insert.run(1, "a@example.test", "outlook", "pending", 0, null),
    ).toThrow();
    expect(() =>
      insert.run(2, "a@example.test", "outlook", "ok", 5, null),
    ).not.toThrow();
    expect(() =>
      insert.run(3, "a@example.test", "outlook", "error", null, "boom"),
    ).not.toThrow();
  });

  it("accounts.username is PRIMARY KEY — duplicate raw insert rejects", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const insert = db.prepare(
      "INSERT INTO accounts (username, display_name, tenant_id, added_at) VALUES (?, ?, ?, ?)",
    );
    insert.run("a@example.test", "A", "t1", 1);
    expect(() => insert.run("a@example.test", "A2", "t1", 2)).toThrow();
  });
});

function insertMessageRow(
  db: Database.Database,
  overrides: {
    id: string;
    body?: string | null;
    threadName?: string | null;
    senderName?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO messages (
      id, source, account, native_id, thread_name, sender_name,
      sent_at, imported_at, body
    ) VALUES (?, 'outlook', 'a@example.test', ?, ?, ?, ?, ?, ?)`,
  ).run(
    overrides.id,
    `native-${overrides.id}`,
    overrides.threadName ?? null,
    overrides.senderName ?? null,
    1_700_000_000_000,
    1_700_000_000_000,
    overrides.body ?? null,
  );
}

function ftsRowidsMatching(db: Database.Database, query: string): number[] {
  return (
    db
      .prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?")
      .all(query) as { rowid: number }[]
  ).map((r) => r.rowid);
}

describe("schema / FTS5 (migration 2)", () => {
  it("creates messages_fts virtual table and ai/ad/au triggers", () => {
    const db = new Database(":memory:");
    applyMigrations(db);

    const tables = objectNames(db, "table");
    expect(tables).toContain("messages_fts");

    const triggers = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((r) => r.name);
    expect(triggers).toEqual(
      expect.arrayContaining(["messages_ai", "messages_ad", "messages_au"]),
    );
  });

  it("is idempotent at v2 — second call leaves the FTS index unchanged", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insertMessageRow(db, { id: "1", body: "lorem ipsum dolor" });

    const before = (
      db.prepare("SELECT COUNT(*) AS n FROM messages_fts").get() as {
        n: number;
      }
    ).n;
    expect(() => applyMigrations(db)).not.toThrow();
    const after = (
      db.prepare("SELECT COUNT(*) AS n FROM messages_fts").get() as {
        n: number;
      }
    ).n;
    expect(after).toBe(before);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("backfills existing messages rows when upgrading from v1 to v2", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        account TEXT NOT NULL,
        native_id TEXT NOT NULL,
        thread_id TEXT,
        thread_name TEXT,
        sender_name TEXT,
        sender_email TEXT,
        sent_at INTEGER NOT NULL,
        imported_at INTEGER NOT NULL,
        is_read INTEGER,
        body TEXT,
        body_html TEXT,
        raw_json TEXT
      );
      CREATE TABLE sync_state (
        account TEXT NOT NULL,
        source TEXT NOT NULL,
        delta_token TEXT,
        last_sync_at INTEGER,
        PRIMARY KEY (account, source)
      );
      CREATE TABLE sync_log (
        ts INTEGER NOT NULL,
        account TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('ok','error')),
        messages_added INTEGER,
        error_message TEXT
      );
      CREATE TABLE accounts (
        username TEXT PRIMARY KEY,
        display_name TEXT,
        tenant_id TEXT,
        added_at INTEGER NOT NULL
      );
      PRAGMA user_version = 1;
    `);
    insertMessageRow(db, {
      id: "preexisting",
      body: "alpha bravo charlie",
      threadName: "Project Delta",
      senderName: "Eric",
    });

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const count = (
      db.prepare("SELECT COUNT(*) AS n FROM messages_fts").get() as {
        n: number;
      }
    ).n;
    expect(count).toBe(1);
    expect(ftsRowidsMatching(db, "bravo")).toHaveLength(1);
    expect(ftsRowidsMatching(db, "Delta")).toHaveLength(1);
    expect(ftsRowidsMatching(db, "Eric")).toHaveLength(1);
  });

  it("insert trigger reflects new messages into the FTS index", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insertMessageRow(db, { id: "1", body: "kangaroo platypus" });
    expect(ftsRowidsMatching(db, "kangaroo")).toHaveLength(1);
    expect(ftsRowidsMatching(db, "platypus")).toHaveLength(1);
    expect(ftsRowidsMatching(db, "absent")).toHaveLength(0);
  });

  it("delete trigger removes rows from the FTS index", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insertMessageRow(db, { id: "1", body: "kangaroo platypus" });
    db.prepare("DELETE FROM messages WHERE id = ?").run("1");
    expect(ftsRowidsMatching(db, "kangaroo")).toHaveLength(0);
  });

  it("update trigger refreshes the FTS index when body changes", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insertMessageRow(db, { id: "1", body: "kangaroo platypus" });
    db.prepare("UPDATE messages SET body = ? WHERE id = ?").run(
      "wombat echidna",
      "1",
    );
    expect(ftsRowidsMatching(db, "kangaroo")).toHaveLength(0);
    expect(ftsRowidsMatching(db, "wombat")).toHaveLength(1);
  });
});

describe("schema / Teams columns (migration 3)", () => {
  function hasColumn(db: Database.Database, table: string, column: string): boolean {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    return rows.some((r) => r.name === column);
  }

  it("adds chat_type, reply_to_id, mentions_json columns to messages on v2→v3", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(hasColumn(db, "messages", "chat_type")).toBe(true);
    expect(hasColumn(db, "messages", "reply_to_id")).toBe(true);
    expect(hasColumn(db, "messages", "mentions_json")).toBe(true);
  });

  it("preserves v2 data across the v3 migration", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insertMessageRow(db, { id: "survivor", body: "pre-v3" });
    applyMigrations(db);
    const row = db
      .prepare("SELECT id, body, chat_type, reply_to_id, mentions_json FROM messages WHERE id = ?")
      .get("survivor") as {
      id: string;
      body: string;
      chat_type: string | null;
      reply_to_id: string | null;
      mentions_json: string | null;
    };
    expect(row.id).toBe("survivor");
    expect(row.body).toBe("pre-v3");
    expect(row.chat_type).toBeNull();
    expect(row.reply_to_id).toBeNull();
    expect(row.mentions_json).toBeNull();
  });

  it("upgrades a pre-existing v2 database to v3 and keeps rows intact", () => {
    const db = new Database(":memory:");
    // Simulate a v2 db by running migrations, inserting, then dropping user_version back (cheat: use current schema).
    applyMigrations(db);
    insertMessageRow(db, { id: "before-v3", body: "rows survive" });
    db.exec("PRAGMA user_version = 2");
    // Also simulate lack of new columns by dropping and recreating messages without them.
    db.exec(`
      CREATE TABLE _msg_old AS SELECT
        id, source, account, native_id, thread_id, thread_name,
        sender_name, sender_email, sent_at, imported_at, is_read,
        body, body_html, raw_json
      FROM messages;
      DROP TABLE messages;
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        account TEXT NOT NULL,
        native_id TEXT NOT NULL,
        thread_id TEXT,
        thread_name TEXT,
        sender_name TEXT,
        sender_email TEXT,
        sent_at INTEGER NOT NULL,
        imported_at INTEGER NOT NULL,
        is_read INTEGER,
        body TEXT,
        body_html TEXT,
        raw_json TEXT
      );
      INSERT INTO messages SELECT * FROM _msg_old;
      DROP TABLE _msg_old;
      DROP TABLE IF EXISTS chat_cursors;
    `);

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    expect(hasColumn(db, "messages", "chat_type")).toBe(true);
    const n = (
      db.prepare("SELECT COUNT(*) AS n FROM messages WHERE id = ?").get(
        "before-v3",
      ) as { n: number }
    ).n;
    expect(n).toBe(1);
  });

  it("is idempotent at v3", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });
});

describe("schema / chat_cursors (migration 4)", () => {
  function hasColumn(
    db: Database.Database,
    table: string,
    column: string,
  ): boolean {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    return rows.some((r) => r.name === column);
  }

  it("creates chat_cursors table with composite primary key on v3→v4", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const tables = objectNames(db, "table");
    expect(tables).toContain("chat_cursors");
    expect(hasColumn(db, "chat_cursors", "account")).toBe(true);
    expect(hasColumn(db, "chat_cursors", "chat_id")).toBe(true);
    expect(hasColumn(db, "chat_cursors", "cursor")).toBe(true);
  });

  it("chat_cursors primary key rejects a duplicate (account, chat_id)", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const insert = db.prepare(
      "INSERT INTO chat_cursors (account, chat_id, cursor) VALUES (?, ?, ?)",
    );
    insert.run("a@example.test", "chat-1", "2026-04-13T10:00:00.000Z");
    expect(() =>
      insert.run("a@example.test", "chat-1", "2026-04-13T11:00:00.000Z"),
    ).toThrow();
  });

  it("preserves v3 data across the v4 migration", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insertMessageRow(db, { id: "survivor", body: "pre-v4" });
    applyMigrations(db);
    const n = (
      db
        .prepare("SELECT COUNT(*) AS n FROM messages WHERE id = ?")
        .get("survivor") as { n: number }
    ).n;
    expect(n).toBe(1);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("upgrades a pre-existing v3 database to v4 and keeps rows intact", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insertMessageRow(db, { id: "before-v4", body: "rows survive" });
    db.exec("PRAGMA user_version = 3");
    // chat_cursors does not exist yet in this simulated v3 state.
    db.exec("DROP TABLE IF EXISTS chat_cursors");

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const tables = objectNames(db, "table");
    expect(tables).toContain("chat_cursors");
    const n = (
      db
        .prepare("SELECT COUNT(*) AS n FROM messages WHERE id = ?")
        .get("before-v4") as { n: number }
    ).n;
    expect(n).toBe(1);
  });

  it("is idempotent at v4", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });
});

describe("schema / chat_cursors column rename (migration 5)", () => {
  function hasColumn(
    db: Database.Database,
    table: string,
    column: string,
  ): boolean {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    return rows.some((r) => r.name === column);
  }

  it("renames last_modified_iso → cursor on v4→v5", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(hasColumn(db, "chat_cursors", "cursor")).toBe(true);
    expect(hasColumn(db, "chat_cursors", "last_modified_iso")).toBe(false);
  });

  it("preserves row data across the v4→v5 rename", () => {
    const db = new Database(":memory:");
    // Simulate v4 state: create the old table shape explicitly, seed data, set version.
    db.exec(`
      CREATE TABLE chat_cursors (
        account TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        last_modified_iso TEXT NOT NULL,
        PRIMARY KEY (account, chat_id)
      );
      PRAGMA user_version = 4;
    `);
    db.prepare(
      "INSERT INTO chat_cursors (account, chat_id, last_modified_iso) VALUES (?, ?, ?)",
    ).run("a@example.test", "chat-1", "2026-04-13T10:00:00.000Z");

    // Fresh db with the rest of the schema so applyMigrations doesn't error out.
    db.exec(`
      CREATE TABLE messages (id TEXT PRIMARY KEY, source TEXT NOT NULL, account TEXT NOT NULL, native_id TEXT NOT NULL, thread_id TEXT, thread_name TEXT, sender_name TEXT, sender_email TEXT, sent_at INTEGER NOT NULL, imported_at INTEGER NOT NULL, is_read INTEGER, body TEXT, body_html TEXT, raw_json TEXT, chat_type TEXT, reply_to_id TEXT, mentions_json TEXT);
      CREATE TABLE sync_state (account TEXT NOT NULL, source TEXT NOT NULL, delta_token TEXT, last_sync_at INTEGER, PRIMARY KEY (account, source));
      CREATE TABLE sync_log (ts INTEGER NOT NULL, account TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('ok','error')), messages_added INTEGER, error_message TEXT);
      CREATE TABLE accounts (username TEXT PRIMARY KEY, display_name TEXT, tenant_id TEXT, added_at INTEGER NOT NULL);
    `);

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    expect(hasColumn(db, "chat_cursors", "cursor")).toBe(true);
    const row = db
      .prepare("SELECT account, chat_id, cursor FROM chat_cursors")
      .get() as { account: string; chat_id: string; cursor: string };
    expect(row.cursor).toBe("2026-04-13T10:00:00.000Z");
  });

  it("is idempotent at the current schema version", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("migrates an existing v5 db to v6 preserving rows and FTS index", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, account TEXT NOT NULL,
        native_id TEXT NOT NULL, thread_id TEXT, thread_name TEXT,
        sender_name TEXT, sender_email TEXT, sent_at INTEGER NOT NULL,
        imported_at INTEGER NOT NULL, is_read INTEGER, body TEXT,
        body_html TEXT, raw_json TEXT, chat_type TEXT, reply_to_id TEXT,
        mentions_json TEXT
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(
        body, thread_name, sender_name, content='messages', content_rowid='rowid'
      );
      CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, body, thread_name, sender_name)
        VALUES (new.rowid, new.body, new.thread_name, new.sender_name);
      END;
      INSERT INTO messages (id, source, account, native_id, sent_at, imported_at, body, thread_name)
      VALUES ('x', 'outlook', 'a', 'n', 0, 0, 'kangaroo', 'subj');
      PRAGMA user_version = 5;
    `);
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const row = db.prepare("SELECT id, body FROM messages").get() as {
      id: string;
      body: string;
    };
    expect(row).toEqual({ id: "x", body: "kangaroo" });
    const hit = db
      .prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'kangaroo'")
      .all();
    expect(hit).toHaveLength(1);
  });
});

describe("schema / oauth_access_tokens (migration 9)", () => {
  function hasColumn(
    db: Database.Database,
    table: string,
    column: string,
  ): boolean {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    return rows.some((r) => r.name === column);
  }

  it("creates oauth_access_tokens table on v8→v9", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const tables = objectNames(db, "table");
    expect(tables).toContain("oauth_access_tokens");
    expect(hasColumn(db, "oauth_access_tokens", "access_token")).toBe(true);
    expect(hasColumn(db, "oauth_access_tokens", "refresh_token")).toBe(true);
    expect(hasColumn(db, "oauth_access_tokens", "client_id")).toBe(true);
    expect(hasColumn(db, "oauth_access_tokens", "access_expires_at")).toBe(true);
    expect(hasColumn(db, "oauth_access_tokens", "refresh_expires_at")).toBe(true);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("oauth_access_tokens PRIMARY KEY rejects duplicate access_token", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    db.prepare(
      "INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)",
    ).run("c1", null, '["https://claude.ai/cb"]', 0);
    const insert = db.prepare(
      "INSERT INTO oauth_access_tokens (access_token, refresh_token, client_id, scope, access_expires_at, refresh_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run("at-1", "rt-1", "c1", "mcp", 1e12, 1e12, 0);
    expect(() => insert.run("at-1", "rt-2", "c1", "mcp", 1e12, 1e12, 0)).toThrow();
  });

  it("v8→v9 preserves oauth_clients and oauth_auth_codes data", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    db.prepare(
      "INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)",
    ).run("survivor", null, '["https://claude.ai/cb"]', 0);
    db.exec("PRAGMA user_version = 8");
    db.exec("DROP TABLE IF EXISTS oauth_access_tokens");
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const tables = objectNames(db, "table");
    expect(tables).toContain("oauth_access_tokens");
    const n = (
      db
        .prepare("SELECT COUNT(*) AS n FROM oauth_clients WHERE client_id = ?")
        .get("survivor") as { n: number }
    ).n;
    expect(n).toBe(1);
  });

  it("is idempotent at v9 (current schema)", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });
});

describe("schema / oauth_auth_codes (migration 8)", () => {
  function hasColumn(
    db: Database.Database,
    table: string,
    column: string,
  ): boolean {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    return rows.some((r) => r.name === column);
  }

  it("creates oauth_auth_codes table on v7→v8", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const tables = objectNames(db, "table");
    expect(tables).toContain("oauth_auth_codes");
    expect(hasColumn(db, "oauth_auth_codes", "code")).toBe(true);
    expect(hasColumn(db, "oauth_auth_codes", "client_id")).toBe(true);
    expect(hasColumn(db, "oauth_auth_codes", "redirect_uri")).toBe(true);
    expect(hasColumn(db, "oauth_auth_codes", "code_challenge")).toBe(true);
    expect(hasColumn(db, "oauth_auth_codes", "state")).toBe(true);
    expect(hasColumn(db, "oauth_auth_codes", "expires_at")).toBe(true);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("oauth_auth_codes PRIMARY KEY rejects duplicate code on raw insert", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    db.prepare(
      "INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)",
    ).run("c1", null, '["https://claude.ai/cb"]', 0);
    const insert = db.prepare(
      "INSERT INTO oauth_auth_codes (code, client_id, redirect_uri, scope, code_challenge, state, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run("code-1", "c1", "https://claude.ai/cb", "mcp", "ch", null, 1e12, 0);
    expect(() =>
      insert.run("code-1", "c1", "https://claude.ai/cb", "mcp", "ch", null, 1e12, 0),
    ).toThrow();
  });

  it("v7→v8 preserves oauth_clients data", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    db.prepare(
      "INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)",
    ).run("survivor", null, '["https://claude.ai/cb"]', 0);
    db.exec("PRAGMA user_version = 7");
    db.exec("DROP TABLE IF EXISTS oauth_auth_codes");
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const n = (
      db
        .prepare("SELECT COUNT(*) AS n FROM oauth_clients WHERE client_id = ?")
        .get("survivor") as { n: number }
    ).n;
    expect(n).toBe(1);
  });

  it("is idempotent at v8 (current schema)", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });
});

describe("schema / oauth_clients (migration 7)", () => {
  function hasColumn(
    db: Database.Database,
    table: string,
    column: string,
  ): boolean {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    return rows.some((r) => r.name === column);
  }

  it("creates oauth_clients table on v6→v7", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const tables = objectNames(db, "table");
    expect(tables).toContain("oauth_clients");
    expect(hasColumn(db, "oauth_clients", "client_id")).toBe(true);
    expect(hasColumn(db, "oauth_clients", "client_name")).toBe(true);
    expect(hasColumn(db, "oauth_clients", "redirect_uris_json")).toBe(true);
    expect(hasColumn(db, "oauth_clients", "created_at")).toBe(true);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("oauth_clients PRIMARY KEY rejects duplicate client_id on raw insert", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const insert = db.prepare(
      "INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)",
    );
    insert.run(
      "client-1",
      "Claude",
      '["https://claude.ai/cb"]',
      1_700_000_000_000,
    );
    expect(() =>
      insert.run(
        "client-1",
        "Other",
        '["https://other.example/cb"]',
        1_700_000_000_001,
      ),
    ).toThrow();
  });

  it("upgrades a pre-existing v6 database to v7 preserving messages rows", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insertMessageRow(db, { id: "before-v7", body: "rows survive v7" });
    db.exec("PRAGMA user_version = 6");
    db.exec("DROP TABLE IF EXISTS oauth_clients");

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const tables = objectNames(db, "table");
    expect(tables).toContain("oauth_clients");
    const n = (
      db
        .prepare("SELECT COUNT(*) AS n FROM messages WHERE id = ?")
        .get("before-v7") as { n: number }
    ).n;
    expect(n).toBe(1);
  });

  it("is idempotent at the current schema version (from v7 base)", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });
});

describe("schema / sent-items support (migration 11)", () => {
  function hasColumn(
    db: Database.Database,
    table: string,
    column: string,
  ): boolean {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    return rows.some((r) => r.name === column);
  }

  it("adds from_me column to messages with default 0", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(hasColumn(db, "messages", "from_me")).toBe(true);

    insertMessageRow(db, { id: "m1", body: "hi" });
    const row = db
      .prepare("SELECT from_me FROM messages WHERE id = ?")
      .get("m1") as { from_me: number };
    expect(row.from_me).toBe(0);
  });

  it("adds folder column to sync_state with default ''", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(hasColumn(db, "sync_state", "folder")).toBe(true);

    db.prepare(
      "INSERT INTO sync_state (account, source, delta_token, last_sync_at) VALUES (?, ?, ?, ?)",
    ).run("a@example.test", "outlook", "tok", 1);
    const row = db
      .prepare(
        "SELECT folder FROM sync_state WHERE account = ? AND source = ?",
      )
      .get("a@example.test", "outlook") as { folder: string };
    expect(row.folder).toBe("");
  });

  it("sync_state PK is (account, source, folder) — same (account, source) allowed for different folder", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const insert = db.prepare(
      "INSERT INTO sync_state (account, source, delta_token, last_sync_at, folder) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run("a@example.test", "outlook", "tok-inbox", 1, "");
    expect(() =>
      insert.run("a@example.test", "outlook", "tok-sent", 2, "sentitems"),
    ).not.toThrow();
    // But duplicate (account, source, folder) still rejects.
    expect(() =>
      insert.run("a@example.test", "outlook", "tok-dup", 3, ""),
    ).toThrow();
  });

  it("upgrades a pre-existing v10 database to v11 preserving messages + sync_state data", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insertMessageRow(db, { id: "before-v11", body: "rows survive" });
    db.prepare(
      "INSERT INTO sync_state (account, source, delta_token, last_sync_at) VALUES (?, ?, ?, ?)",
    ).run("a@example.test", "outlook", "existing-token", 42);
    db.exec("PRAGMA user_version = 10");
    // Simulate a v10 schema where from_me + folder do not exist yet.
    db.exec(`
      CREATE TABLE _msg_old AS SELECT
        id, source, account, native_id, thread_id, thread_name,
        sender_name, sender_email, sent_at, imported_at, is_read,
        body, body_html, raw_json, chat_type, reply_to_id, mentions_json
      FROM messages;
      DROP TABLE messages;
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, account TEXT NOT NULL,
        native_id TEXT NOT NULL, thread_id TEXT, thread_name TEXT,
        sender_name TEXT, sender_email TEXT, sent_at INTEGER NOT NULL,
        imported_at INTEGER NOT NULL, is_read INTEGER, body TEXT,
        body_html TEXT, raw_json TEXT, chat_type TEXT, reply_to_id TEXT,
        mentions_json TEXT
      );
      INSERT INTO messages SELECT * FROM _msg_old;
      DROP TABLE _msg_old;

      CREATE TABLE _ss_old AS SELECT account, source, delta_token, last_sync_at
      FROM sync_state;
      DROP TABLE sync_state;
      CREATE TABLE sync_state (
        account TEXT NOT NULL, source TEXT NOT NULL,
        delta_token TEXT, last_sync_at INTEGER,
        PRIMARY KEY (account, source)
      );
      INSERT INTO sync_state SELECT * FROM _ss_old;
      DROP TABLE _ss_old;
    `);

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    expect(hasColumn(db, "messages", "from_me")).toBe(true);
    expect(hasColumn(db, "sync_state", "folder")).toBe(true);

    const msgRow = db
      .prepare("SELECT id, from_me FROM messages WHERE id = ?")
      .get("before-v11") as { id: string; from_me: number };
    expect(msgRow.id).toBe("before-v11");
    expect(msgRow.from_me).toBe(0);

    const ssRow = db
      .prepare(
        "SELECT delta_token, folder FROM sync_state WHERE account = ? AND source = ?",
      )
      .get("a@example.test", "outlook") as {
      delta_token: string;
      folder: string;
    };
    expect(ssRow.delta_token).toBe("existing-token");
    expect(ssRow.folder).toBe("");
  });

  it("is idempotent at v11 (current schema)", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });
});

describe("schema / steering_rules (migration 10)", () => {
  function hasColumn(
    db: Database.Database,
    table: string,
    column: string,
  ): boolean {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    return rows.some((r) => r.name === column);
  }

  it("creates steering_rules table on v9→v10", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const tables = objectNames(db, "table");
    expect(tables).toContain("steering_rules");
    for (const col of [
      "id",
      "rule_type",
      "pattern",
      "source",
      "account",
      "reason",
      "enabled",
      "created_at",
    ]) {
      expect(hasColumn(db, "steering_rules", col)).toBe(true);
    }
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("creates steering_rules indices (enabled+type and dedupe)", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const indices = objectNames(db, "index");
    expect(indices).toEqual(
      expect.arrayContaining(["idx_steering_enabled_type", "idx_steering_dedupe"]),
    );
  });

  it("steering_rules.rule_type CHECK rejects unknown values", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const insert = db.prepare(
      "INSERT INTO steering_rules (rule_type, pattern, enabled, created_at) VALUES (?, ?, ?, ?)",
    );
    expect(() => insert.run("bogus_type", "foo", 1, 0)).toThrow();
    expect(() => insert.run("sender_email", "foo@bar.com", 1, 0)).not.toThrow();
  });

  it("steering_rules dedupe unique index rejects duplicates across NULL scope", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const insert = db.prepare(
      "INSERT INTO steering_rules (rule_type, pattern, source, account, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    insert.run("sender_email", "foo@bar.com", null, null, 1, 0);
    expect(() =>
      insert.run("sender_email", "foo@bar.com", null, null, 1, 1),
    ).toThrow();
    // Different scope should be allowed.
    expect(() =>
      insert.run("sender_email", "foo@bar.com", "outlook", null, 1, 2),
    ).not.toThrow();
    expect(() =>
      insert.run("sender_email", "foo@bar.com", null, "a@ex.test", 1, 3),
    ).not.toThrow();
  });

  it("upgrades a pre-existing v9 database to v10 preserving data", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    db.prepare(
      "INSERT INTO accounts (username, display_name, tenant_id, added_at) VALUES (?, ?, ?, ?)",
    ).run("survivor@example.test", "Survivor", "tenant", 1);
    db.exec("PRAGMA user_version = 9");
    db.exec("DROP TABLE IF EXISTS steering_rules");

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const tables = objectNames(db, "table");
    expect(tables).toContain("steering_rules");
    const n = (
      db
        .prepare("SELECT COUNT(*) AS n FROM accounts WHERE username = ?")
        .get("survivor@example.test") as { n: number }
    ).n;
    expect(n).toBe(1);
  });

  it("is idempotent at v10 (current schema)", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });
});

describe("schema / viva_subscriptions (migration 12)", () => {
  function hasColumn(
    db: Database.Database,
    table: string,
    column: string,
  ): boolean {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    return rows.some((r) => r.name === column);
  }

  it("creates viva_subscriptions table on v11→v12", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const tables = objectNames(db, "table");
    expect(tables).toContain("viva_subscriptions");
    for (const col of [
      "account",
      "network_id",
      "network_name",
      "community_id",
      "community_name",
      "enabled",
      "subscribed_at",
      "last_cursor_at",
    ]) {
      expect(hasColumn(db, "viva_subscriptions", col)).toBe(true);
    }
  });

  it("creates the idx_viva_subs_account index", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const indices = objectNames(db, "index");
    expect(indices).toContain("idx_viva_subs_account");
  });

  it("viva_subscriptions PK is (account, community_id) — duplicate rejects", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const insert = db.prepare(
      "INSERT INTO viva_subscriptions (account, network_id, community_id, subscribed_at) VALUES (?, ?, ?, ?)",
    );
    insert.run("a@example.test", "net-1", "comm-1", 1);
    expect(() =>
      insert.run("a@example.test", "net-1", "comm-1", 2),
    ).toThrow();
    // Different account → allowed
    expect(() =>
      insert.run("b@example.test", "net-1", "comm-1", 3),
    ).not.toThrow();
    // Different community → allowed
    expect(() =>
      insert.run("a@example.test", "net-1", "comm-2", 4),
    ).not.toThrow();
  });

  it("upgrades a pre-existing v11 database to v12 preserving messages data", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insertMessageRow(db, { id: "before-v12", body: "rows survive" });
    db.exec("PRAGMA user_version = 11");
    db.exec("DROP TABLE IF EXISTS viva_subscriptions");

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const tables = objectNames(db, "table");
    expect(tables).toContain("viva_subscriptions");
    const n = (
      db
        .prepare("SELECT COUNT(*) AS n FROM messages WHERE id = ?")
        .get("before-v12") as { n: number }
    ).n;
    expect(n).toBe(1);
  });

  it("is idempotent at v12 (current schema)", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });
});

describe("schema / teams_channel_subscriptions tenant_id (migration 15)", () => {
  function hasColumn(
    db: Database.Database,
    table: string,
    column: string,
  ): boolean {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    return rows.some((r) => r.name === column);
  }

  it("migration 15 adds tenant_id column to teams_channel_subscriptions defaulting to NULL for existing rows", () => {
    // Stand up a v14-shaped db: run applyMigrations to create the v14
    // tables (which DON'T have tenant_id), seed a legacy row, then
    // rewind user_version to 14 so the next applyMigrations call has to
    // run v15 in isolation. Legacy row's other columns must survive and
    // tenant_id must come back NULL.
    const db = new Database(":memory:");
    applyMigrations(db);
    db.prepare(
      `INSERT INTO teams_channel_subscriptions
         (account, team_id, team_name, channel_id, channel_name, enabled, subscribed_at, last_cursor_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "eric@example.invalid",
      "team-legacy",
      "Legacy Team",
      "chan-legacy",
      "Legacy Channel",
      1,
      1_700_000_000_000,
      null,
    );
    db.exec("PRAGMA user_version = 14");

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    expect(CURRENT_SCHEMA_VERSION).toBe(25);
    expect(hasColumn(db, "teams_channel_subscriptions", "tenant_id")).toBe(
      true,
    );
    const row = db
      .prepare(
        `SELECT account, team_id, team_name, channel_id, channel_name,
                enabled, subscribed_at, tenant_id
         FROM teams_channel_subscriptions
         WHERE account = ? AND team_id = ? AND channel_id = ?`,
      )
      .get("eric@example.invalid", "team-legacy", "chan-legacy") as {
      account: string;
      team_id: string;
      team_name: string;
      channel_id: string;
      channel_name: string;
      enabled: number;
      subscribed_at: number;
      tenant_id: string | null;
    };
    expect(row.tenant_id).toBeNull();
    expect(row.team_name).toBe("Legacy Team");
    expect(row.channel_name).toBe("Legacy Channel");
    expect(row.enabled).toBe(1);
  });

  it("is idempotent at v15", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("v16 migration creates events, event_attendees, and calendar_accounts tables with expected columns", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);

    const tables = objectNames(db, "table");
    expect(tables).toEqual(
      expect.arrayContaining([
        "events",
        "event_attendees",
        "calendar_accounts",
      ]),
    );

    const eventCols = (
      db.prepare("PRAGMA table_info(events)").all() as { name: string }[]
    ).map((c) => c.name);
    expect(eventCols).toEqual(
      expect.arrayContaining([
        "account",
        "event_id",
        "tenant_id",
        "subject",
        "organizer_name",
        "organizer_email",
        "start_at",
        "end_at",
        "is_all_day",
        "is_cancelled",
        "chat_id",
        "online_meeting_url",
        "online_meeting_id",
        "last_modified_at",
        "raw_json",
      ]),
    );

    const attendeeCols = (
      db.prepare("PRAGMA table_info(event_attendees)").all() as {
        name: string;
      }[]
    ).map((c) => c.name);
    expect(attendeeCols).toEqual(
      expect.arrayContaining([
        "account",
        "event_id",
        "attendee_email",
        "display_name",
        "response_status",
        "is_organizer",
      ]),
    );

    const calAccountCols = (
      db.prepare("PRAGMA table_info(calendar_accounts)").all() as {
        name: string;
      }[]
    ).map((c) => c.name);
    expect(calAccountCols).toEqual(
      expect.arrayContaining([
        "account",
        "tenant_id",
        "enabled",
        "transcripts_enabled",
        "enabled_at",
      ]),
    );
  });

  it("v16 migration is idempotent on re-apply", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(() => applyMigrations(db)).not.toThrow();
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("v16 migration adds events range-query indexes", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const indices = objectNames(db, "index");
    expect(indices).toEqual(
      expect.arrayContaining([
        "idx_events_start_at",
        "idx_events_account_start_at",
      ]),
    );
    applyMigrations(db);
    expect(objectNames(db, "index")).toEqual(
      expect.arrayContaining([
        "idx_events_start_at",
        "idx_events_account_start_at",
      ]),
    );
  });

  it("v17 migration is a no-op marker bump", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    expect(() => applyMigrations(db)).not.toThrow();
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("v17 migration widens the rule_type CHECK to accept the two event-targeted types", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(() =>
      db
        .prepare(
          `INSERT INTO steering_rules (rule_type, pattern, enabled, created_at)
           VALUES (?, ?, 1, 0)`,
        )
        .run("event_organizer_email", "noisy@example.test"),
    ).not.toThrow();
    expect(() =>
      db
        .prepare(
          `INSERT INTO steering_rules (rule_type, pattern, enabled, created_at)
           VALUES (?, ?, 1, 0)`,
        )
        .run("event_subject_contains", "standup"),
    ).not.toThrow();
    expect(() =>
      db
        .prepare(
          `INSERT INTO steering_rules (rule_type, pattern, enabled, created_at)
           VALUES (?, ?, 1, 0)`,
        )
        .run("bogus_type", "x"),
    ).toThrow();
  });

  it("v17 migration preserves existing steering_rules rows, ids, and indexes across the rebuild", () => {
    // Simulate a pre-v17 database: only steering_rules exists, under the
    // OLD (narrower) CHECK constraint, with a legacy row and user_version
    // parked at 16 — applyMigrations only needs to run migrateV17 from
    // there, since every `current < N` block below 17 is skipped.
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE steering_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rule_type TEXT NOT NULL CHECK(rule_type IN
          ('sender_email','sender_domain','thread_id','thread_name_contains','body_contains')),
        pattern TEXT NOT NULL,
        source TEXT,
        account TEXT,
        reason TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      PRAGMA user_version = 16;
    `);
    const inserted = db
      .prepare(
        `INSERT INTO steering_rules (rule_type, pattern, enabled, created_at)
         VALUES ('sender_email', 'legacy@example.test', 1, 12345)`,
      )
      .run();
    const legacyId = Number(inserted.lastInsertRowid);

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const row = db
      .prepare("SELECT * FROM steering_rules WHERE id = ?")
      .get(legacyId) as {
      id: number;
      rule_type: string;
      pattern: string;
      enabled: number;
      created_at: number;
    };
    expect(row).toEqual({
      id: legacyId,
      rule_type: "sender_email",
      pattern: "legacy@example.test",
      source: null,
      account: null,
      reason: null,
      enabled: 1,
      created_at: 12345,
    });
    expect(objectNames(db, "index")).toEqual(
      expect.arrayContaining(["idx_steering_enabled_type", "idx_steering_dedupe"]),
    );
    db.close();
  });

  it("v18 migration creates transcripts and transcript_segments tables with expected columns", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);

    const tables = objectNames(db, "table");
    expect(tables).toEqual(
      expect.arrayContaining(["transcripts", "transcript_segments"]),
    );

    const transcriptCols = (
      db.prepare("PRAGMA table_info(transcripts)").all() as { name: string }[]
    ).map((c) => c.name);
    expect(transcriptCols).toEqual(
      expect.arrayContaining([
        "account",
        "event_id",
        "transcript_id",
        "fetched_at",
        "vtt_bytes",
        "segment_count",
        "status",
        "raw_json",
      ]),
    );

    const segmentCols = (
      db.prepare("PRAGMA table_info(transcript_segments)").all() as {
        name: string;
      }[]
    ).map((c) => c.name);
    expect(segmentCols).toEqual(
      expect.arrayContaining([
        "account",
        "event_id",
        "transcript_id",
        "sequence",
        "speaker_email",
        "speaker_display_name",
        "start_offset_ms",
        "end_offset_ms",
        "text",
      ]),
    );
  });

  it("v18 migration is idempotent on re-apply", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(() => applyMigrations(db)).not.toThrow();
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("v18 migration adds the segments-by-event index", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(objectNames(db, "index")).toContain("idx_segments_event");
  });

  it("deleting an event cascades to its transcripts and transcript_segments", () => {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    applyMigrations(db);
    db.prepare(
      `INSERT INTO events (account, event_id, start_at, end_at)
       VALUES ('a@example.test', 'evt-1', '2026-04-13T10:00:00Z', '2026-04-13T11:00:00Z')`,
    ).run();
    db.prepare(
      `INSERT INTO transcripts
         (account, event_id, transcript_id, fetched_at, segment_count, status)
       VALUES ('a@example.test', 'evt-1', 'tr-1', '2026-04-13T11:05:00Z', 1, 'ok')`,
    ).run();
    db.prepare(
      `INSERT INTO transcript_segments
         (account, event_id, transcript_id, sequence, start_offset_ms, end_offset_ms, text)
       VALUES ('a@example.test', 'evt-1', 'tr-1', 0, 0, 1000, 'hello')`,
    ).run();

    db.prepare("DELETE FROM events WHERE account = ? AND event_id = ?").run(
      "a@example.test",
      "evt-1",
    );

    const transcripts = db.prepare("SELECT * FROM transcripts").all();
    const segments = db.prepare("SELECT * FROM transcript_segments").all();
    expect(transcripts).toEqual([]);
    expect(segments).toEqual([]);
  });

  function insertEventAndTranscript(
    db: Database.Database,
    overrides: { eventId?: string; transcriptId?: string } = {},
  ): { eventId: string; transcriptId: string } {
    const eventId = overrides.eventId ?? "evt-1";
    const transcriptId = overrides.transcriptId ?? "tr-1";
    db.prepare(
      `INSERT OR IGNORE INTO events (account, event_id, start_at, end_at)
       VALUES ('a@example.test', ?, '2026-04-13T10:00:00Z', '2026-04-13T11:00:00Z')`,
    ).run(eventId);
    db.prepare(
      `INSERT INTO transcripts
         (account, event_id, transcript_id, fetched_at, segment_count, status)
       VALUES ('a@example.test', ?, ?, '2026-04-13T11:05:00Z', 1, 'ok')`,
    ).run(eventId, transcriptId);
    return { eventId, transcriptId };
  }

  function insertSegmentRow(
    db: Database.Database,
    overrides: {
      eventId: string;
      transcriptId: string;
      sequence: number;
      text: string;
    },
  ): void {
    db.prepare(
      `INSERT INTO transcript_segments
         (account, event_id, transcript_id, sequence, start_offset_ms, end_offset_ms, text)
       VALUES ('a@example.test', ?, ?, ?, 0, 1000, ?)`,
    ).run(overrides.eventId, overrides.transcriptId, overrides.sequence, overrides.text);
  }

  function ftsSegmentRowidsMatching(
    db: Database.Database,
    query: string,
  ): number[] {
    return (
      db
        .prepare(
          "SELECT rowid FROM transcript_segments_fts WHERE transcript_segments_fts MATCH ?",
        )
        .all(query) as { rowid: number }[]
    ).map((r) => r.rowid);
  }

  it("v19 migration creates transcript_segments_fts and ai/ad/au triggers", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);

    const tables = objectNames(db, "table");
    expect(tables).toContain("transcript_segments_fts");

    const triggers = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
        .all() as { name: string }[]
    ).map((r) => r.name);
    expect(triggers).toEqual(
      expect.arrayContaining([
        "transcript_segments_ai",
        "transcript_segments_ad",
        "transcript_segments_au",
      ]),
    );
  });

  it("v19 migration is idempotent on re-apply", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(() => applyMigrations(db)).not.toThrow();
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("insert trigger reflects new transcript segments into the FTS index", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const { eventId, transcriptId } = insertEventAndTranscript(db);
    insertSegmentRow(db, { eventId, transcriptId, sequence: 0, text: "kangaroo platypus" });
    expect(ftsSegmentRowidsMatching(db, "kangaroo")).toHaveLength(1);
    expect(ftsSegmentRowidsMatching(db, "absent")).toHaveLength(0);
  });

  it("delete trigger removes rows from the FTS index", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const { eventId, transcriptId } = insertEventAndTranscript(db);
    insertSegmentRow(db, { eventId, transcriptId, sequence: 0, text: "kangaroo platypus" });
    db.prepare(
      "DELETE FROM transcript_segments WHERE account = ? AND event_id = ? AND transcript_id = ? AND sequence = ?",
    ).run("a@example.test", eventId, transcriptId, 0);
    expect(ftsSegmentRowidsMatching(db, "kangaroo")).toHaveLength(0);
  });

  it("update trigger refreshes the FTS index when text changes", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const { eventId, transcriptId } = insertEventAndTranscript(db);
    insertSegmentRow(db, { eventId, transcriptId, sequence: 0, text: "kangaroo platypus" });
    db.prepare(
      "UPDATE transcript_segments SET text = ? WHERE account = ? AND event_id = ? AND transcript_id = ? AND sequence = ?",
    ).run("wombat echidna", "a@example.test", eventId, transcriptId, 0);
    expect(ftsSegmentRowidsMatching(db, "kangaroo")).toHaveLength(0);
    expect(ftsSegmentRowidsMatching(db, "wombat")).toHaveLength(1);
  });

  it("backfills existing transcript_segments rows when upgrading from v18 to v19", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    db.exec("PRAGMA user_version = 18");
    db.exec("DROP TABLE transcript_segments_fts");
    db.exec("DROP TRIGGER transcript_segments_ai");
    db.exec("DROP TRIGGER transcript_segments_ad");
    db.exec("DROP TRIGGER transcript_segments_au");
    const { eventId, transcriptId } = insertEventAndTranscript(db, {
      eventId: "evt-preexisting",
      transcriptId: "tr-preexisting",
    });
    insertSegmentRow(db, {
      eventId,
      transcriptId,
      sequence: 0,
      text: "alpha bravo charlie",
    });

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    expect(ftsSegmentRowidsMatching(db, "bravo")).toHaveLength(1);
  });
});

describe("schema / OAuth token hashing + grant lifetime (migration 20)", () => {
  const T = 1_776_000_000_000;

  const seedV19 = (db: Database.Database): void => {
    applyMigrations(db);
    db.exec("PRAGMA user_version = 19");
    // Recreate the table in its pre-v20 shape (MIGRATION_9 DDL). Not
    // ALTER TABLE DROP COLUMN: that native table rebuild reproducibly
    // SIGSEGVs better-sqlite3 inside the Stryker test-runner child.
    db.exec(`
      DROP TABLE oauth_access_tokens;
      CREATE TABLE oauth_access_tokens (
        access_token TEXT PRIMARY KEY,
        refresh_token TEXT NOT NULL,
        client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
        scope TEXT NOT NULL DEFAULT 'mcp',
        access_expires_at INTEGER NOT NULL,
        refresh_expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_oauth_access_tokens_refresh ON oauth_access_tokens(refresh_token);
    `);
    db.prepare(
      "INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, created_at) VALUES ('c1', NULL, '[]', ?)",
    ).run(T);
    db.prepare(
      "INSERT INTO oauth_access_tokens (access_token, refresh_token, client_id, scope, access_expires_at, refresh_expires_at, created_at) VALUES ('plain-at', 'plain-rt', 'c1', 'mcp', ?, ?, ?)",
    ).run(T + 1, T + 2, T);
    db.prepare(
      "INSERT INTO oauth_auth_codes (code, client_id, redirect_uri, scope, code_challenge, state, expires_at, created_at) VALUES ('plain-code', 'c1', 'x', 'mcp', 'ch', NULL, ?, ?)",
    ).run(T + 3, T);
  };

  it("a fresh db has a NOT NULL grant_created_at column on oauth_access_tokens", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const col = (
      db.prepare("PRAGMA table_info(oauth_access_tokens)").all() as {
        name: string;
        notnull: number;
      }[]
    ).find((c) => c.name === "grant_created_at");
    expect(col?.notnull).toBe(1);
  });

  it("v19 → v20 hashes existing access/refresh tokens and auth codes in place and backfills grant_created_at", () => {
    const db = new Database(":memory:");
    seedV19(db);

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const tok = db.prepare("SELECT * FROM oauth_access_tokens").get() as Record<string, unknown>;
    expect(tok.access_token).toBe(hashToken("plain-at"));
    expect(tok.refresh_token).toBe(hashToken("plain-rt"));
    expect(tok.grant_created_at).toBe(T);
    expect(tok.access_expires_at).toBe(T + 1);
    const code = db.prepare("SELECT code FROM oauth_auth_codes").get() as { code: string };
    expect(code.code).toBe(hashToken("plain-code"));
    expect(JSON.stringify(db.prepare("SELECT * FROM oauth_access_tokens").all())).not.toContain("plain-");
  });

  it("re-applying v20 on an already-migrated db does not hash twice", () => {
    const db = new Database(":memory:");
    seedV19(db);
    applyMigrations(db);
    db.exec("PRAGMA user_version = 19");

    applyMigrations(db);

    const tok = db.prepare("SELECT access_token FROM oauth_access_tokens").get() as { access_token: string };
    expect(tok.access_token).toBe(hashToken("plain-at"));
    const code = db.prepare("SELECT code FROM oauth_auth_codes").get() as { code: string };
    expect(code.code).toBe(hashToken("plain-code"));
  });
});


describe("schema / calendar window baseline (migration 21)", () => {
  const syncStateColumns = (db: Database.Database) =>
    db.prepare("PRAGMA table_info(sync_state)").all() as {
      name: string;
      notnull: number;
    }[];

  it("v20 -> v21 adds a nullable sync_state.window_start_at and keeps existing cursors", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    db.exec("PRAGMA user_version = 20");
    // Rebuild sync_state in its pre-v21 shape (not ALTER TABLE DROP COLUMN:
    // see the v20 block above for why that is avoided under Stryker).
    db.exec(`
      DROP TABLE sync_state;
      CREATE TABLE sync_state (
        account TEXT NOT NULL,
        source TEXT NOT NULL,
        folder TEXT NOT NULL DEFAULT '',
        delta_token TEXT,
        last_sync_at INTEGER,
        PRIMARY KEY (account, source, folder)
      );
      INSERT INTO sync_state (account, source, folder, delta_token, last_sync_at)
        VALUES ('a@example.test', 'calendar', 'default', 'cursor-1', 1);
    `);

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const col = syncStateColumns(db).find((c) => c.name === "window_start_at");
    expect(col?.notnull).toBe(0);
    const row = db.prepare("SELECT delta_token, window_start_at FROM sync_state").get() as {
      delta_token: string;
      window_start_at: number | null;
    };
    expect(row).toEqual({ delta_token: "cursor-1", window_start_at: null });
  });

  it("re-applying v21 on an already-migrated db is a no-op", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    db.exec("PRAGMA user_version = 20");

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    expect(
      syncStateColumns(db).filter((c) => c.name === "window_start_at"),
    ).toHaveLength(1);
  });
});

describe("schema / recipients + sender identity (migration 22)", () => {
  const OTHER = "00000000-0000-0000-0000-00000000000b";
  const APP = "00000000-0000-0000-0000-0000000000ac";

  // Rebuild messages / accounts in their v21 shape (no new columns, full
  // AFTER UPDATE FTS trigger). Not ALTER TABLE DROP COLUMN: see migration 20.
  const seedV21 = (db: Database.Database): void => {
    applyMigrations(db);
    db.exec(`
      PRAGMA user_version = 21;
      DROP TRIGGER messages_ai;
      DROP TRIGGER messages_ad;
      DROP TRIGGER messages_au;
      DROP TABLE messages_fts;
      DROP TABLE messages;
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        account TEXT NOT NULL,
        native_id TEXT NOT NULL,
        thread_id TEXT,
        thread_name TEXT,
        sender_name TEXT,
        sender_email TEXT,
        sent_at INTEGER NOT NULL,
        imported_at INTEGER NOT NULL,
        is_read INTEGER,
        body TEXT,
        body_html TEXT,
        raw_json TEXT,
        chat_type TEXT,
        reply_to_id TEXT,
        mentions_json TEXT,
        from_me INTEGER NOT NULL DEFAULT 0
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(
        body, thread_name, sender_name,
        content='messages', content_rowid='rowid',
        tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, body, thread_name, sender_name)
        VALUES (new.rowid, new.body, new.thread_name, new.sender_name);
      END;
      CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, body, thread_name, sender_name)
        VALUES ('delete', old.rowid, old.body, old.thread_name, old.sender_name);
      END;
      CREATE TRIGGER messages_au AFTER UPDATE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, body, thread_name, sender_name)
        VALUES ('delete', old.rowid, old.body, old.thread_name, old.sender_name);
        INSERT INTO messages_fts(rowid, body, thread_name, sender_name)
        VALUES (new.rowid, new.body, new.thread_name, new.sender_name);
      END;
      DROP TABLE accounts;
      CREATE TABLE accounts (
        username TEXT PRIMARY KEY,
        display_name TEXT,
        tenant_id TEXT,
        added_at INTEGER NOT NULL
      );
    `);
  };

  const insert = (
    db: Database.Database,
    row: {
      id: string;
      source: string;
      raw: unknown;
      senderEmail?: string | null;
      senderName?: string | null;
      fromMe?: number;
      body?: string | null;
    },
  ): void => {
    db.prepare(
      `INSERT INTO messages (id, source, account, native_id, sender_email, sender_name,
         sent_at, imported_at, body, raw_json, from_me)
       VALUES (?, ?, 'a@example.test', ?, ?, ?, 1, 1, ?, ?, ?)`,
    ).run(
      row.id,
      row.source,
      row.id,
      row.senderEmail ?? null,
      row.senderName ?? null,
      row.body ?? null,
      typeof row.raw === "string" ? row.raw : JSON.stringify(row.raw),
      row.fromMe ?? 0,
    );
  };

  type Row = {
    sender_id: string | null;
    sender_type: string | null;
    sent_by_owner: number | null;
    recipients_json: string | null;
    sender_name: string | null;
    from_me: number;
  };
  const get = (db: Database.Database, id: string): Row =>
    db
      .prepare(
        "SELECT sender_id, sender_type, sent_by_owner, recipients_json, sender_name, from_me FROM messages WHERE id = ?",
      )
      .get(id) as Row;

  const columns = (db: Database.Database, table: string) =>
    db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
      notnull: number;
    }[];

  it("migration 22 adds sender_id, sender_type, sent_by_owner, recipients_json and is re-runnable", () => {
    const db = new Database(":memory:");
    seedV21(db);
    applyMigrations(db);
    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const cols = columns(db, "messages");
    for (const name of ["sender_id", "sender_type", "sent_by_owner", "recipients_json"]) {
      expect(cols.find((c) => c.name === name)?.notnull).toBe(0);
    }
    db.exec("PRAGMA user_version = 21");
    applyMigrations(db);
    expect(columns(db, "messages").filter((c) => c.name === "sender_id")).toHaveLength(1);
  });

  it("migration 22 adds accounts.owner_object_id (NULL) and is re-runnable", () => {
    const db = new Database(":memory:");
    seedV21(db);
    db.prepare(
      "INSERT INTO accounts (username, display_name, tenant_id, added_at) VALUES ('a@example.test', NULL, 't', 1)",
    ).run();
    applyMigrations(db);
    expect(columns(db, "accounts").find((c) => c.name === "owner_object_id")?.notnull).toBe(0);
    expect(
      db.prepare("SELECT owner_object_id FROM accounts").get(),
    ).toEqual({ owner_object_id: null });
    db.exec("PRAGMA user_version = 21");
    applyMigrations(db);
    expect(columns(db, "accounts").filter((c) => c.name === "owner_object_id")).toHaveLength(1);
  });

  it("migration 22 backfills recipients_json from raw_json toRecipients/cc/bcc; empty to stays []", () => {
    const db = new Database(":memory:");
    seedV21(db);
    insert(db, {
      id: "o1",
      source: "outlook",
      senderEmail: "alice@example.test",
      raw: {
        toRecipients: [
          { emailAddress: { name: "Bob Example", address: "bob@example.test" } },
          { emailAddress: { name: "", address: "carol@example.test" } },
        ],
        ccRecipients: [{ emailAddress: { name: "Dan Example", address: "dan@example.test" } }],
        bccRecipients: [{ emailAddress: { address: "erin@example.test" } }],
      },
    });
    insert(db, {
      id: "o2",
      source: "outlook",
      senderEmail: "alice@example.test",
      raw: { toRecipients: [] },
    });
    applyMigrations(db);
    expect(JSON.parse(get(db, "o1").recipients_json!)).toEqual({
      to: [
        { name: "Bob Example", email: "bob@example.test" },
        { email: "carol@example.test" },
      ],
      cc: [{ name: "Dan Example", email: "dan@example.test" }],
      bcc: [{ email: "erin@example.test" }],
    });
    expect(JSON.parse(get(db, "o2").recipients_json!)).toEqual({ to: [], cc: [], bcc: [] });
  });

  it("migration 22 leaves recipients_json NULL for minimal-delta or invalid raw_json", () => {
    const db = new Database(":memory:");
    seedV21(db);
    insert(db, {
      id: "o3",
      source: "outlook",
      raw: { "@odata.type": "#microsoft.graph.message", id: "x", parentFolderId: "f", isRead: true },
    });
    insert(db, { id: "o4", source: "outlook", raw: "not json" });
    applyMigrations(db);
    expect(get(db, "o3").recipients_json).toBeNull();
    expect(get(db, "o4").recipients_json).toBeNull();
  });

  it("migration 22 sets sent_by_owner for outlook from from_me and sender==account; NULL when no sender", () => {
    const db = new Database(":memory:");
    seedV21(db);
    insert(db, { id: "sent", source: "outlook", fromMe: 1, senderEmail: "alias@example.test", raw: {} });
    insert(db, { id: "self", source: "outlook", senderEmail: "A@Example.Test", raw: {} });
    insert(db, { id: "other", source: "outlook", senderEmail: "alice@example.test", raw: {} });
    insert(db, { id: "nosender", source: "outlook", raw: {} });
    applyMigrations(db);
    expect(get(db, "sent")).toMatchObject({ sent_by_owner: 1, from_me: 1 });
    expect(get(db, "self")).toMatchObject({ sent_by_owner: 1, from_me: 1 });
    expect(get(db, "other")).toMatchObject({ sent_by_owner: 0, from_me: 0 });
    expect(get(db, "nosender")).toMatchObject({ sent_by_owner: null, from_me: 0 });
  });

  it("migration 22 classifies teams rows user/application and fills app senderName", () => {
    const db = new Database(":memory:");
    seedV21(db);
    insert(db, {
      id: "u1",
      source: "teams",
      senderName: "Bob Example",
      raw: { from: { user: { id: OTHER, displayName: "Bob Example" } } },
    });
    insert(db, {
      id: "app1",
      source: "teams-channel",
      raw: { from: { application: { id: APP, displayName: "Build Bot" } } },
    });
    applyMigrations(db);
    // Teams user rows wait for the first sync to learn the owner id.
    expect(get(db, "u1")).toMatchObject({ sender_type: "user", sender_id: OTHER, sent_by_owner: null });
    expect(get(db, "app1")).toMatchObject({
      sender_type: "application",
      sender_id: APP,
      sent_by_owner: 0,
      sender_name: "Build Bot",
    });
    const hits = db
      .prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'Build'")
      .all();
    expect(hits).toHaveLength(1);
  });

  it("migration 22 sets sender_type system only when eventDetail is present; from null without eventDetail leaves sender_type and sent_by_owner NULL", () => {
    const db = new Database(":memory:");
    seedV21(db);
    insert(db, {
      id: "sys",
      source: "teams",
      raw: { from: null, eventDetail: { "@odata.type": "#microsoft.graph.callEndedEventMessageDetail" } },
    });
    insert(db, { id: "deleted", source: "teams", raw: { from: null, eventDetail: null } });
    applyMigrations(db);
    expect(get(db, "sys")).toMatchObject({ sender_type: "system", sender_id: null, sent_by_owner: 0 });
    expect(get(db, "deleted")).toMatchObject({ sender_type: null, sender_id: null, sent_by_owner: null });
  });

  it("migration 22 narrows messages_au: updating sent_by_owner does not re-index, updating body still does", () => {
    const db = new Database(":memory:");
    seedV21(db);
    applyMigrations(db);
    const sql = (
      db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='messages_au'").get() as {
        sql: string;
      }
    ).sql;
    expect(sql).toMatch(/AFTER UPDATE OF body, thread_name, sender_name ON messages/);
    insert(db, { id: "f1", source: "outlook", body: "alpha", raw: {} });
    db.prepare("UPDATE messages SET body = 'bravo' WHERE id = 'f1'").run();
    expect(db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'bravo'").all()).toHaveLength(1);
    expect(db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'alpha'").all()).toHaveLength(0);
  });
});

// Jarvis B (migration 23, on top of item A's v22). Version comes from
// THREAD_NAVIGATION_MIGRATION.
describe("schema / thread navigation (subject_key + thread index)", () => {
  const V = THREAD_NAVIGATION_MIGRATION;

  const columns = (db: Database.Database) =>
    db.prepare("PRAGMA table_info(messages)").all() as {
      name: string;
      notnull: number;
    }[];

  const insertRaw = (
    db: Database.Database,
    id: string,
    source: string,
    threadId: string | null,
    threadName: string | null,
  ): void => {
    db.prepare(
      `INSERT INTO messages (id, source, account, native_id, thread_id, thread_name, sent_at, imported_at)
       VALUES (?, ?, 'a@example.test', ?, ?, ?, 1, 1)`,
    ).run(id, source, `native-${id}`, threadId, threadName);
  };

  const rows = (db: Database.Database) =>
    db
      .prepare("SELECT id, thread_id, subject_key FROM messages ORDER BY id")
      .all() as { id: string; thread_id: string | null; subject_key: string | null }[];

  it("is applied by the current schema (D's v24 comes after it)", () => {
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(V);
  });

  it("adds a nullable messages.subject_key and both indexes on a fresh db", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const col = columns(db).find((c) => c.name === "subject_key");
    expect(col?.notnull).toBe(0);
    expect(objectNames(db, "index")).toEqual(
      expect.arrayContaining([
        "idx_messages_thread_sent",
        "idx_messages_account_subject_key",
      ]),
    );
  });

  it("backfills subject_key for outlook rows only and leaves thread_id byte-identical", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insertRaw(db, "o1", "outlook", "conv-A==", "RE: Quarterly planning review");
    insertRaw(db, "o2", "outlook", "conv-B==", "FW: hi");
    insertRaw(db, "o3", "outlook", null, null);
    insertRaw(db, "t1", "teams", "19:chat", "Quarterly planning review");
    db.exec(`
      DROP INDEX idx_messages_thread_sent;
      DROP INDEX idx_messages_account_subject_key;
      PRAGMA user_version = ${V - 1};
    `);

    applyMigrations(db);

    expect(userVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    expect(rows(db)).toEqual([
      { id: "o1", thread_id: "conv-A==", subject_key: "quarterly planning review" },
      { id: "o2", thread_id: "conv-B==", subject_key: null },
      { id: "o3", thread_id: null, subject_key: null },
      { id: "t1", thread_id: "19:chat", subject_key: null },
    ]);
    expect(objectNames(db, "index")).toEqual(
      expect.arrayContaining([
        "idx_messages_thread_sent",
        "idx_messages_account_subject_key",
      ]),
    );
  });

  it("re-applying is a no-op: one subject_key column, same values", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insertRaw(db, "o1", "outlook", "conv-A==", "RE: Quarterly planning review");
    db.exec(`PRAGMA user_version = ${V - 1}`);
    applyMigrations(db);
    db.exec(`PRAGMA user_version = ${V - 1}`);
    applyMigrations(db);

    expect(columns(db).filter((c) => c.name === "subject_key")).toHaveLength(1);
    expect(rows(db)).toEqual([
      { id: "o1", thread_id: "conv-A==", subject_key: "quarterly planning review" },
    ]);
  });

  it("the subject_key backfill does not rewrite the FTS index (relies on A's narrowed messages_au)", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    for (const id of ["o1", "o2", "o3"]) {
      insertRaw(db, id, "outlook", `conv-${id}`, "RE: Quarterly planning review");
    }
    db.exec(`PRAGMA user_version = ${V - 1}`);
    const totalChanges = () =>
      (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = totalChanges();

    applyMigrations(db);

    // One change per backfilled row; a firing messages_au would add FTS
    // delete + insert writes for each of them.
    expect(totalChanges() - before).toBe(3);
    expect(
      db
        .prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'quarterly'")
        .get(),
    ).toEqual({ n: 3 });
  });

  it("the thread window query uses idx_messages_thread_sent", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM messages WHERE thread_id = ? AND sent_at < ? ORDER BY sent_at DESC, id DESC LIMIT 5",
      )
      .all("x", 1) as { detail: string }[];
    expect(plan.map((p) => p.detail).join(" ")).toMatch(/idx_messages_thread_sent/);
  });
});

describe("schema / Outlook mail state (migration 24, Jarvis D)", () => {
  const V = MAIL_STATE_MIGRATION;
  const INBOX = "folder-inbox-a";
  const SENT = "folder-sent-a";

  const columns = (db: Database.Database) =>
    (db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).map(
      (c) => c.name,
    );

  const insert = (
    db: Database.Database,
    id: string,
    opts: {
      source?: string;
      account?: string;
      fromMe?: number;
      raw?: unknown;
      body?: string;
    } = {},
  ): void => {
    db.prepare(
      `INSERT INTO messages (id, source, account, native_id, sent_at, imported_at, body, raw_json, from_me)
       VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?)`,
    ).run(
      id,
      opts.source ?? "outlook",
      opts.account ?? "a@example.test",
      `native-${id}`,
      opts.body ?? null,
      opts.raw === undefined ? null : JSON.stringify(opts.raw),
      opts.fromMe ?? 0,
    );
  };

  const full = (folder: string, extra: Record<string, unknown> = {}) => ({
    id: "g",
    receivedDateTime: "2026-04-13T10:00:00Z",
    subject: "s",
    parentFolderId: folder,
    isRead: false,
    flag: { flagStatus: "flagged" },
    importance: "high",
    categories: ["Blue category"],
    internetMessageId: "<m1@example.test>",
    ...extra,
  });

  const row = (db: Database.Database, id: string) =>
    db
      .prepare(
        `SELECT is_read, flag_status, importance, categories_json, location,
                location_changed_at, internet_message_id
         FROM messages WHERE id = ?`,
      )
      .get(id);

  const rewind = (db: Database.Database) =>
    db.exec(`PRAGMA user_version = ${V - 1}`);

  it("is applied by the current schema (F's v25 comes after it)", () => {
    expect(V).toBe(24);
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(V);
  });

  it("adds the mail-state columns and the internetMessageId index on a fresh db", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(columns(db)).toEqual(
      expect.arrayContaining([
        "flag_status",
        "importance",
        "categories_json",
        "location",
        "location_changed_at",
        "internet_message_id",
      ]),
    );
    expect(objectNames(db, "index")).toContain("idx_messages_account_imid");
  });

  it("backfills is_read, flag_status, importance, categories_json, internet_message_id from Outlook raw_json only", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insert(db, "o1", { raw: full(INBOX) });
    insert(db, "t1", { source: "teams", raw: full(INBOX) });
    rewind(db);

    applyMigrations(db);

    expect(row(db, "o1")).toEqual({
      is_read: 0,
      flag_status: "flagged",
      importance: "high",
      categories_json: '["Blue category"]',
      location: "inbox",
      location_changed_at: null,
      internet_message_id: "<m1@example.test>",
    });
    expect(row(db, "t1")).toEqual({
      is_read: null,
      flag_status: null,
      importance: null,
      categories_json: null,
      location: null,
      location_changed_at: null,
      internet_message_id: null,
    });
  });

  it("location: the account's from_me=0 folder is the Inbox, an owner-sent mail in it stays inbox, other folders are sentItems", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insert(db, "in1", { raw: full(INBOX) });
    insert(db, "in2", { raw: full(INBOX) });
    insert(db, "own-in-inbox", { fromMe: 1, raw: full(INBOX) });
    insert(db, "sent1", { fromMe: 1, raw: full(SENT) });
    // A second account with its own folder ids.
    insert(db, "b-in", { account: "b@example.test", raw: full("folder-inbox-b") });
    insert(db, "b-sent", { account: "b@example.test", fromMe: 1, raw: full("folder-sent-b") });
    // An account with only sent rows: no Inbox folder known -> sentItems.
    insert(db, "c-sent", { account: "c@example.test", fromMe: 1, raw: full("folder-sent-c") });
    rewind(db);

    applyMigrations(db);

    const loc = (id: string) =>
      (db.prepare("SELECT location FROM messages WHERE id = ?").get(id) as {
        location: string | null;
      }).location;
    expect(loc("in1")).toBe("inbox");
    expect(loc("own-in-inbox")).toBe("inbox");
    expect(loc("sent1")).toBe("sentItems");
    expect(loc("b-in")).toBe("inbox");
    expect(loc("b-sent")).toBe("sentItems");
    expect(loc("c-sent")).toBe("sentItems");
  });

  it("a minimal state-change stub gets is_read 1, NULL flag/importance/categories and location inbox", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insert(db, "in1", { raw: full(INBOX) });
    insert(db, "stub", {
      raw: { "@odata.type": "#microsoft.graph.message", id: "g", parentFolderId: INBOX, isRead: true },
    });
    rewind(db);

    applyMigrations(db);

    expect(row(db, "stub")).toEqual({
      is_read: 1,
      flag_status: null,
      importance: null,
      categories_json: null,
      location: "inbox",
      location_changed_at: null,
      internet_message_id: null,
    });
  });

  it("leaves Outlook rows without a parsable payload untouched (location NULL)", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insert(db, "noraw");
    db.prepare(
      "INSERT INTO messages (id, source, account, native_id, sent_at, imported_at, raw_json) VALUES ('bad', 'outlook', 'a@example.test', 'n', 1, 1, 'not json')",
    ).run();
    rewind(db);

    applyMigrations(db);

    expect((row(db, "noraw") as { location: unknown }).location).toBeNull();
    expect((row(db, "bad") as { location: unknown }).location).toBeNull();
  });

  it("the backfill does not rewrite the FTS index (relies on A's narrowed messages_au)", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insert(db, "o1", { raw: full(INBOX), body: "quarterly" });
    insert(db, "o2", { raw: full(INBOX), body: "quarterly" });
    rewind(db);
    const totalChanges = () =>
      (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = totalChanges();

    applyMigrations(db);

    // Two backfilled rows; v23 re-run touches no row (no thread_name).
    expect(totalChanges() - before).toBe(2);
    expect(
      db
        .prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'quarterly'")
        .get(),
    ).toEqual({ n: 2 });
  });

  it("re-applying is a no-op: one set of columns, same values, existing tombstones untouched", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    insert(db, "o1", { raw: full(INBOX) });
    insert(db, "gone", { raw: full(INBOX) });
    rewind(db);
    applyMigrations(db);
    db.prepare(
      "UPDATE messages SET location = 'archive', location_changed_at = 5 WHERE id = 'gone'",
    ).run();
    rewind(db);
    applyMigrations(db);

    expect(columns(db).filter((c) => c === "location")).toHaveLength(1);
    expect(row(db, "gone")).toMatchObject({ location: "archive", location_changed_at: 5 });
    expect(row(db, "o1")).toMatchObject({ location: "inbox", is_read: 0 });
  });
});

describe("schema / accounts first seen + last synced (migration 25, Jarvis F)", () => {
  const V = ACCOUNTS_FIRST_SEEN_MIGRATION;

  const accountCols = (db: Database.Database) =>
    (db.prepare("PRAGMA table_info(accounts)").all() as { name: string }[]).map(
      (c) => c.name,
    );

  const seed = (db: Database.Database) => {
    db.prepare(
      "INSERT INTO accounts (username, added_at) VALUES (?, ?)",
    ).run("a@example.test", 9_000);
    db.prepare(
      "INSERT INTO accounts (username, added_at) VALUES (?, ?)",
    ).run("b@example.test", 9_000);
    db.prepare(
      "INSERT INTO accounts (username, added_at) VALUES (?, ?)",
    ).run("c@example.test", 50);
    const msg = db.prepare(
      `INSERT INTO messages (id, source, account, native_id, sent_at, imported_at)
       VALUES (?, 'outlook', ?, ?, 1, ?)`,
    );
    msg.run("m1", "a@example.test", "n1", 300);
    msg.run("m2", "a@example.test", "n2", 100);
    msg.run("m3", "c@example.test", "n3", 700);
  };

  const addedAt = (db: Database.Database, u: string) =>
    (db.prepare("SELECT added_at FROM accounts WHERE username = ?").get(u) as {
      added_at: number;
    }).added_at;

  it("is the latest migration", () => {
    expect(V).toBe(25);
    expect(CURRENT_SCHEMA_VERSION).toBe(V);
  });

  it("adds a nullable accounts.last_synced_at", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    expect(accountCols(db)).toContain("last_synced_at");
  });

  it("restores added_at to the earliest message imported_at when that is earlier; leaves others", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    db.exec(`PRAGMA user_version = ${V - 1}`);
    seed(db);
    applyMigrations(db);
    expect(addedAt(db, "a@example.test")).toBe(100);
    expect(addedAt(db, "b@example.test")).toBe(9_000);
    expect(addedAt(db, "c@example.test")).toBe(50);
  });

  it("re-applying is a no-op: one last_synced_at column, same added_at", () => {
    const db = new Database(":memory:");
    applyMigrations(db);
    db.exec(`PRAGMA user_version = ${V - 1}`);
    seed(db);
    applyMigrations(db);
    db.exec(`PRAGMA user_version = ${V - 1}`);
    applyMigrations(db);
    expect(accountCols(db).filter((c) => c === "last_synced_at")).toHaveLength(1);
    expect(addedAt(db, "a@example.test")).toBe(100);
  });
});
