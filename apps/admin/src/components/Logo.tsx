import { cn } from "@cloudflare/kumo";

/** the-crm's mark: an open ring (the customer record) around a point (the customer). */
export function LogoMark({ className }: { className?: string }) {
	return (
		<svg viewBox="0 0 32 32" aria-hidden="true" className={cn("size-7 shrink-0", className)}>
			<rect width="32" height="32" rx="8" className="fill-kumo-brand" />
			<path d="M21 10.5a8 8 0 1 0 0 11" fill="none" stroke="white" strokeWidth="3.2" strokeLinecap="round" />
			<circle cx="21.5" cy="16" r="2.2" fill="white" />
		</svg>
	);
}

export function Logo({ className }: { className?: string }) {
	return (
		<span className={cn("inline-flex items-center gap-2", className)}>
			<LogoMark />
			<span className="text-base font-semibold tracking-tight text-kumo-default">the-crm</span>
		</span>
	);
}
