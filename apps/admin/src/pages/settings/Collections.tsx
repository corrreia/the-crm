import { Badge, Banner, Button, Checkbox, Input, LayerCard, Select, Table } from "@cloudflare/kumo";
import { ArrowDownIcon, ArrowUpIcon, PencilSimpleIcon, PlusIcon, TrashIcon, WarningIcon } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useParams, useRouter } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { AppLink } from "../../components/AppLink";
import { ConfirmDialog, ModalFrame } from "../../components/Dialogs";
import { Fieldset, Page, PageHeader, Section } from "../../components/Page";
import { useToast } from "../../components/toast";
import { ApiError, api } from "../../lib/api";
import { bySortOrder, sortedFields, useApp, useCollection } from "../../lib/app";
import { slugify } from "../../lib/format";
import { ICONS, iconFor } from "../../lib/icons";
import type { Collection, Field, Scope } from "../../lib/types";
import { NotFound } from "../NotFound";
import { FieldDialog, TYPE_LABEL } from "./FieldDialog";
import { PageLayoutSettings } from "./PageLayout";

const SCOPE_LABEL: Record<Scope, string> = { customer: "Customers", child: "Per customer", global: "Shared" };
const SCOPE_HELP: Record<Scope, string> = {
	customer: "Each entry is a customer, with its own database",
	child: "Each entry belongs to one customer, like orders, appointments or invoices",
	global: "Entries the whole workspace shares, like plans or products",
};

const iconItems = Object.keys(ICONS).map((name) => {
	const Icon = ICONS[name]!;
	return {
		value: name,
		label: (
			<span className="inline-flex items-center gap-2">
				<Icon className="size-4" />
				{name.replace(/([a-z])([A-Z])/g, "$1 $2")}
			</span>
		),
	};
});

function useSchemaChanged() {
	const queryClient = useQueryClient();
	return () => {
		void queryClient.invalidateQueries({ queryKey: ["app"] });
		void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
	};
}

function move<T>(list: T[], index: number, delta: number): T[] {
	const next = [...list];
	const [item] = next.splice(index, 1);
	next.splice(index + delta, 0, item!);
	return next;
}

function ReorderButtons({ index, count, onMove, label }: { index: number; count: number; onMove: (delta: number) => void; label: string }) {
	return (
		<div className="flex gap-0.5">
			<Button size="sm" variant="ghost" shape="square" icon={ArrowUpIcon} aria-label={`Move ${label} up`} disabled={index === 0} onClick={() => onMove(-1)} />
			<Button size="sm" variant="ghost" shape="square" icon={ArrowDownIcon} aria-label={`Move ${label} down`} disabled={index === count - 1} onClick={() => onMove(1)} />
		</div>
	);
}

function NewCollectionDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
	const router = useRouter();
	const changed = useSchemaChanged();
	const toast = useToast();
	const [label, setLabel] = useState("");
	const [labelSingular, setLabelSingular] = useState("");
	const [slug, setSlug] = useState("");
	const [slugTouched, setSlugTouched] = useState(false);
	const [scope, setScope] = useState<Scope>("child");
	const [icon, setIcon] = useState("Folder");
	const [group, setGroup] = useState("");
	const create = useMutation({
		mutationFn: () =>
			api<Collection>("/api/schema/collections", {
				method: "POST",
				body: { slug, label: label.trim(), labelSingular: labelSingular.trim() || label.trim(), scope, icon, group: group.trim() || null },
			}),
		onSuccess: (c) => {
			changed();
			toast.success(`Created ${c.label}`);
			onOpenChange(false);
			void router.navigate({ href: `/settings/collections/${c.slug}` });
		},
	});
	const errors = create.error instanceof ApiError ? create.error.fieldErrors : {};
	return (
		<ModalFrame
			open={open}
			onOpenChange={onOpenChange}
			title="New collection"
			description="A new kind of record, like tickets or orders. Add its fields next."
			onSubmit={() => create.mutate()}
			footer={
				<>
					<Button variant="secondary" onClick={() => onOpenChange(false)}>
						Cancel
					</Button>
					<Button type="submit" variant="primary" loading={create.isPending} disabled={!label.trim() || !slug}>
						Create
					</Button>
				</>
			}
		>
			{create.error && !Object.keys(errors).length && <Banner variant="error" icon={<WarningIcon />} description={create.error.message} />}
			<div className="grid grid-cols-1 gap-4 md:grid-cols-2">
				<Input
					label="Name (plural)"
					placeholder="Tickets"
					value={label}
					autoFocus
					error={errors.label}
					onChange={(e) => {
						setLabel(e.target.value);
						if (!slugTouched) setSlug(slugify(e.target.value));
					}}
				/>
				<Input label="Name (singular)" placeholder="Ticket" value={labelSingular} onChange={(e) => setLabelSingular(e.target.value)} error={errors.labelSingular} />
				<Input
					label="Key"
					description="Used in the API. Can't change later."
					value={slug}
					className="font-mono"
					error={errors.slug}
					onChange={(e) => {
						setSlugTouched(true);
						setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ""));
					}}
				/>
				<Input label="Sidebar group" placeholder="Support" description="Optional." value={group} onChange={(e) => setGroup(e.target.value)} />
			</div>
			<Select
				label="Belongs to"
				hideLabel={false}
					className="w-full"
				value={scope}
				description={SCOPE_HELP[scope]}
				onValueChange={(v) => v && setScope(v as Scope)}
				items={[
					{ value: "child", label: "Each customer" },
					{ value: "global", label: "The whole workspace" },
				]}
			/>
			<Select label="Icon" hideLabel={false}
					className="w-full" value={icon} onValueChange={(v) => v && setIcon(String(v))} items={iconItems} />
		</ModalFrame>
	);
}

