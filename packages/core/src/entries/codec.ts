import { CrmError, type SqlValue } from "../db/driver.js";
import type { CollectionDef, FieldDef } from "../schema/types.js";
import { isRecord } from "../util.js";

export interface Issue {
	path: string;
	message: string;
}

export function validationError(issues: Issue[]): CrmError {
	return new CrmError("VALIDATION_ERROR", issues.map((i) => `${i.path}: ${i.message}`).join("; "), 400, { issues });
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[0-9 ()./-]{3,40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT = 1000;
const MAX_LONG_TEXT = 100_000;
const MAX_FILES = 20;

function isEmpty(value: unknown): boolean {
	return value === undefined || value === null || (typeof value === "string" && value.trim() === "") || (Array.isArray(value) && value.length === 0);
}

function checkRange(field: FieldDef, value: number, unit: string, issues: Issue[]): void {
	if (field.min !== null && value < field.min) issues.push({ path: field.slug, message: `Must be at least ${field.min}${unit}` });
	if (field.max !== null && value > field.max) issues.push({ path: field.slug, message: `Must be at most ${field.max}${unit}` });
}

function checkChoice(field: FieldDef, value: string, issues: Issue[]): void {
	if (field.options?.length && !field.options.includes(value)) {
		issues.push({ path: field.slug, message: `Must be one of ${field.options.join(", ")}` });
	}
}

/** Normalise one value for its field, or record why it is invalid. */
function normalise(field: FieldDef, value: unknown, issues: Issue[]): unknown {
	const before = issues.length;
	const fail = (message: string) => {
		issues.push({ path: field.slug, message });
		return undefined;
	};
	switch (field.type) {
		case "text":
		case "longText":
		case "email":
		case "phone":
		case "url": {
			if (typeof value !== "string") return fail("Must be text");
			const text = field.type === "longText" ? value : value.trim();
			if (text.length > (field.type === "longText" ? MAX_LONG_TEXT : MAX_TEXT)) return fail("Too long");
			checkRange(field, text.length, " characters", issues);
			if (field.type === "email" && !EMAIL.test(text)) return fail("Must be an email address");
			if (field.type === "phone" && !PHONE.test(text)) return fail("Must be a phone number");
			if (field.type === "url") {
				let url: URL | null = null;
				try {
					url = new URL(text);
				} catch {
					url = null;
				}
				if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return fail("Must be an http(s) link");
			}
			return issues.length > before ? undefined : field.type === "email" ? text.toLowerCase() : text;
		}
		case "number":
		case "money":
		case "integer": {
			const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
			if (typeof n !== "number" || !Number.isFinite(n)) return fail("Must be a number");
			if (field.type === "integer" && !Number.isInteger(n)) return fail("Must be a whole number");
			checkRange(field, n, "", issues);
			return n;
		}
		case "boolean":
			if (value === "true") return true;
			if (value === "false") return false;
			if (typeof value !== "boolean") return fail("Must be true or false");
			return value;
		case "date": {
			if (typeof value !== "string") return fail("Must be a date");
			const day = value.slice(0, 10);
			if (!DATE.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`)) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) {
				return fail("Must be a date (YYYY-MM-DD)");
			}
			return day;
		}
		case "datetime": {
			if (typeof value !== "string" || Number.isNaN(Date.parse(value))) return fail("Must be a date and time");
			return new Date(value).toISOString();
		}
		case "select":
			if (typeof value !== "string") return fail("Must be one of the options");
			checkChoice(field, value, issues);
			return value;
		case "multiSelect": {
			if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) return fail("Must be a list of options");
			for (const v of value as string[]) checkChoice(field, v, issues);
			return [...new Set(value as string[])];
		}
		case "reference":
			if (typeof value !== "string") return fail("Must be an entry id");
			return value;
		case "json":
			try {
				JSON.stringify(value);
			} catch {
				return fail("Must be JSON");
			}
			return value;
		case "file": {
			// Only the ids count: what each file is comes from its upload (see Files.resolve).
			const ids = Array.isArray(value) ? value.map((v) => (isRecord(v) ? v.id : v)) : [null];
			if (ids.some((id) => typeof id !== "string" || !id)) return fail("Must be a list of uploaded files");
			if (ids.length > MAX_FILES) return fail(`At most ${MAX_FILES} files`);
			return ids.map((id) => ({ id }));
		}
	}
}

/**
 * Check `data` against the collection's fields and normalise it. On create,
 * missing fields take their default and required ones must be present; on
 * update only the keys given are touched.
 */
export function validateData(def: CollectionDef, data: unknown, mode: "create" | "update"): Record<string, unknown> {
	if (!isRecord(data)) throw validationError([{ path: "data", message: "Must be an object" }]);
	const fields = new Map(def.fields.map((f) => [f.slug, f]));
	const issues: Issue[] = [];
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(data)) {
		if (!fields.has(key)) issues.push({ path: key, message: "Unknown field" });
	}
	for (const field of fields.values()) {
		const given = Object.hasOwn(data, field.slug);
		let value = given ? data[field.slug] : undefined;
		if (!given && mode === "update") continue;
		if (!given && field.defaultValue !== null) value = field.defaultValue;
		if (isEmpty(value)) {
			if (field.required) issues.push({ path: field.slug, message: "Required" });
			else out[field.slug] = null;
			continue;
		}
		const normalised = normalise(field, value, issues);
		if (normalised !== undefined) out[field.slug] = normalised;
	}
	if (issues.length) throw validationError(issues);
	return out;
}

export function encodeValue(field: FieldDef, value: unknown): SqlValue {
	if (value === null || value === undefined) return null;
	switch (field.columnType) {
		case "JSON":
			return JSON.stringify(value);
		case "INTEGER":
			return typeof value === "boolean" ? (value ? 1 : 0) : Number(value);
		case "REAL":
			return Number(value);
		default:
			return String(value);
	}
}

export function decodeValue(field: FieldDef, value: SqlValue | undefined): unknown {
	if (value === null || value === undefined) return null;
	if (field.type === "boolean") return Number(value) !== 0;
	if (field.columnType === "JSON") {
		try {
			return JSON.parse(String(value));
		} catch {
			return null;
		}
	}
	if (field.columnType === "INTEGER" || field.columnType === "REAL") return Number(value);
	return String(value);
}

/** The text the search index keeps for an entry. */
export function searchText(def: CollectionDef, data: Record<string, unknown>): { title: string; body: string } {
	const title = def.titleField ? String(data[def.titleField] ?? "") : "";
	const body = def.fields
		.filter((f) => f.searchable && f.slug !== def.titleField)
		.map((f) => (f.type === "file" && Array.isArray(data[f.slug]) ? (data[f.slug] as Array<{ name: string }>).map((file) => file.name).join(" ") : data[f.slug]))
		.filter((v) => typeof v === "string" && v !== "")
		.join(" ");
	return { title, body };
}
