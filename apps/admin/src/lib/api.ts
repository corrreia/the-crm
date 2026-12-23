export interface FieldIssue {
	path: string;
	message: string;
}

export class ApiError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status: number,
		readonly details?: { issues?: FieldIssue[] } & Record<string, unknown>,
	) {
		super(message);
	}

	/** Field slug → message, for VALIDATION_ERROR responses. */
	get fieldErrors(): Record<string, string> {
		const out: Record<string, string> = {};
		for (const issue of this.details?.issues ?? []) {
			if (issue.path && !out[issue.path]) out[issue.path] = issue.message;
		}
		return out;
	}
}

type Query = Record<string, string | number | boolean | null | undefined>;

interface RequestOptions {
	method?: "GET" | "POST" | "PATCH" | "DELETE";
	body?: unknown;
	/** Sent as the body, as it is. */
	file?: File;
	signal?: AbortSignal;
	query?: Query;
	/** Sign-in calls answer 401 for a bad token; that is an error to show, not a lost session. */
	noAuthRedirect?: boolean;
}

export function withQuery(path: string, query?: Query): string {
	if (!query) return path;
	const params = new URLSearchParams();
	for (const [k, v] of Object.entries(query)) {
		if (v === undefined || v === null || v === "" || v === false) continue;
		params.set(k, v === true ? "1" : String(v));
	}
	const s = params.toString();
	return s ? `${path}?${s}` : path;
}

export function loginHref(): string {
	const here = window.location.pathname + window.location.search;
	return here.startsWith("/login") ? "/login" : withQuery("/login", { redirect: here === "/" ? undefined : here });
}

export async function api<T>(path: string, opts: RequestOptions = {}): Promise<T> {
	const init: RequestInit = {
		method: opts.method ?? "GET",
		credentials: "same-origin",
		signal: opts.signal,
		// The last one has Cloudflare Access answer 401 when its session ends, not redirect to a page fetch can't follow.
		headers: { "X-CRM-Request": "1", Accept: "application/json", "X-Requested-With": "XMLHttpRequest" },
	};
	if (opts.body !== undefined) {
		(init.headers as Record<string, string>)["Content-Type"] = "application/json";
		init.body = JSON.stringify(opts.body);
	}
	if (opts.file) {
		(init.headers as Record<string, string>)["Content-Type"] = opts.file.type || "application/octet-stream";
		init.body = opts.file;
	}

	let res: Response;
	try {
		res = await fetch(withQuery(path, opts.query), init);
	} catch {
		throw new ApiError("NETWORK_ERROR", "Can't reach the server. Check your connection and try again.", 0);
	}

	if (res.status === 401 && !opts.noAuthRedirect) {
		window.location.assign(loginHref());
		throw new ApiError("UNAUTHORIZED", "Your session has ended. Sign in again.", 401);
	}

	let body: { success?: boolean; data?: unknown; error?: { code?: string; message?: string; details?: Record<string, unknown> } } | null = null;
	try {
		body = await res.json();
	} catch {
		// Not JSON: handled below by status.
	}

	if (!res.ok || !body || body.success === false) {
		const err = body?.error;
		throw new ApiError(
			err?.code ?? `HTTP_${res.status}`,
			err?.message ?? (res.status >= 500 ? "Something went wrong on the server." : `Request failed (${res.status}).`),
			res.status,
			err?.details as ApiError["details"],
		);
	}
	return body.data as T;
}

export function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	return "Something went wrong.";
}
