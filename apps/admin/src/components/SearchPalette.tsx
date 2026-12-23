import { CommandPalette, Loader } from "@cloudflare/kumo";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../lib/api";
import { href, searchPlaceholder, useApp } from "../lib/app";
import { useDebounced } from "../lib/hooks";
import { iconFor } from "../lib/icons";
import type { EntryRef } from "../lib/types";

type Hit = EntryRef & { snippet: string };
interface HitGroup {
	id: string;
	label: string;
	items: Hit[];
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'" };

function decode(s: string): string {
	return s.replace(/&(amp|lt|gt|quot|#39|#x27);/g, (m) => ENTITIES[m] ?? m);
}

/**
 * The server escapes snippets and marks matches with <mark>. They are rendered
 * as React text, never as HTML, so a stored value can't inject markup.
 */
export function Snippet({ html }: { html: string }) {
	const parts = html.split(/<mark>(.*?)<\/mark>/g);
	return (
		<span className="snippet">
			{parts.map((p, i) => (i % 2 ? <mark key={i}>{decode(p)}</mark> : <span key={i}>{decode(p)}</span>))}
		</span>
	);
}

export function SearchPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
	const app = useApp();
	const router = useRouter();
	const [query, setQuery] = useState("");
	const q = useDebounced(query.trim(), 180);
	const results = useQuery({
		queryKey: ["search", q],
		queryFn: () => api<{ items: Hit[] }>("/api/search", { query: { q, limit: 30 } }),
		enabled: open && q.length > 0,
		staleTime: 10_000,
	});

	const labels = new Map(app.collections.map((c) => [c.slug, c]));
	const groups: HitGroup[] = [];
	for (const hit of results.data?.items ?? []) {
		let g = groups.find((x) => x.id === hit.collection);
		if (!g) {
			g = { id: hit.collection, label: labels.get(hit.collection)?.label ?? hit.collection, items: [] };
			groups.push(g);
		}
		g.items.push(hit);
	}

	const go = (hit: Hit, newTab: boolean) => {
		const to = href.entry(hit.collection, hit.id);
		if (newTab) window.open(to, "_blank", "noopener");
		else void router.navigate({ href: to });
		onOpenChange(false);
		setQuery("");
	};

	return (
		<CommandPalette.Root<HitGroup, Hit>
			open={open}
			onOpenChange={onOpenChange}
			items={groups}
			value={query}
			onValueChange={setQuery}
			itemToStringValue={(g) => g.label}
			filter={() => true}
			getSelectableItems={(gs) => gs.flatMap((g) => g.items)}
			onSelect={(hit, { newTab }) => go(hit, newTab)}
		>
			<CommandPalette.Input placeholder={searchPlaceholder(app.collections)} />
			<CommandPalette.List>
				{results.isFetching && !results.data ? (
					<div className="flex justify-center py-8">
						<Loader />
					</div>
				) : (
					<CommandPalette.Results>
						{(group: HitGroup) => {
							const Icon = iconFor(labels.get(group.id)?.icon);
							return (
								<CommandPalette.Group key={group.id} items={group.items}>
									<CommandPalette.GroupLabel>{group.label}</CommandPalette.GroupLabel>
									<CommandPalette.Items>
										{(hit: Hit) => (
											<CommandPalette.Item key={`${hit.collection}/${hit.id}`} value={hit} onClick={(e) => go(hit, e.metaKey || e.ctrlKey)}>
												<span className="flex min-w-0 items-start gap-3">
													<Icon className="mt-0.5 size-4 shrink-0 text-kumo-subtle" />
													<span className="min-w-0">
														<span className="block truncate text-kumo-default">{hit.title}</span>
														{hit.snippet && (
															<span className="block truncate text-xs text-kumo-subtle">
																<Snippet html={hit.snippet} />
															</span>
														)}
													</span>
												</span>
											</CommandPalette.Item>
										)}
									</CommandPalette.Items>
								</CommandPalette.Group>
							);
						}}
					</CommandPalette.Results>
				)}
				<CommandPalette.Empty>{q ? (results.isFetching ? "Searching…" : "No matches") : "Type to search everything"}</CommandPalette.Empty>
			</CommandPalette.List>
			<CommandPalette.Footer>
				<span className="flex items-center gap-2">
					<kbd className="rounded border border-kumo-hairline bg-kumo-base px-1.5 py-0.5 text-[10px]">↑↓</kbd>
					<span>Navigate</span>
				</span>
				<span className="flex items-center gap-2">
					<kbd className="rounded border border-kumo-hairline bg-kumo-base px-1.5 py-0.5 text-[10px]">↵</kbd>
					<span>Open</span>
				</span>
			</CommandPalette.Footer>
		</CommandPalette.Root>
	);
}
