import { CrmError } from "../db/driver.js";

/**
 * Schedules, all in UTC:
 *   5-field cron      "0 9 * * 1-5"
 *   shortcuts         "@hourly" "@daily" "@weekly" "@monthly" "@yearly"
 *   intervals         "@every 15m" (s, m, h, d; at least 1 minute)
 *   one-shot          "@once 2027-01-01T09:00:00Z"
 */

const SHORTCUTS: Record<string, string> = {
	"@hourly": "0 * * * *",
	"@daily": "0 0 * * *",
	"@weekly": "0 0 * * 0",
	"@monthly": "0 0 1 * *",
	"@yearly": "0 0 1 1 *",
};

const RANGES: Array<[number, number]> = [
	[0, 59],
	[0, 23],
	[1, 31],
	[1, 12],
	[0, 6],
];

function invalid(schedule: string): CrmError {
	return new CrmError("INVALID_SCHEDULE", `Invalid schedule "${schedule}"`, 400);
}

function parseField(text: string, [min, max]: [number, number], schedule: string): Set<number> {
	const values = new Set<number>();
	for (const part of text.split(",")) {
		const [rangeText, stepText] = part.split("/");
		const step = stepText === undefined ? 1 : Number(stepText);
		if (!Number.isInteger(step) || step < 1) throw invalid(schedule);
		let lo: number;
		let hi: number;
		if (rangeText === "*") {
			lo = min;
			hi = max;
		} else if (rangeText?.includes("-")) {
			const [a, b] = rangeText.split("-").map(Number);
			lo = a!;
			hi = b!;
		} else {
			lo = Number(rangeText);
			hi = stepText === undefined ? lo : max;
		}
		if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
			// Sunday may be written as 7.
			if (min === 0 && max === 6 && lo === 7 && hi === 7) {
				values.add(0);
				continue;
			}
			throw invalid(schedule);
		}
		for (let v = lo; v <= hi; v += step) values.add(v);
	}
	return values;
}

const INTERVAL = /^@every\s+(\d+)\s*([smhd])$/;
const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** Validate a schedule; throws CrmError when it cannot run. */
export function validateSchedule(schedule: string): void {
	nextRun(schedule, Date.now(), true);
}

/**
 * The next time `schedule` fires strictly after `from` (ms epoch), or null
 * for a one-shot that has passed.
 */
export function nextRun(schedule: string, from: number, validating = false): number | null {
	const trimmed = schedule.trim();
	if (trimmed.startsWith("@once")) {
		const t = Date.parse(trimmed.slice(5).trim());
		if (Number.isNaN(t)) throw invalid(schedule);
		if (validating) return t;
		return t > from ? t : null;
	}
	const interval = INTERVAL.exec(trimmed);
	if (interval) {
		const ms = Number(interval[1]) * UNIT_MS[interval[2] as keyof typeof UNIT_MS];
		if (ms < 60_000) throw invalid(schedule);
		return from + ms;
	}
	const expr = SHORTCUTS[trimmed] ?? trimmed;
	const parts = expr.split(/\s+/);
	if (parts.length !== 5) throw invalid(schedule);
	const [minutes, hours, days, months, weekdays] = parts.map((p, i) => parseField(p, RANGES[i]!, schedule)) as [
		Set<number>,
		Set<number>,
		Set<number>,
		Set<number>,
		Set<number>,
	];
	// Standard cron: if both day-of-month and day-of-week are restricted, either matches.
	const domAny = parts[2] === "*";
	const dowAny = parts[4] === "*";
	const dayMatches = (d: Date) => {
		const dom = days.has(d.getUTCDate());
		const dow = weekdays.has(d.getUTCDay());
		if (domAny && dowAny) return true;
		if (domAny) return dow;
		if (dowAny) return dom;
		return dom || dow;
	};

	const d = new Date(Math.floor(from / 60_000) * 60_000 + 60_000);
	const limit = from + 5 * 366 * 86_400_000;
	while (d.getTime() <= limit) {
		if (!months.has(d.getUTCMonth() + 1)) {
			d.setUTCMonth(d.getUTCMonth() + 1, 1);
			d.setUTCHours(0, 0, 0, 0);
			continue;
		}
		if (!dayMatches(d)) {
			d.setUTCDate(d.getUTCDate() + 1);
			d.setUTCHours(0, 0, 0, 0);
			continue;
		}
		if (!hours.has(d.getUTCHours())) {
			d.setUTCHours(d.getUTCHours() + 1, 0, 0, 0);
			continue;
		}
		if (!minutes.has(d.getUTCMinutes())) {
			d.setUTCMinutes(d.getUTCMinutes() + 1, 0, 0);
			continue;
		}
		return d.getTime();
	}
	throw invalid(schedule);
}
