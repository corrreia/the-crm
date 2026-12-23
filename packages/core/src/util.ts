const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastTime = 0;
let lastRandom: number[] = [];

/** Lexicographically sortable, monotonic within one isolate (ULID). */
export function ulid(now = Date.now()): string {
	let random: number[];
	if (now === lastTime) {
		random = [...lastRandom];
		for (let i = random.length - 1; i >= 0; i--) {
			if (random[i]! < 31) {
				random[i]!++;
				break;
			}
			random[i] = 0;
		}
	} else {
		const bytes = crypto.getRandomValues(new Uint8Array(16));
		random = [...bytes].map((b) => b & 31);
	}
	lastTime = now;
	lastRandom = random;
	let time = "";
	let t = now;
	for (let i = 0; i < 10; i++) {
		time = CROCKFORD[t % 32] + time;
		t = Math.floor(t / 32);
	}
	return time + random.map((n) => CROCKFORD[n]).join("");
}

export function nowIso(clock: () => number = Date.now): string {
	return new Date(clock()).toISOString();
}

export function parseJson<T>(text: unknown, fallback: T): T {
	if (typeof text !== "string") return fallback;
	try {
		return JSON.parse(text) as T;
	} catch {
		return fallback;
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function sha256Hex(input: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomToken(bytes = 24): string {
	const raw = crypto.getRandomValues(new Uint8Array(bytes));
	return [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function encodeCursor(value: unknown): string {
	return btoa(JSON.stringify(value)).replaceAll("=", "");
}

export function decodeCursor<T>(cursor: string | undefined): T | null {
	if (!cursor) return null;
	try {
		return JSON.parse(atob(cursor)) as T;
	} catch {
		return null;
	}
}

/** A body's bytes, or null once it passes `max`: counted while reading, since a body need not say its length. */
export async function readUpTo(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = body?.getReader();
	while (reader) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > max) {
			await reader.cancel().catch(() => {});
			return null;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return bytes;
}
