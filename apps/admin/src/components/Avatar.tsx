import { cn } from "@cloudflare/kumo";
import { initials } from "../lib/format";

export function Avatar({ name, size = "base", className }: { name: string | null | undefined; size?: "sm" | "base" | "lg"; className?: string }) {
	return (
		<span
			aria-hidden="true"
			className={cn(
				"inline-flex shrink-0 select-none items-center justify-center rounded-full bg-kumo-recessed font-medium text-kumo-strong ring-1 ring-kumo-hairline",
				size === "sm" && "size-6 text-[10px]",
				size === "base" && "size-8 text-xs",
				size === "lg" && "size-11 text-sm",
				className,
			)}
		>
			{initials(name)}
		</span>
	);
}
