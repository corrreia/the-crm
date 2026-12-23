import { Badge } from "@cloudflare/kumo";
import { CheckIcon } from "@phosphor-icons/react";
import { href } from "../lib/app";
import { formatValue, isEmpty } from "../lib/format";
import type { Field, FileRef, Settings } from "../lib/types";
import { AppLink } from "./AppLink";
import { useEntryTitle } from "./EntryPicker";
import { FileLinks, type FileOwner } from "./Files";

function RefLabel({ collection, id }: { collection: string; id: string }) {
	const title = useEntryTitle(collection, id);
	return (
		<AppLink
			href={href.entry(collection, id)}
			onClick={(e) => e.stopPropagation()}
			className="text-kumo-link hover:underline"
		>
			{title.data ?? (title.isLoading ? "…" : id)}
		</AppLink>
	);
}

/** Option values are often identifiers ("past_due"); read them as words. */
function optionLabel(value: unknown): string {
	return String(value).replace(/_/g, " ");
}

/** A field value for tables and summaries. Files need the entry they are on to open. */
export function ValueView({ field, value, settings, entry }: { field: Field; value: unknown; settings?: Settings; entry?: FileOwner }) {
	if (isEmpty(value)) return <span className="text-kumo-inactive">—</span>;
	switch (field.type) {
		case "select":
			return <Badge variant="secondary">{optionLabel(value)}</Badge>;
		case "multiSelect":
			return (
				<span className="inline-flex flex-wrap gap-1">
					{(Array.isArray(value) ? value : [value]).map((v) => (
						<Badge key={String(v)} variant="secondary">
							{optionLabel(v)}
						</Badge>
					))}
				</span>
			);
		case "file":
			return <FileLinks files={value as FileRef[]} owner={entry} />;
		case "boolean":
			return value ? <CheckIcon className="text-kumo-success" aria-label="Yes" weight="bold" /> : <span className="text-kumo-subtle">No</span>;
		case "reference":
			return field.target ? <RefLabel collection={field.target} id={String(value)} /> : <span>{String(value)}</span>;
		case "email":
			return (
				<a href={`mailto:${encodeURIComponent(String(value)).replaceAll("%40", "@")}`} onClick={(e) => e.stopPropagation()} className="text-kumo-link hover:underline">
					{String(value)}
				</a>
			);
		case "url": {
			const s = String(value);
			const safe = /^https?:\/\//i.test(s);
			return safe ? (
				<a href={s} target="_blank" rel="noreferrer noopener" onClick={(e) => e.stopPropagation()} className="text-kumo-link hover:underline">
					{s.replace(/^https?:\/\//i, "")}
				</a>
			) : (
				<span>{s}</span>
			);
		}
		case "number":
		case "money":
		case "integer":
			return <span className="tabular">{formatValue(field, value, settings)}</span>;
		default:
			return <span>{formatValue(field, value, settings)}</span>;
	}
}
