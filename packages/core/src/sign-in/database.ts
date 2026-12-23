/** What signing in needs of a D1 database. */
export interface AuthDatabase {
	prepare(sql: string): AuthStatement;
	batch(statements: AuthStatement[]): Promise<unknown>;
	exec(sql: string): Promise<unknown>;
}

export interface AuthStatement {
	bind(...values: unknown[]): AuthStatement;
	all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
	run(): Promise<unknown>;
}

/**
 * The tables Better Auth reads and writes. Forward-only, like the
 * workspace's: a test compares them with what the installed version wants.
 */
export const AUTH_MIGRATIONS: string[][] = [
	[
		`create table "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null)`,
		`create table "session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade)`,
		`create table "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null)`,
		`create table "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null)`,
		`create table "passkey" ("id" text not null primary key, "name" text, "publicKey" text not null, "userId" text not null references "user" ("id") on delete cascade, "credentialID" text not null, "counter" integer not null, "deviceType" text not null, "backedUp" integer not null, "transports" text, "createdAt" date, "aaguid" text)`,
		`create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null)`,
		`create index "session_userId_idx" on "session" ("userId")`,
		`create index "account_userId_idx" on "account" ("userId")`,
		`create index "verification_identifier_idx" on "verification" ("identifier")`,
		`create index "passkey_userId_idx" on "passkey" ("userId")`,
		`create index "passkey_credentialID_idx" on "passkey" ("credentialID")`,
	],
];

/** Bring the database up to date. Several Workers can start at once: each step is one atomic batch, and only one gets to record it. */
export async function migrateAuth(db: AuthDatabase): Promise<void> {
	const version = async () => Number((await db.prepare(`SELECT MAX(version) AS v FROM _crm_migrations`).all<{ v: number | null }>()).results[0]?.v ?? 0);
	let current = await version().catch(async () => {
		await db.prepare(`CREATE TABLE IF NOT EXISTS _crm_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`).run();
		return version();
	});
	while (current < AUTH_MIGRATIONS.length) {
		const next = current + 1;
		try {
			await db.batch([
				db.prepare(`INSERT INTO _crm_migrations (version, applied_at) VALUES (?, ?)`).bind(next, new Date().toISOString()),
				...AUTH_MIGRATIONS[next - 1]!.map((sql) => db.prepare(sql)),
			]);
		} catch (error) {
			if ((await version()) < next) throw error;
		}
		current = Math.max(next, await version());
	}
}

/** Sign somebody out everywhere. */
export async function endSessions(db: AuthDatabase, userId: string): Promise<void> {
	await migrateAuth(db);
	await db.prepare(`DELETE FROM session WHERE userId = ?`).bind(userId).run();
}
