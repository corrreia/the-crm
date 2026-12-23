import { CrmError } from "../db/driver.js";
import { readUpTo } from "../util.js";

const BLOCKED_HOSTS = new Set(["localhost", "metadata.google.internal", "metadata", "0.0.0.0"]);

function ipv4ToInt(host: string): number | null {
	const parts = host.split(".");
	if (parts.length !== 4) return null;
	const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
	if (nums.some((n) => Number.isNaN(n) || n > 255)) return null;
	return ((nums[0]! << 24) | (nums[1]! << 16) | (nums[2]! << 8) | nums[3]!) >>> 0;
}

const PRIVATE_V4: Array<[string, number]> = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.168.0.0", 16],
];

function isPrivateHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
	if (BLOCKED_HOSTS.has(host) || host.endsWith(".localhost") || host.endsWith(".internal")) return true;
	const v4 = ipv4ToInt(host);
	if (v4 !== null) {
		return PRIVATE_V4.some(([base, bits]) => {
			const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
			return (v4 & mask) === (ipv4ToInt(base)! & mask);
		});
	}
	// Only 2000::/3 is the public internet, and in it 2002::/16 wraps an IPv4 address.
	if (host.includes(":")) return !/^[23][0-9a-f]{3}:/.test(host) || host.startsWith("2002:");
	return false;
}

export function hostAllowed(hostname: string, allowedHosts: readonly string[]): boolean {
	const host = hostname.toLowerCase();
	return allowedHosts.some((pattern) => {
		if (pattern === "*") return true;
		if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
		return host === pattern;
	});
}

/**
 * Check an outbound URL for a plugin. Private and loopback targets are
 * always refused, whatever the plugin declared.
 */
export function checkOutboundUrl(rawUrl: string, allowedHosts: readonly string[], unrestricted: boolean): URL {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new CrmError("NETWORK_DENIED", `Invalid URL "${rawUrl}"`, 400);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new CrmError("NETWORK_DENIED", `Scheme ${url.protocol} is not allowed`, 403);
	}
	if (url.username || url.password) throw new CrmError("NETWORK_DENIED", "Credentials in URLs are not allowed", 403);
	if (isPrivateHost(url.hostname)) throw new CrmError("NETWORK_DENIED", `Requests to ${url.hostname} are not allowed`, 403);
	if (!unrestricted && !hostAllowed(url.hostname, allowedHosts)) {
		throw new CrmError("NETWORK_DENIED", `Host ${url.hostname} is not in the plugin's allowedHosts`, 403);
	}
	return url;
}

/** A Response as plain data, so it can cross the sandbox bridge. */
export interface ResponseWire {
	__crmResponse: true;
	status: number;
	statusText: string;
	headers: Array<[string, string]>;
	body: string;
	bodyEncoding: "text" | "base64";
}

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

export async function responseToWire(response: Response): Promise<ResponseWire> {
	const buffer = await readUpTo(response.body, MAX_RESPONSE_BYTES);
	if (!buffer) throw new CrmError("RESPONSE_TOO_LARGE", "Response body exceeds 5 MiB", 502);
	const type = response.headers.get("content-type") ?? "";
	const isText = /^(text\/|application\/(json|xml|x-www-form-urlencoded|javascript))|\+json|\+xml/.test(type) || buffer.byteLength === 0;
	let body: string;
	if (isText) body = new TextDecoder().decode(buffer);
	else {
		let binary = "";
		for (let i = 0; i < buffer.length; i += 0x8000) binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
		body = btoa(binary);
	}
	return {
		__crmResponse: true,
		status: response.status,
		statusText: response.statusText,
		headers: [...response.headers],
		body,
		bodyEncoding: isText ? "text" : "base64",
	};
}

export function isResponseWire(value: unknown): value is ResponseWire {
	return typeof value === "object" && value !== null && (value as ResponseWire).__crmResponse === true;
}

export function wireToResponse(wire: ResponseWire): Response {
	const body =
		wire.bodyEncoding === "base64" ? Uint8Array.from(atob(wire.body), (c) => c.charCodeAt(0)) : wire.body;
	const nullBody = wire.status === 204 || wire.status === 304;
	return new Response(nullBody ? null : body, { status: wire.status, statusText: wire.statusText, headers: wire.headers });
}

/** RequestInit as plain data. Only string/bytes bodies cross the bridge. */
export interface RequestInitWire {
	method?: string;
	headers?: Array<[string, string]>;
	body?: string;
}

export function requestInitToWire(init?: RequestInit): RequestInitWire | undefined {
	if (!init) return undefined;
	if (init.body != null && typeof init.body !== "string") {
		throw new CrmError("UNSUPPORTED_BODY", "Plugin requests support string bodies only", 400);
	}
	return {
		method: init.method,
		headers: init.headers ? [...new Headers(init.headers)] : undefined,
		body: init.body ?? undefined,
	};
}