export function CollectionsSettings() {
	const app = useApp();
	const changed = useSchemaChanged();
	const toast = useToast();
	const [creating, setCreating] = useState(false);
	const collections = [...app.collections].sort(bySortOrder);
	const reorder = useMutation({
		mutationFn: (slugs: string[]) => api("/api/schema/collections/order", { method: "POST", body: { slugs } }),
		onSuccess: changed,
		onError: (err) => toast.error(err),
	});

	return (
		<Page width="base">
			<PageHeader
				title="Fields & collections"
				description="What you keep about each customer, and everything around them."
				actions={
					<Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>
						New collection
					</Button>
				}
			/>
			<LayerCard className="overflow-hidden p-0">
				<div className="overflow-x-auto">
					<Table>
						<Table.Header>
							<Table.Row>
								<Table.Head>Collection</Table.Head>
								<Table.Head>Belongs to</Table.Head>
								<Table.Head>Group</Table.Head>
								<Table.Head className="text-right">Fields</Table.Head>
								<Table.Head className="w-20" />
							</Table.Row>
						</Table.Header>
						<Table.Body>
							{collections.map((c, i) => {
								const Icon = iconFor(c.icon);
								return (
									<Table.Row key={c.slug}>
										<Table.Cell>
											<AppLink href={`/settings/collections/${c.slug}`} className="flex items-center gap-3 hover:underline">
												<Icon className="size-4 text-kumo-subtle" />
												<span className="font-medium text-kumo-default">{c.label}</span>
												<code className="font-mono text-xs text-kumo-subtle">{c.slug}</code>
												{c.system && <Badge variant="outline">Built in</Badge>}
												{c.plugin && <Badge variant="outline">From {c.plugin}</Badge>}
											</AppLink>
										</Table.Cell>
										<Table.Cell className="text-kumo-subtle">{SCOPE_LABEL[c.scope]}</Table.Cell>
										<Table.Cell className="text-kumo-subtle">{c.group ?? "—"}</Table.Cell>
										<Table.Cell className="tabular text-right">{c.fields.length}</Table.Cell>
										<Table.Cell>
											<ReorderButtons
												index={i}
												count={collections.length}
												label={c.label}
												onMove={(delta) => reorder.mutate(move(collections, i, delta).map((x) => x.slug))}
											/>
										</Table.Cell>
									</Table.Row>
								);
							})}
						</Table.Body>
					</Table>
				</div>
			</LayerCard>
			<NewCollectionDialog open={creating} onOpenChange={setCreating} />
		</Page>
	);
}

function Flags({ field }: { field: Field }) {
	const flags: ReactNode[] = [];
	if (field.required) flags.push(<Badge key="r" variant="secondary">Required</Badge>);
	if (field.unique) flags.push(<Badge key="u" variant="secondary">Unique</Badge>);
	if (field.indexed) flags.push(<Badge key="i" variant="outline">Filterable</Badge>);
	if (field.searchable) flags.push(<Badge key="s" variant="outline">Searchable</Badge>);
	return <div className="flex flex-wrap gap-1">{flags}</div>;
}

