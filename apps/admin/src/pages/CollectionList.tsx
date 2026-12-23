import { Button, Input, LayerCard, Select, SkeletonLine, Table, Tabs } from "@cloudflare/kumo";
import {
	ArrowCounterClockwiseIcon,
	CaretDownIcon,
	CaretLeftIcon,
	CaretRightIcon,
	CaretUpIcon,
	MagnifyingGlassIcon,
	PlusIcon,
	TrashIcon,
	XIcon,
} from "@phosphor-icons/react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, useRouter, useSearch } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { AppLink } from "../components/AppLink";
import { useBreadcrumbs, useCustomerCrumbs } from "../components/Breadcrumbs";
import { ConfirmDialog } from "../components/Dialogs";
import { EntryPicker } from "../components/EntryPicker";
import { EmptyState, ErrorState, Page, PageHeader } from "../components/Page";
import { useToast } from "../components/toast";
import { ValueView } from "../components/ValueView";
import { api } from "../lib/api";
import { customerCollection, href, listFields, useApp, useCan, useCollection } from "../lib/app";
import { formatCount, formatDateTime, relativeTime } from "../lib/format";
import { useDebounced } from "../lib/hooks";
import { iconFor } from "../lib/icons";
import type { Collection, Entry, EntryList, Field } from "../lib/types";
import { NotFound } from "./NotFound";

const PAGE_SIZE = 50;
const ANY = "__any__";

type FilterValue = string | boolean;
type Filters = Record<string, FilterValue>;

interface ListParams {
	q: string;
	filter: Filters;
	sort: string;
	order: "asc" | "desc";
	trash: boolean;
	customer: string;
}

function str(v: unknown): string {
	return v === undefined || v === null ? "" : String(v);
}

function readParams(search: Record<string, unknown>): ListParams {
	let filter: Filters = {};
	const raw = search.filter;
	if (raw && typeof raw === "object") filter = raw as Filters;
	else if (typeof raw === "string") {
		try {
			filter = JSON.parse(raw) as Filters;
		} catch {
			filter = {};
		}
	}
	return {
		q: str(search.q),
		filter,
		sort: str(search.sort) || "updatedAt",
		order: search.order === "asc" ? "asc" : "desc",
		trash: search.trash === 1 || search.trash === "1" || search.trash === true,
		customer: str(search.customer),
	};
}

function toQuery(p: ListParams): Record<string, string | undefined> {
	return {
		q: p.q || undefined,
		filter: Object.keys(p.filter).length ? JSON.stringify(p.filter) : undefined,
		sort: p.sort !== "updatedAt" ? p.sort : undefined,
		order: p.order !== "desc" ? p.order : undefined,
		trash: p.trash ? "1" : undefined,
		customer: p.customer || undefined,
	};
}

function filterableFields(c: Collection): Field[] {
	return c.fields.filter((f) => f.indexed && (f.type === "select" || f.type === "boolean"));
}

function SortHeader({ label, active, order, onClick }: { label: string; active: boolean; order: "asc" | "desc"; onClick?: () => void }) {
	if (!onClick) return <span>{label}</span>;
	const Icon = active ? (order === "asc" ? CaretUpIcon : CaretDownIcon) : null;
	return (
		<button type="button" onClick={onClick} className="inline-flex items-center gap-1 rounded outline-none hover:text-kumo-default focus-visible:ring-2 focus-visible:ring-kumo-brand">
			{label}
			{Icon ? <Icon className="size-3" weight="bold" /> : <CaretDownIcon className="size-3 opacity-0" />}
		</button>
	);
}

