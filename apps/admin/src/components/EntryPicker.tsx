import { Combobox } from "@cloudflare/kumo";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api";
import { useDebounced } from "../lib/hooks";
import type { Entry, EntryList } from "../lib/types";

interface Option {
	id: string;
	title: string;
}

export function useEntryTitle(collection: string | null | undefined, id: string | null | undefined) {
	return useQuery({
		queryKey: ["entry", collection, id],
		queryFn: () => api<Entry>(`/api/entries/${collection}/${encodeURIComponent(id!)}`),
		enabled: !!collection && !!id,
		staleTime: 5 * 60_000,
		select: (e) => e.title,
	});
}

/** Picks one entry of `collection`, searching the server as the user types. */
export function EntryPicker({
	collection,
	value,
	onChange,
	label,
	description,
	error,
	required,
	placeholder,
	disabled,
}: {
	collection: string;
	value: string | null;
	onChange: (id: string | null) => void;
	label?: string;
	description?: string | null;
	error?: string;
	required?: boolean;
	placeholder?: string;
	disabled?: boolean;
}) {
	const [input, setInput] = useState("");
	const q = useDebounced(input.trim(), 200);
	const current = useEntryTitle(collection, value);
	const selected: Option | null = value ? { id: value, title: current.data ?? (current.isLoading ? "Loading…" : value) } : null;
	// While the input shows the selected title, list everything rather than searching for it.
	const search = selected && q === selected.title ? "" : q;
	const list = useQuery({
		queryKey: ["entries", collection, "picker", search],
		queryFn: () => api<EntryList>(`/api/entries/${collection}`, { query: { q: search || undefined, limit: 20 } }),
		staleTime: 30_000,
	});
	const items: Option[] = list.data?.items.map((e) => ({ id: e.id, title: e.title })) ?? [];

	return (
		<Combobox
			items={items}
			value={selected}
			onValueChange={(v: Option | null) => onChange(v?.id ?? null)}
			onInputValueChange={(v: string) => setInput(v)}
			filter={null}
			itemToStringLabel={(o: Option) => o.title}
			isItemEqualToValue={(a: Option, b: Option) => a.id === b.id}
			label={label}
			description={description ?? undefined}
			error={error}
			required={required}
			disabled={disabled}
		>
			<Combobox.TriggerInput placeholder={placeholder ?? "Search…"} />
			<Combobox.Content>
				<Combobox.Empty>{list.isLoading ? "Searching…" : "Nothing found"}</Combobox.Empty>
				<Combobox.List>
					{(o: Option) => (
						<Combobox.Item key={o.id} value={o}>
							{o.title}
						</Combobox.Item>
					)}
				</Combobox.List>
			</Combobox.Content>
		</Combobox>
	);
}