function CollectionDetails({ collection }: { collection: Collection }) {
	const changed = useSchemaChanged();
	const toast = useToast();
	const fields = sortedFields(collection);
	const [form, setForm] = useState({
		label: collection.label,
		labelSingular: collection.labelSingular,
		description: collection.description ?? "",
		icon: collection.icon ?? "Folder",
		group: collection.group ?? "",
		titleField: collection.titleField ?? "",
		listColumns: collection.listColumns,
	});
	useEffect(() => {
		setForm({
			label: collection.label,
			labelSingular: collection.labelSingular,
			description: collection.description ?? "",
			icon: collection.icon ?? "Folder",
			group: collection.group ?? "",
			titleField: collection.titleField ?? "",
			listColumns: collection.listColumns,
		});
	}, [collection]);
	const save = useMutation({
		mutationFn: () =>
			api<Collection>(`/api/schema/collections/${collection.slug}`, {
				method: "PATCH",
				body: {
					label: form.label.trim(),
					labelSingular: form.labelSingular.trim(),
					description: form.description.trim() || null,
					icon: form.icon,
					group: collection.scope === "customer" ? collection.group : form.group.trim() || null,
					titleField: form.titleField || null,
					listColumns: fields.map((f) => f.slug).filter((s) => form.listColumns.includes(s)),
				},
			}),
		onSuccess: () => {
			changed();
			toast.success("Saved");
		},
	});
	const errors = save.error instanceof ApiError ? save.error.fieldErrors : {};
	const titleCandidates = fields.filter((f) => ["text", "email", "phone", "url", "select", "integer", "number", "money", "date"].includes(f.type));

	return (
		<Section
			title="Details"
			actions={
				<Button size="sm" variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
					Save
				</Button>
			}
		>
			<div className="flex flex-col gap-5">
				{save.error && !Object.keys(errors).length && <Banner variant="error" icon={<WarningIcon />} description={save.error.message} />}
				<div className="grid grid-cols-1 gap-4 md:grid-cols-2">
					<Input label="Name (plural)" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} error={errors.label} />
					<Input label="Name (singular)" value={form.labelSingular} onChange={(e) => setForm({ ...form, labelSingular: e.target.value })} error={errors.labelSingular} />
					<Select label="Icon" hideLabel={false}
					className="w-full" value={form.icon} onValueChange={(v) => v && setForm({ ...form, icon: String(v) })} items={iconItems} />
					{collection.scope !== "customer" && (
						<Input label="Sidebar group" description="Optional." value={form.group} onChange={(e) => setForm({ ...form, group: e.target.value })} />
					)}
					<Select
						label="Title"
						hideLabel={false}
					className="w-full"
						description="The field that names each entry in lists, search and links."
						value={form.titleField || "__id__"}
						onValueChange={(v) => setForm({ ...form, titleField: v === "__id__" || !v ? "" : String(v) })}
						items={[{ value: "__id__", label: "The entry's ID" }, ...titleCandidates.map((f) => ({ value: f.slug, label: f.label }))]}
					/>
				</div>
				<Input label="Description" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
				<Fieldset label="Columns in lists" description="Pick the fields shown when listing entries.">
						{fields.map((f) => (
							<Checkbox
								key={f.slug}
								label={f.label}
								checked={form.listColumns.includes(f.slug)}
								onCheckedChange={(c) =>
									setForm({ ...form, listColumns: c ? [...form.listColumns, f.slug] : form.listColumns.filter((s) => s !== f.slug) })
								}
							/>
						))}
				</Fieldset>
			</div>
		</Section>
	);
}

