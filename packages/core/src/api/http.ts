import { CrmError } from "../db/driver.js";
import { isRecord, readUpTo } from "../util.js";

export const CSRF_HEADER = "x-crm-request";
/** Who is signed in, worked out from the cookies at the edge, which removes any a client sends. */
export const USER_HEADER = "x-crm-user";
/** The address Cloudflare Access proved, from the edge under the same rule. */
export const EMAIL_HEADER = "x-crm-email";
export const MAX_BODY_BYTES = 8 * 1024 * 1024;

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store", ...headers },
	});
}

export function ok(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return json({ success: true, data }, status, headers);
}

export function errorResponse(code: string, message: string, status: number, details?: unknown): Response {
	return json({ success: false, error: { code, message, ...(details !== undefined ? { details } : {}) } }, status);
}

export async function readBytes(request: Request, max = MAX_BODY_BYTES): Promise<Uint8Array<ArrayBuffer>> {
	const bytes = Number(request.headers.get("content-length") ?? 0) > max ? null : await readUpTo(request.body, max);
	if (!bytes) throw new CrmError("PAYLOAD_TOO_LARGE", "Request body is too large", 413);
	return bytes;
}

export async function readText(request: Request, max?: number): Promise<string> {
	return new TextDecoder().decode(await readBytes(request, max));
}

export async function readJson(request: Request, max?: number): Promise<Record<string, unknown>> {
	const text = await readText(request, max);
	if (!text.trim()) return {};
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw new CrmError("INVALID_JSON", "Request body is not valid JSON", 400);
	}
	if (!isRecord(body)) throw new CrmError("INVALID_JSON", "Request body must be a JSON object", 400);
	return body;
}