function ListView({ collection }: { collection: Collection }) {
	const app = useApp();
	const router = useRouter();
	const queryClient = useQueryClient();
	const toast = useToast();
	const canWrite = useCan("member");
	const canPurge = useCan("manager");
	const search = useSearch({ strict: false }) as Record<string, unknown>;
	const params = useMemo(() => readParams(search), [search]);
	const customers = customerCollection(app.collections);
	// Filtered to one customer, the list is that customer's: Customers › Ana › Invoices.
	const ownerId = collection.scope === "child" && params.customer ? params.customer : null;
	const ownerCrumbs = useCustomerCrumbs(ownerId);
	useBreadcrumbs([...ownerCrumbs, { label: collection.label }]);

	const setParams = (patch: Partial<ListParams>) => {
		void router.navigate({ href: href.list(collection.slug, toQuery({ ...params, ...patch })), replace: true });
	};

	// The search box is local so typing stays smooth; the URL follows it.
	const [qInput, setQInput] = useState(params.q);
	const q = useDebounced(qInput.trim(), 300);
	useEffect(() => setQInput(params.q), [collection.slug]); // eslint-disable-line react-hooks/exhaustive-deps
	useEffect(() => {
		if (q !== params.q) setParams({ q });
	}, [q]); // eslint-disable-line react-hooks/exhaustive-deps

	const paramsKey = JSON.stringify([collection.slug, params]);
	const [pager, setPager] = useState<{ key: string; stack: Array<string | undefined> }>({ key: paramsKey, stack: [undefined] });
	const stack = pager.key === paramsKey ? pager.stack : [undefined];
	const cursor = stack[stack.length - 1];

	const list = useQuery({
		queryKey: ["entries", collection.slug, "list", params, cursor],
		queryFn: () =>
			api<EntryList>(`/api/entries/${collection.slug}`, {
				query: {
					q: params.q || undefined,
					filter: Object.keys(params.filter).length ? JSON.stringify(params.filter) : undefined,
					sort: params.sort,
					order: params.order,
					trash: params.trash,
					customer: params.customer || undefined,
					limit: PAGE_SIZE,
					cursor,
				},
			}),
		placeholderData: keepPreviousData,
	});

	const fields = listFields(collection);
	const sortable = (f: Field) => f.indexed && f.type !== "multiSelect" && f.type !== "json" && f.type !== "longText";
	const toggleSort = (key: string) =>
		setParams({ sort: key, order: params.sort === key ? (params.order === "asc" ? "desc" : "asc") : key === "updatedAt" || key === "createdAt" ? "desc" : "asc" });

	const invalidate = () => {
		void queryClient.invalidateQueries({ queryKey: ["entries", collection.slug] });
		void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
	};
	const restore = useMutation({
		mutationFn: (e: Entry) => api<Entry>(`/api/entries/${collection.slug}/${encodeURIComponent(e.id)}/restore`, { method: "POST" }),
		onSuccess: (e) => {
			toast.success(`Restored ${e.title}`);
			invalidate();
		},
		onError: (err) => toast.error(err),
	});
	const [purging, setPurging] = useState<Entry | null>(null);

	const filters = filterableFields(collection);
	const hasFilters = !!(params.q || Object.keys(params.filter).length || params.customer);
	const Icon = iconFor(collection.icon);
	const total = list.data?.total ?? 0;
	const start = (stack.length - 1) * PAGE_SIZE;
	const items = list.data?.items ?? [];

	return (
		<Page>
			<PageHeader
				icon={<Icon className="size-5" />}
				title={collection.label}
				description={collection.description ?? undefined}
				actions={
					canWrite &&
					!params.trash && (
						<Button variant="primary" icon={PlusIcon} onClick={() => router.navigate({ href: href.newEntry(collection.slug, params.customer || null) })}>
							New {collection.labelSingular.toLowerCase()}
						</Button>
					)
				}
			/>

			<div className="flex flex-col gap-3">
				<div className="flex flex-wrap items-end gap-2">
					<div className="w-full sm:w-72">
						<Input
							aria-label={`Search ${collection.label.toLowerCase()}`}
							placeholder={`Search ${collection.label.toLowerCase()}…`}
							className="w-full"
							value={qInput}
							onChange={(e) => setQInput(e.target.value)}
						/>
					</div>
					{collection.scope === "child" && customers && (
						<div className="w-full sm:w-60">
							<EntryPicker
								collection={customers.slug}
								value={params.customer || null}
								onChange={(id) => setParams({ customer: id ?? "" })}
								placeholder={`Any ${customers.labelSingular.toLowerCase()}`}
							/>
						</div>
					)}
					{filters.map((f) => {
						const current = params.filter[f.slug];
						const items =
							f.type === "boolean"
								? [
										{ value: ANY, label: `${f.label}: any` },
										{ value: "true", label: `${f.label}: yes` },
										{ value: "false", label: `${f.label}: no` },
									]
								: [{ value: ANY, label: `${f.label}: any` }, ...(f.options ?? []).map((o) => ({ value: o, label: o }))];
						return (
							<Select
									key={f.slug}
									aria-label={f.label}
									value={current === undefined ? ANY : String(current)}
									items={items}
									onValueChange={(v) => {
										const next = { ...params.filter };
										if (v === ANY || v == null) delete next[f.slug];
										else next[f.slug] = f.type === "boolean" ? v === "true" : String(v);
										setParams({ filter: next });
									}}
									renderValue={(v) => items.find((i) => i.value === v)?.label ?? f.label}
								/>
						);
					})}
					{hasFilters && (
						<Button
							variant="ghost"
							icon={XIcon}
							onClick={() => {
								setQInput("");
								setParams({ q: "", filter: {}, customer: "" });
							}}
						>
							Clear
						</Button>
					)}
					<div className="ml-auto">
						<Tabs
							variant="segmented"
							value={params.trash ? "trash" : "all"}
							onValueChange={(v) => setParams({ trash: v === "trash" })}
							tabs={[
								{ value: "all", label: "All" },
								{ value: "trash", label: "Trash" },
							]}
						/>
					</div>
				</div>

				{list.error ? (
					<ErrorState error={list.error} onRetry={() => list.refetch()} />
				) : (
					<LayerCard className="overflow-hidden p-0">
						{list.isLoading ? (
							<div className="flex flex-col gap-3 p-5">
								{Array.from({ length: 8 }, (_, i) => (
									<SkeletonLine key={i} />
								))}
							</div>
						) : items.length === 0 ? (
							params.trash ? (
								<EmptyState icon={<TrashIcon size={28} />} title="Trash is empty" description={`Trashed ${collection.label.toLowerCase()} show up here until someone deletes them for good.`} />
							) : hasFilters ? (
								<EmptyState icon={<MagnifyingGlassIcon size={28} />} title="No matches" description="Try other words or clear the filters." />
							) : (
								<EmptyState
									icon={<Icon size={28} />}
									title={`No ${collection.label.toLowerCase()} yet`}
									description={collection.description ?? undefined}
									action={
										canWrite && (
											<Button variant="primary" icon={PlusIcon} onClick={() => router.navigate({ href: href.newEntry(collection.slug) })}>
												New {collection.labelSingular.toLowerCase()}
											</Button>
										)
									}
								/>
							)
						) : (
							<div className={list.isPlaceholderData ? "overflow-x-auto opacity-60 transition-opacity" : "overflow-x-auto"}>
								<Table>
									<Table.Header>
										<Table.Row>
											{fields.map((f) => (
												<Table.Head key={f.slug}>
													<SortHeader
														label={f.label}
														active={params.sort === f.slug}
														order={params.order}
														onClick={sortable(f) ? () => toggleSort(f.slug) : undefined}
													/>
												</Table.Head>
											))}
											{!fields.some((f) => f.slug === collection.titleField) && <Table.Head>Name</Table.Head>}
											<Table.Head className="w-36 text-right">
												<SortHeader
													label={params.trash ? "Trashed" : "Updated"}
													active={params.sort === "updatedAt"}
													order={params.order}
													onClick={() => toggleSort("updatedAt")}
												/>
											</Table.Head>
											{params.trash && <Table.Head className="w-48" />}
										</Table.Row>
									</Table.Header>
									<Table.Body>
										{items.map((e) => (
											<Table.Row
												key={e.id}
												className={params.trash ? undefined : "cursor-pointer"}
												onClick={params.trash ? undefined : () => router.navigate({ href: href.entry(collection.slug, e.id) })}
											>
												{fields.map((f, i) => (
													<Table.Cell key={f.slug} className="max-w-72 truncate">
														{i === 0 && f.slug === collection.titleField ? (
															<AppLink
																href={href.entry(collection.slug, e.id)}
																onClick={(ev) => ev.stopPropagation()}
																className="font-medium text-kumo-default hover:underline"
															>
																{e.title}
															</AppLink>
														) : (
															<ValueView field={f} value={e.data[f.slug]} settings={app.settings} entry={e} />
														)}
													</Table.Cell>
												))}
												{!fields.some((f) => f.slug === collection.titleField) && (
													<Table.Cell className="max-w-72 truncate">
														<AppLink href={href.entry(collection.slug, e.id)} onClick={(ev) => ev.stopPropagation()} className="font-medium text-kumo-default hover:underline">
															{e.title}
														</AppLink>
													</Table.Cell>
												)}
												<Table.Cell className="text-right text-kumo-subtle" title={formatDateTime(params.trash ? e.deletedAt : e.updatedAt, app.settings)}>
													{relativeTime(params.trash ? e.deletedAt : e.updatedAt)}
												</Table.Cell>
												{params.trash && (
													<Table.Cell className="text-right">
														<div className="flex justify-end gap-1.5">
															{canWrite && (
																<Button size="sm" variant="secondary" icon={ArrowCounterClockwiseIcon} loading={restore.isPending && restore.variables?.id === e.id} onClick={() => restore.mutate(e)}>
																	Restore
																</Button>
															)}
															{canPurge && (
																<Button size="sm" variant="secondary-destructive" onClick={() => setPurging(e)}>
																	Delete
																</Button>
															)}
														</div>
													</Table.Cell>
												)}
											</Table.Row>
										))}
									</Table.Body>
								</Table>
							</div>
						)}
						{items.length > 0 && (
							<div className="flex items-center justify-between gap-3 border-t border-kumo-hairline px-4 py-2.5 text-sm text-kumo-subtle">
								<span className="tabular">
									{formatCount(start + 1)}–{formatCount(start + items.length)} of {formatCount(total)}
								</span>
								<div className="flex gap-1.5">
									<Button
										size="sm"
										variant="secondary"
										shape="square"
										icon={CaretLeftIcon}
										aria-label="Previous page"
										disabled={stack.length <= 1}
										onClick={() => setPager({ key: paramsKey, stack: stack.slice(0, -1) })}
									/>
									<Button
										size="sm"
										variant="secondary"
										shape="square"
										icon={CaretRightIcon}
										aria-label="Next page"
										disabled={!list.data?.nextCursor}
										onClick={() => setPager({ key: paramsKey, stack: [...stack, list.data?.nextCursor ?? undefined] })}
									/>
								</div>
							</div>
						)}
					</LayerCard>
				)}
			</div>

			<ConfirmDialog
				open={!!purging}
				onOpenChange={(o) => !o && setPurging(null)}
				title={`Delete ${purging?.title ?? ""} for good?`}
				description={
					collection.scope === "customer"
						? "This deletes the customer and everything they own. It can't be undone."
						: "This can't be undone."
				}
				confirmLabel="Delete for good"
				onConfirm={async () => {
					if (!purging) return;
					try {
						await api(`/api/entries/${collection.slug}/${encodeURIComponent(purging.id)}`, { method: "DELETE", query: { permanent: 1 } });
						toast.success(`Deleted ${purging.title}`);
						invalidate();
					} catch (err) {
						toast.error(err);
						throw err;
					}
				}}
			/>
		</Page>
	);
}

export function CollectionList() {
	const { collection: slug } = useParams({ strict: false }) as { collection?: string };
	const collection = useCollection(slug);
	if (!collection) return <NotFound what="collection" />;
	return <ListView key={collection.slug} collection={collection} />;
}
