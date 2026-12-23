import { Banner, Button, cn, Empty, LayerCard, SkeletonLine } from "@cloudflare/kumo";
import { WarningCircleIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { errorMessage } from "../lib/api";

export function Page({ children, width = "wide" }: { children: ReactNode; width?: "narrow" | "base" | "wide" }) {
	return (
		<div
			className={cn(
				"mx-auto flex w-full flex-col gap-6 px-4 py-6 sm:px-6 lg:px-8 lg:py-8",
				width === "narrow" && "max-w-3xl",
				width === "base" && "max-w-5xl",
				width === "wide" && "max-w-7xl",
			)}
		>
			{children}
		</div>
	);
}

export function PageHeader({
	title,
	description,
	actions,
	eyebrow,
	icon,
}: {
	title: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	eyebrow?: ReactNode;
	icon?: ReactNode;
}) {
	return (
		<header className="flex flex-wrap items-start justify-between gap-4">
			<div className="flex min-w-0 items-start gap-3">
				{icon && (
					<span className="mt-0.5 inline-flex size-10 shrink-0 items-center justify-center rounded-lg bg-kumo-recessed text-kumo-strong ring-1 ring-kumo-hairline">
						{icon}
					</span>
				)}
				<div className="min-w-0">
					{eyebrow && <div className="mb-1 text-sm text-kumo-subtle">{eyebrow}</div>}
					<h1 className="truncate text-2xl font-semibold tracking-tight text-kumo-default">{title}</h1>
					{description && <p className="mt-1 text-sm text-kumo-subtle">{description}</p>}
				</div>
			</div>
			{actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
		</header>
	);
}

/** A titled card section. */
export function Section({
	title,
	description,
	actions,
	children,
	className,
	flush,
}: {
	title?: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	children: ReactNode;
	className?: string;
	/** No inner padding, for tables that run edge to edge. */
	flush?: boolean;
}) {
	return (
		<LayerCard className={cn("overflow-hidden p-0", className)}>
			{(title || actions) && (
				<div className="flex flex-wrap items-center justify-between gap-3 border-b border-kumo-hairline px-5 py-3.5">
					<div className="min-w-0">
						{title && <h2 className="text-sm font-semibold text-kumo-default">{title}</h2>}
						{description && <p className="mt-0.5 text-xs text-kumo-subtle">{description}</p>}
					</div>
					{actions && <div className="flex items-center gap-2">{actions}</div>}
				</div>
			)}
			<div className={flush ? undefined : "p-5"}>{children}</div>
		</LayerCard>
	);
}

export function ErrorState({ error, onRetry, title = "Couldn't load this" }: { error: unknown; onRetry?: () => void; title?: string }) {
	return (
		<Banner
			variant="error"
			icon={<WarningCircleIcon />}
			title={title}
			description={errorMessage(error)}
			action={onRetry ? <Button size="sm" variant="secondary" onClick={onRetry}>Try again</Button> : undefined}
		/>
	);
}

export function EmptyState({ icon, title, description, action }: { icon?: ReactNode; title: string; description?: string; action?: ReactNode }) {
	return (
		<div className="flex flex-col items-center px-6 py-12">
			<Empty icon={icon} title={title} description={description} contents={action} />
		</div>
	);
}

export function SkeletonRows({ rows = 6, className }: { rows?: number; className?: string }) {
	return (
		<div className={cn("flex flex-col gap-3 p-5", className)} aria-busy="true" aria-label="Loading">
			{Array.from({ length: rows }, (_, i) => (
				<SkeletonLine key={i} />
			))}
		</div>
	);
}

/** Label + value pairs in a definition list. */
export function Meta({ items }: { items: Array<[string, ReactNode]> }) {
	return (
		<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2.5 text-sm">
			{items.map(([k, v]) => (
				<div key={k} className="contents">
					<dt className="text-kumo-subtle">{k}</dt>
					<dd className="min-w-0 truncate text-right text-kumo-default">{v}</dd>
				</div>
			))}
		</dl>
	);
}

/** A labelled group of controls (checkboxes, switches) laid out below its label. */
export function Fieldset({ label, description, error, children }: { label: ReactNode; description?: ReactNode; error?: string; children: ReactNode }) {
	return (
		<fieldset className="flex min-w-0 flex-col gap-2">
			<legend className="mb-2 text-base font-medium text-kumo-default">{label}</legend>
			<div className="flex flex-wrap gap-x-5 gap-y-2">{children}</div>
			{description && <p className="text-sm text-kumo-subtle">{description}</p>}
			{error && <p className="text-sm text-kumo-danger">{error}</p>}
		</fieldset>
	);
}
