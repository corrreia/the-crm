import type { SqlDriver } from "./driver.js";
import { one } from "./driver.js";

/**
 * System tables. Forward-only: never edit a shipped migration, append one.
 * Entry tables (`co_*` and the directory's `ix_*` copies) are not here;
 * `syncTables` builds them from the schema.
 */
export const WORKSPACE_MIGRATIONS: Array<(db: SqlDriver) => void> = [
	(db) => {
		const ddl = [
			`CREATE TABLE _crm_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,

			`CREATE TABLE _crm_collections (
				id TEXT PRIMARY KEY,
				slug TEXT NOT NULL UNIQUE,
				label TEXT NOT NULL,
				label_singular TEXT NOT NULL,
				description TEXT,
				icon TEXT,
				scope TEXT NOT NULL,
				supports TEXT NOT NULL DEFAULT '[]',
				title_field TEXT,
				date_field TEXT,
				list_columns TEXT,
				grp TEXT,
				hidden INTEGER NOT NULL DEFAULT 0,
				sort_order INTEGER NOT NULL DEFAULT 0,
				system INTEGER NOT NULL DEFAULT 0,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)`,
			`CREATE TABLE _crm_fields (
				id TEXT PRIMARY KEY,
				collection_id TEXT NOT NULL REFERENCES _crm_collections(id) ON DELETE CASCADE,
				slug TEXT NOT NULL,
				label TEXT NOT NULL,
				type TEXT NOT NULL,
				required INTEGER NOT NULL DEFAULT 0,
				is_unique INTEGER NOT NULL DEFAULT 0,
				searchable INTEGER NOT NULL DEFAULT 0,
				indexed INTEGER NOT NULL DEFAULT 0,
				default_value TEXT,
				validation TEXT,
				widget TEXT,
				options TEXT,
				sort_order INTEGER NOT NULL DEFAULT 0,
				system INTEGER NOT NULL DEFAULT 0,
				created_at TEXT NOT NULL,
				UNIQUE (collection_id, slug)
			)`,

			// Title and searchable text of every entry, wherever it lives.
			`CREATE VIRTUAL TABLE _crm_search USING fts5 (
				collection UNINDEXED, id UNINDEXED, title, body, tokenize = 'unicode61 remove_diacritics 2'
			)`,

			`CREATE TABLE _crm_users (
				id TEXT PRIMARY KEY,
				email TEXT NOT NULL UNIQUE COLLATE NOCASE,
				name TEXT,
				role INTEGER NOT NULL,
				disabled INTEGER NOT NULL DEFAULT 0,
				admin_layout TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				last_login TEXT
			)`,
			`CREATE TABLE _crm_tokens (
				id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL REFERENCES _crm_users(id) ON DELETE CASCADE,
				name TEXT NOT NULL,
				prefix TEXT NOT NULL,
				hash TEXT NOT NULL UNIQUE,
				scopes TEXT NOT NULL,
				expires_at TEXT,
				created_at TEXT NOT NULL,
				last_used_at TEXT
			)`,
			`CREATE TABLE _crm_sessions (
				hash TEXT PRIMARY KEY,
				user_id TEXT NOT NULL REFERENCES _crm_users(id) ON DELETE CASCADE,
				expires_at INTEGER NOT NULL,
				created_at TEXT NOT NULL
			)`,
			`CREATE INDEX _crm_sessions_expiry ON _crm_sessions (expires_at)`,
			`CREATE TABLE _crm_invites (
				hash TEXT PRIMARY KEY,
				email TEXT NOT NULL COLLATE NOCASE,
				role INTEGER NOT NULL,
				invited_by TEXT,
				expires_at INTEGER NOT NULL,
				created_at TEXT NOT NULL
			)`,

			`CREATE TABLE _crm_plugins (
				id TEXT PRIMARY KEY,
				version TEXT NOT NULL,
				source TEXT NOT NULL,
				status TEXT NOT NULL,
				manifest TEXT NOT NULL,
				code TEXT,
				code_hash TEXT,
				installed_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)`,
			`CREATE TABLE _crm_plugin_kv (
				plugin_id TEXT NOT NULL,
				key TEXT NOT NULL,
				value TEXT NOT NULL,
				revision INTEGER NOT NULL DEFAULT 1,
				PRIMARY KEY (plugin_id, key)
			)`,
			`CREATE TABLE _crm_plugin_storage (
				plugin_id TEXT NOT NULL,
				collection TEXT NOT NULL,
				id TEXT NOT NULL,
				data TEXT NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (plugin_id, collection, id)
			)`,
			`CREATE TABLE _crm_cron (
				plugin_id TEXT NOT NULL,
				name TEXT NOT NULL,
				schedule TEXT NOT NULL,
				data TEXT,
				next_run_at INTEGER NOT NULL,
				last_run_at INTEGER,
				PRIMARY KEY (plugin_id, name)
			)`,
			`CREATE INDEX _crm_cron_next ON _crm_cron (next_run_at)`,

			// Transactional outbox: "after" hooks are written with the change
			// that caused them and delivered by the alarm, with retries.
			`CREATE TABLE _crm_events (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				payload TEXT NOT NULL,
				depth INTEGER NOT NULL DEFAULT 0,
				created_at TEXT NOT NULL
			)`,
			`CREATE TABLE _crm_deliveries (
				event_id TEXT NOT NULL REFERENCES _crm_events(id) ON DELETE CASCADE,
				plugin_id TEXT NOT NULL,
				status TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				next_attempt_at INTEGER NOT NULL,
				last_error TEXT,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (event_id, plugin_id)
			)`,
			`CREATE INDEX _crm_deliveries_due ON _crm_deliveries (next_attempt_at) WHERE status = 'pending'`,
		];
		for (const statement of ddl) db.run(statement);
	},
	// The CRM model: no CMS leftovers (supports, date field, hidden, widgets),
	// help text on fields, CRM field types, four roles and three token scopes.
	(db) => {
		db.run(`ALTER TABLE _crm_fields ADD COLUMN description TEXT`);
		// Customer links were reference fields; an entry's customer is now a column of its own.
		db.run(`DELETE FROM _crm_fields WHERE type = 'reference' AND validation LIKE '%"relation"%'`);
		db.run(`UPDATE _crm_fields SET type = 'longText' WHERE type = 'text'`);
		db.run(`UPDATE _crm_fields SET type = 'text' WHERE type IN ('string', 'slug')`);
		db.run(`UPDATE _crm_fields SET type = 'json' WHERE type IN ('portableText', 'repeater')`);
		for (const row of db.all(`SELECT id, validation FROM _crm_fields WHERE validation IS NOT NULL`)) {
			const v = JSON.parse(String(row.validation)) as Record<string, unknown>;
			const out: Record<string, unknown> = {};
			if (Array.isArray(v.options)) out.options = v.options;
			if (typeof v.targetCollection === "string") out.target = v.targetCollection;
			const min = v.min ?? v.minLength;
			const max = v.max ?? v.maxLength;
			if (typeof min === "number") out.min = min;
			if (typeof max === "number") out.max = max;
			db.run(`UPDATE _crm_fields SET validation = ? WHERE id = ?`, [Object.keys(out).length ? JSON.stringify(out) : null, String(row.id)]);
		}
		for (const column of ["widget", "options"]) db.run(`ALTER TABLE _crm_fields DROP COLUMN ${column}`);
		for (const column of ["supports", "date_field", "hidden"]) db.run(`ALTER TABLE _crm_collections DROP COLUMN ${column}`);
		db.run(`UPDATE _crm_collections SET list_columns = '[]' WHERE list_columns IS NULL`);
		db.run(`ALTER TABLE _crm_users DROP COLUMN admin_layout`);
		db.run(`UPDATE _crm_users SET role = 30 WHERE role = 20`);
		// Schema and settings scopes have no narrower successor; dropping them never widens a token.
		const SCOPES: Record<string, string> = { "content:read": "read", "content:write": "write", admin: "admin" };
		for (const row of db.all(`SELECT id, scopes FROM _crm_tokens`)) {
			const scopes = (JSON.parse(String(row.scopes)) as string[]).flatMap((s) => (SCOPES[s] ? [SCOPES[s]] : []));
			db.run(`UPDATE _crm_tokens SET scopes = ? WHERE id = ?`, [JSON.stringify([...new Set(scopes)]), String(row.id)]);
		}
		db.run(`UPDATE _crm_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'schema_version'`);
	},
	// FTS5 cannot index its UNINDEXED columns, so finding an entry's search row
	// by id scanned the whole table on every write. Map ids to rows instead.
	(db) => {
		db.run(`CREATE TABLE _crm_search_rows (collection TEXT NOT NULL, id TEXT NOT NULL, row INTEGER NOT NULL, PRIMARY KEY (collection, id)) WITHOUT ROWID`);
		db.run(`INSERT OR REPLACE INTO _crm_search_rows (collection, id, row) SELECT collection, id, rowid FROM _crm_search`);
	},
	// Collections and fields a plugin brought, so they are not deleted from under it.
	(db) => {
		db.run(`ALTER TABLE _crm_collections ADD COLUMN plugin_id TEXT`);
		db.run(`ALTER TABLE _crm_fields ADD COLUMN plugin_id TEXT`);
	},
	// How entry pages show each collection; JSON, read by the app only.
	(db) => {
		db.run(`ALTER TABLE _crm_collections ADD COLUMN layout TEXT`);
	},
	(db) => {
		// Only the customer's name is built in now; every other seeded field and collection is the workspace's to remove.
		db.run(
			`UPDATE _crm_fields SET system = 0 WHERE NOT EXISTS (
				SELECT 1 FROM _crm_collections c WHERE c.id = _crm_fields.collection_id AND c.scope = 'customer' AND c.title_field = _crm_fields.slug)`,
		);
		db.run(`UPDATE _crm_collections SET system = 0 WHERE scope <> 'customer'`);
	},
	// Assistants that connect with OAuth. A connection is a token whose secrets are replaced on every refresh.
	(db) => {
		db.run(`CREATE TABLE _crm_oauth_clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL, approved_at INTEGER)`);
		db.run(`CREATE TABLE _crm_oauth_codes (
			hash TEXT PRIMARY KEY,
			client_id TEXT NOT NULL,
			user_id TEXT NOT NULL REFERENCES _crm_users(id) ON DELETE CASCADE,
			redirect_uri TEXT NOT NULL,
			scope TEXT NOT NULL,
			challenge TEXT NOT NULL,
			expires_at INTEGER NOT NULL
		)`);
		db.run(`ALTER TABLE _crm_tokens ADD COLUMN client_id TEXT`);
		db.run(`ALTER TABLE _crm_tokens ADD COLUMN refresh_hash TEXT`);
		db.run(`ALTER TABLE _crm_tokens ADD COLUMN refresh_expires_at INTEGER`);
		db.run(`ALTER TABLE _crm_tokens ADD COLUMN used_refresh_hash TEXT`);
	},
	// Signing in with a passkey, a link in an email or an account from elsewhere; and the addresses email is sent from.
	(db) => {
		db.run(`CREATE TABLE _crm_passkeys (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES _crm_users(id) ON DELETE CASCADE,
			name TEXT NOT NULL,
			public_key TEXT NOT NULL,
			algorithm INTEGER NOT NULL,
			counter INTEGER NOT NULL,
			transports TEXT NOT NULL,
			created_at TEXT NOT NULL,
			last_used_at TEXT
		)`);
		db.run(`CREATE INDEX _crm_passkeys_user ON _crm_passkeys (user_id)`);
		db.run(`CREATE TABLE _crm_accounts (
			provider TEXT NOT NULL,
			account_id TEXT NOT NULL,
			user_id TEXT NOT NULL REFERENCES _crm_users(id) ON DELETE CASCADE,
			email TEXT NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY (provider, account_id),
			UNIQUE (user_id, provider)
		)`);
		db.run(`CREATE TABLE _crm_once (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL, expires_at INTEGER NOT NULL)`);
		db.run(`CREATE TABLE _crm_senders (
			id TEXT PRIMARY KEY,
			email TEXT NOT NULL UNIQUE,
			name TEXT NOT NULL,
			reply_to TEXT,
			is_default INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL
		)`);
		db.run(`CREATE TABLE _crm_plugin_senders (
			plugin_id TEXT NOT NULL,
			sender_id TEXT NOT NULL REFERENCES _crm_senders(id) ON DELETE CASCADE,
			position INTEGER NOT NULL,
			PRIMARY KEY (plugin_id, sender_id)
		)`);
	},
	// Sessions, passkeys and linked accounts moved to Better Auth, in their own database.
	(db) => {
		for (const table of ["_crm_sessions", "_crm_passkeys", "_crm_accounts"]) db.run(`DROP TABLE ${table}`);
		db.run(`DELETE FROM _crm_once`);
		db.run(`DELETE FROM _crm_meta WHERE key IN ('tenant_id', 'template', 'email_domains')`);
	},
	(db) => {
		db.run(`CREATE TABLE _crm_used_refresh (hash TEXT PRIMARY KEY, token_id TEXT NOT NULL REFERENCES _crm_tokens(id) ON DELETE CASCADE, used_at INTEGER NOT NULL)`);
		db.run(`CREATE INDEX _crm_used_refresh_token ON _crm_used_refresh (token_id)`);
		db.run(`INSERT INTO _crm_used_refresh (hash, token_id, used_at) SELECT used_refresh_hash, id, ? FROM _crm_tokens WHERE used_refresh_hash IS NOT NULL`, [Date.now()]);
		// Deleted collections and fields; an empty field means the whole collection.
		db.run(`CREATE TABLE _crm_dropped (collection TEXT NOT NULL, field TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (collection, field))`);
	},
	// Which entry each uploaded file belongs to. `due_at`: when its bytes are deleted; null while an entry holds it.
	(db) => {
		db.run(`CREATE TABLE _crm_files (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			size INTEGER NOT NULL,
			type TEXT NOT NULL,
			created_by TEXT NOT NULL,
			created_at TEXT NOT NULL,
			due_at INTEGER,
			collection TEXT,
			entry_id TEXT,
			customer_id TEXT,
			field TEXT
		)`);
		db.run(`CREATE INDEX _crm_files_entry ON _crm_files (entry_id)`);
		db.run(`CREATE INDEX _crm_files_customer ON _crm_files (customer_id)`);
		db.run(`CREATE INDEX _crm_files_field ON _crm_files (collection, field)`);
		db.run(`CREATE INDEX _crm_files_due ON _crm_files (due_at) WHERE due_at IS NOT NULL`);
	},
];

export const CUSTOMER_MIGRATIONS: Array<(db: SqlDriver) => void> = [
	(db) => {
		db.run(`CREATE TABLE _crm_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
		// Directory updates not yet confirmed. The object resends them until the
		// directory has them, so a crash between the two writes heals itself.
		db.run(`CREATE TABLE _crm_index_outbox (
			seq INTEGER PRIMARY KEY AUTOINCREMENT,
			op TEXT NOT NULL,
			created_at INTEGER NOT NULL
		)`);
	},
	// The schema is no longer stored per customer, only its version: the
	// directory sends it again when the object wakes up.
	(db) => {
		db.run(`DELETE FROM _crm_meta WHERE key = 'schema'`);
	},
];

export function migrate(db: SqlDriver, migrations: Array<(db: SqlDriver) => void>): void {
	db.run(`CREATE TABLE IF NOT EXISTS _crm_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`);
	const current = Number(one(db, `SELECT MAX(version) AS v FROM _crm_migrations`)?.v ?? 0);
	for (let version = current + 1; version <= migrations.length; version++) {
		db.transaction(() => {
			migrations[version - 1]!(db);
			db.run(`INSERT INTO _crm_migrations (version, applied_at) VALUES (?, ?)`, [version, new Date().toISOString()]);
		});
	}
}
