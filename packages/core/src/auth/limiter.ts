/** At most `max` calls a minute for each key. In memory: a restart forgets, which is fine for slowing a flood down. */
/** One caller for a limit: an IPv6 network hands each customer a whole /64. */
export function networkOf(ip: string): string {
	if (!ip.includes(":")) return ip;
	const [head = "", tail] = ip.split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
	return groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":");
}

export class RateLimiter {
	private readonly seen = new Map<string, number>();
	private window = 0;

	constructor(
		private readonly max: number,
		private readonly now: () => number = Date.now,
		private readonly windowMs = 60_000,
	) {}

	allow(key: string): boolean {
		const window = Math.floor(this.now() / this.windowMs);
		if (window !== this.window) {
			this.seen.clear();
			this.window = window;
		}
		const count = (this.seen.get(key) ?? 0) + 1;
		if (count > this.max) return false;
		this.seen.set(key, count);
		return true;
	}
}