function CollectionEditor({ collection }: { collection: Collection }) {
	const router = useRouter();
	const changed = useSchemaChanged();
	const toast = useToast();
	const fields = sortedFields(collection);
	const [editing, setEditing] = useState<Field | "new" | null>(null);
	const [deletingField, setDeletingField] = useState<Field | null>(null);
	const [deleting, setDeleting] = useState<"ask" | "force" | null>(null);
	const reorder = useMutation({
		mutationFn: (slugs: string[]) => api(`/api/schema/collections/${collection.slug}/fields/order`, { method: "POST", body: { slugs } }),
		onSuccess: changed,
		onError: (err) => toast.error(err),
	});
	const Icon = iconFor(collection.icon);

	return (
		<Page width="base">
			<PageHeader
				icon={<Icon className="size-5" />}
				title={collection.label}
				description={SCOPE_HELP[collection.scope]}
			/>

			<CollectionDetails collection={collection} />

			<PageLayoutSettings collection={collection} />

			<Section
				title="Fields"
				description="Each field is a real column. Changes apply to every entry right away."
				flush
				actions={
					<Button size="sm" variant="secondary" icon={PlusIcon} onClick={() => setEditing("new")}>
						Add field
					</Button>
				}
			>
				{fields.length === 0 ? (
					<p className="px-5 py-6 text-sm text-kumo-subtle">No fields yet. Add the first one.</p>
				) : (
					<div className="overflow-x-auto">
						<Table>
							<Table.Header>
								<Table.Row>
									<Table.Head>Field</Table.Head>
									<Table.Head>Type</Table.Head>
									<Table.Head />
									<Table.Head className="w-44" />
								</Table.Row>
							</Table.Header>
							<Table.Body>
								{fields.map((f, i) => (
									<Table.Row key={f.slug}>
										<Table.Cell>
											<div className="flex items-center gap-2">
												<span className="font-medium text-kumo-default">{f.label}</span>
												{collection.titleField === f.slug && <Badge variant="primary">Title</Badge>}
												{f.system && <Badge variant="outline">Built in</Badge>}
												{f.plugin && <Badge variant="outline">From {f.plugin}</Badge>}
											</div>
											<code className="font-mono text-xs text-kumo-subtle">{f.slug}</code>
										</Table.Cell>
										<Table.Cell className="text-kumo-subtle">
											{TYPE_LABEL[f.type] ?? f.type}
											{f.type === "reference" && f.target && <span> → {f.target}</span>}
										</Table.Cell>
										<Table.Cell>
											<Flags field={f} />
										</Table.Cell>
										<Table.Cell>
											<div className="flex items-center justify-end gap-1">
												<ReorderButtons index={i} count={fields.length} label={f.label} onMove={(delta) => reorder.mutate(move(fields, i, delta).map((x) => x.slug))} />
												<Button size="sm" variant="ghost" shape="square" icon={PencilSimpleIcon} aria-label={`Edit ${f.label}`} onClick={() => setEditing(f)} />
												<Button
													size="sm"
													variant="ghost"
													shape="square"
													icon={TrashIcon}
													aria-label={`Delete ${f.label}`}
													disabled={f.system || !!f.plugin}
													title={f.plugin ? `Uninstall ${f.plugin} to delete this field` : undefined}
													onClick={() => setDeletingField(f)}
												/>
											</div>
										</Table.Cell>
									</Table.Row>
								))}
							</Table.Body>
						</Table>
					</div>
				)}
			</Section>

			{!collection.system && (collection.plugin || collection.fields.some((f) => f.plugin)) && (
				<Section title="Delete collection">
					<p className="text-sm text-kumo-subtle">
						This collection, or one of its fields, came with the {collection.plugin ?? collection.fields.find((f) => f.plugin)?.plugin} plugin. Uninstall it first to delete
						the collection.
					</p>
				</Section>
			)}
			{!collection.system && !collection.plugin && !collection.fields.some((f) => f.plugin) && (
				<Section title="Delete collection" description="Removes the collection, its fields and its entries.">
					<Button variant="secondary-destructive" icon={TrashIcon} onClick={() => setDeleting("ask")}>
						Delete {collection.label}
					</Button>
				</Section>
			)}

			{editing && (
				<FieldDialog
					key={editing === "new" ? "new" : editing.slug}
					collection={collection}
					field={editing === "new" ? null : editing}
					open
					onOpenChange={(o) => !o && setEditing(null)}
				/>
			)}
			<ConfirmDialog
				open={!!deletingField}
				onOpenChange={(o) => !o && setDeletingField(null)}
				title={`Delete the ${deletingField?.label ?? ""} field?`}
				description={`Its value is removed from every ${collection.labelSingular.toLowerCase()}. This can't be undone.`}
				confirmLabel="Delete field"
				onConfirm={async () => {
					if (!deletingField) return;
					try {
						await api(`/api/schema/collections/${collection.slug}/fields/${deletingField.slug}`, { method: "DELETE" });
						changed();
						toast.success(`Deleted ${deletingField.label}`);
					} catch (err) {
						toast.error(err);
						throw err;
					}
				}}
			/>
			<ConfirmDialog
				open={!!deleting}
				onOpenChange={(o) => !o && setDeleting(null)}
				title={deleting === "force" ? `${collection.label} still has entries` : `Delete ${collection.label}?`}
				description={
					deleting === "force"
						? `Deleting it also deletes every ${collection.labelSingular.toLowerCase()}. This can't be undone.`
						: "This can't be undone."
				}
				confirmLabel={deleting === "force" ? "Delete with entries" : "Delete collection"}
				onConfirm={async () => {
					try {
						await api(`/api/schema/collections/${collection.slug}`, { method: "DELETE", query: { force: deleting === "force" ? 1 : undefined } });
						changed();
						toast.success(`Deleted ${collection.label}`);
						void router.navigate({ href: "/settings/collections" });
					} catch (err) {
						if (deleting === "ask" && err instanceof ApiError && err.status === 409) {
							setTimeout(() => setDeleting("force"), 0);
							return;
						}
						toast.error(err);
						throw err;
					}
				}}
			/>
		</Page>
	);
}

export function CollectionSettingsPage() {
	const { slug } = useParams({ strict: false }) as { slug?: string };
	const collection = useCollection(slug);
	if (!collection) return <NotFound what="collection" />;
	return <CollectionEditor key={collection.slug} collection={collection} />;
}
