import type { FileRef, Field, Settings } from "./types";

function partsIn(date: Date, timeZone: string | undefined) {
	const fmt = new Intl.DateTimeFormat("en-GB", {
		timeZone: timeZone || undefined,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	const p: Record<string, string> = {};
	for (const part of fmt.formatToParts(date)) p[part.type] = part.value;
	return { y: p.year ?? "", m: p.month ?? "", d: p.day ?? "", hh: p.hour ?? "", mm: p.minute ?? "" };
}

/** Applies the workspace's date format (YYYY, MM, DD, M, D); falls back to an unambiguous default. */
function applyDateFormat(y: string, m: string, d: string, format: string | undefined): string {
	const f = format?.trim() || "YYYY-MM-DD";
	if (!/YYYY|MM|DD/.test(f)) return `${y}-${m}-${d}`;
	return f.replace(/YYYY|MM|DD|M|D/g, (t) =>
		t === "YYYY" ? y : t === "MM" ? m : t === "DD" ? d : t === "M" ? String(Number(m)) : String(Number(d)),
	);
}

/** A `date` field value (YYYY-MM-DD), shown in the workspace's format without any timezone shift. */
export function formatDay(value: string, settings?: Settings): string {
	const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
	if (!m) return value;
	return applyDateFormat(m[1]!, m[2]!, m[3]!, settings?.dateFormat);
}

export function formatDateTime(iso: string | null | undefined, settings?: Settings): string {
	if (!iso) return "";
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const p = partsIn(date, settings?.timezone);
	return `${applyDateFormat(p.y, p.m, p.d, settings?.dateFormat)} ${p.hh}:${p.mm}`;
}

export function formatDate(iso: string | null | undefined, settings?: Settings): string {
	if (!iso) return "";
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const p = partsIn(date, settings?.timezone);
	return applyDateFormat(p.y, p.m, p.d, settings?.dateFormat);
}

/** The day (YYYY-MM-DD) a `date` or `datetime` value falls on where the workspace is; a date is already one. */
export function dayIn(value: string, settings?: Settings): string {
	const date = new Date(value);
	if (value.length === 10 || Number.isNaN(date.getTime())) return value.slice(0, 10);
	const p = partsIn(date, settings?.timezone);
	return `${p.y}-${p.m}-${p.d}`;
}

export function todayIn(settings?: Settings): string {
	return dayIn(new Date().toISOString(), settings);
}

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

export function relativeTime(iso: string | null | undefined): string {
	if (!iso) return "";
	const then = new Date(iso).getTime();
	if (Number.isNaN(then)) return "";
	const secs = Math.round((then - Date.now()) / 1000);
	const abs = Math.abs(secs);
	if (abs < 45) return "just now";
	if (abs < 3600) return rtf.format(Math.round(secs / 60), "minute");
	if (abs < 86400) return rtf.format(Math.round(secs / 3600), "hour");
	if (abs < 86400 * 30) return rtf.format(Math.round(secs / 86400), "day");
	if (abs < 86400 * 365) return rtf.format(Math.round(secs / (86400 * 30)), "month");
	return rtf.format(Math.round(secs / (86400 * 365)), "year");
}

const formatters = new Map<string, Intl.NumberFormat>();

/** Number formats are costly to build and a list draws hundreds of cells, so each one is kept. */
function numberFormat(locale: string | undefined, options: Intl.NumberFormatOptions): Intl.NumberFormat {
	const key = `${locale ?? ""}|${JSON.stringify(options)}`;
	let fmt = formatters.get(key);
	if (!fmt) {
		try {
			fmt = new Intl.NumberFormat(locale || "en-GB", options);
		} catch {
			fmt = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });
		}
		formatters.set(key, fmt);
	}
	return fmt;
}

export function formatCount(n: number, settings?: Settings): string {
	return numberFormat(settings?.locale, {}).format(n);
}

/** An amount in the workspace's currency, written the workspace's way: €1 234,50 or €1,234.50. */
export function formatMoney(n: number, settings?: Settings): string {
	return numberFormat(settings?.locale, { style: "currency", currency: settings?.currency || "EUR" }).format(n);
}

/** Month and year of a date, in the workspace's language: "December 2026" or "dezembro de 2026". */
export function formatMonth(date: Date, settings?: Settings): string {
	try {
		return new Intl.DateTimeFormat(settings?.locale || "en-GB", { month: "long", year: "numeric", timeZone: settings?.timezone || undefined }).format(date);
	} catch {
		return new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric" }).format(date);
	}
}

export function isEmpty(value: unknown): boolean {
	return value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
}

/** A plain-text rendering of a field value, for tables and read-only views. */
export function formatValue(field: Field, value: unknown, settings?: Settings): string {
	if (isEmpty(value)) return "";
	switch (field.type) {
		case "boolean":
			return value ? "Yes" : "No";
		case "number":
		case "integer":
			return typeof value === "number" ? numberFormat(settings?.locale, { maximumFractionDigits: 2 }).format(value) : String(value);
		case "money":
			return typeof value === "number" ? formatMoney(value, settings) : String(value);
		case "date":
			return formatDay(String(value), settings);
		case "datetime":
			return formatDateTime(String(value), settings);
		case "multiSelect":
			return Array.isArray(value) ? value.join(", ") : String(value);
		case "file":
			return Array.isArray(value) ? (value as FileRef[]).map((f) => f.name).join(", ") : String(value);
		case "json":
			return JSON.stringify(value);
		default:
			return String(value);
	}
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const mb = bytes / 1024 / 1024;
	return mb < 1 ? `${Math.round(bytes / 1024)} KB` : `${mb < 10 ? Math.round(mb * 10) / 10 : Math.round(mb)} MB`;
}

export function initials(name: string | null | undefined, fallback = "?"): string {
	const words = (name ?? "").trim().split(/[\s@._-]+/).filter(Boolean);
	if (!words.length) return fallback;
	const first = words[0]!.charAt(0);
	const second = words.length > 1 ? words[words.length - 1]!.charAt(0) : words[0]!.charAt(1);
	return (first + (second ?? "")).toUpperCase();
}

export function slugify(label: string): string {
	return label
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.replace(/^(\d)/, "f_$1")
		.slice(0, 48);
}
