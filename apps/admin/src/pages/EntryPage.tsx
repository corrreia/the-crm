import { Banner, Button, cn, DropdownMenu, LayerCard, SkeletonLine, Table, Tabs } from "@cloudflare/kumo";
import {
	ArrowCounterClockwiseIcon,
	ArrowSquareOutIcon,
	DotsThreeIcon,
	EnvelopeSimpleIcon,
	FloppyDiskIcon,
	PencilSimpleIcon,
	PlusIcon,
	TrashIcon,
	WarningIcon,
} from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, useRouter, useSearch } from "@tanstack/react-router";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { AppLink } from "../components/AppLink";
import { ConfirmDialog } from "../components/Dialogs";
import { EmailDialog } from "../components/EmailDialog";
import { EntryPicker } from "../components/EntryPicker";
import { FieldInput, type FormValue, fromFormValue, sameFormValue, toFormValue } from "../components/FieldInput";
import { ErrorState, Meta, Page, PageHeader, Section } from "../components/Page";
import { useToast } from "../components/toast";
import { ValueView } from "../components/ValueView";
import { ApiError, api } from "../lib/api";
import { childCollections, customerCollection, href, listFields, sortedFields, useApp, useCan, useCollection } from "../lib/app";
import { formatCount, formatDateTime, relativeTime } from "../lib/format";
import { useHotkey } from "../lib/hooks";
import { iconFor } from "../lib/icons";
import type { AppData, Collection, Entry, Field, PluginAction } from "../lib/types";
import { adminRoute, linkTarget } from "../lib/plugins";
import { LazyPluginBlocks } from "../components/LazyPluginBlocks";
import { Avatar } from "../components/Avatar";
import { BreadcrumbClaim, useBreadcrumbs, useCustomerCrumbs } from "../components/Breadcrumbs";
import { AlertStrip, DetailsList, Highlights, Timeline } from "../components/EntryView";
import { customerTabs, detailFields, HIDDEN, highlightFields, OVERVIEW, type PlacedPanel, placedPanels } from "../lib/layout";
import { NotFound } from "./NotFound";

type Values = Record<string, FormValue>;

function initialValues(collection: Collection, entry: Entry | null): Values {
	const out: Values = {};
	for (const f of collection.fields) out[f.slug] = toFormValue(f, entry ? entry.data[f.slug] : f.defaultValue);
	return out;
}

const WIDE: Field["type"][] = ["longText", "json", "multiSelect", "file"];

/** The customer's first email field that has something in it. */
function emailOf(collection: Collection, entry: Entry): string {
	const field = sortedFields(collection).find((f) => f.type === "email" && entry.data[f.slug]);
	return field ? String(entry.data[field.slug]) : "";
}

function useLeaveWarning(dirty: boolean) {
	useEffect(() => {
		if (!dirty) return;
		const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
		window.addEventListener("beforeunload", onBeforeUnload);
		return () => window.removeEventListener("beforeunload", onBeforeUnload);
	}, [dirty]);
}

function userName(app: AppData, id: string | null): string {
	if (!id) return "A plugin or the system";
	if (id === app.user.id) return app.user.name ?? app.user.email;
	return id;
}

function RelatedSection({ child, customerId, related }: { child: Collection; customerId: string; related?: { items: Entry[]; total: number } }) {
	const app = useApp();
	const router = useRouter();
	const canWrite = useCan("member");
	const fields = listFields(child).slice(0, 5);
	const columns = fields.filter((f) => f.slug !== child.titleField).slice(0, 4);
	const Icon = iconFor(child.icon);
	const items = related?.items ?? [];
	const total = related?.total ?? 0;
	return (
		<Section
			flush
			title={
				<span className="inline-flex items-center gap-2">
					<Icon className="size-4 text-kumo-subtle" />
					{child.label}
					<span className="tabular font-normal text-kumo-subtle">{formatCount(total)}</span>
				</span>
			}
			actions={
				<>
					{total > items.length && (
						<Button size="sm" variant="ghost" onClick={() => router.navigate({ href: href.list(child.slug, { customer: customerId }) })}>
							View all
						</Button>
					)}
					{canWrite && (
						<Button size="sm" variant="secondary" icon={PlusIcon} onClick={() => router.navigate({ href: href.newEntry(child.slug, customerId) })}>
							Add
						</Button>
					)}
				</>
			}
		>
			{items.length === 0 ? (
				<p className="px-5 py-4 text-sm text-kumo-subtle">No {child.label.toLowerCase()} yet.</p>
			) : (
				<div className="overflow-x-auto">
					<Table>
						<Table.Header>
							<Table.Row>
								<Table.Head>{fields.find((f) => f.slug === child.titleField)?.label ?? "Name"}</Table.Head>
								{columns.map((f) => (
									<Table.Head key={f.slug}>{f.label}</Table.Head>
								))}
								<Table.Head className="text-right">Updated</Table.Head>
							</Table.Row>
						</Table.Header>
						<Table.Body>
							{items.map((e) => (
								<Table.Row key={e.id} className="cursor-pointer" onClick={() => router.navigate({ href: href.entry(child.slug, e.id) })}>
									<Table.Cell className="max-w-64 truncate">
										<AppLink href={href.entry(child.slug, e.id)} onClick={(ev) => ev.stopPropagation()} className="font-medium text-kumo-default hover:underline">
											{e.title}
										</AppLink>
									</Table.Cell>
									{columns.map((f) => (
										<Table.Cell key={f.slug} className="max-w-56 truncate">
											<ValueView field={f} value={e.data[f.slug]} settings={app.settings} entry={e} />
										</Table.Cell>
									))}
									<Table.Cell className="w-32 whitespace-nowrap text-right text-kumo-subtle">{relativeTime(e.updatedAt)}</Table.Cell>
								</Table.Row>
							))}
						</Table.Body>
					</Table>
				</div>
			)}
		</Section>
	);
}

/**
 * A customer's page when reading: what plugins want an agent to know, the
 * fields that matter, then tabs. The overview is their timeline; each other tab is one group of the collections they own, with
 * the plugin panels placed there.
 */
function CustomerView({
	collection,
	entry,
	panels,
	panelCards,
	meta,
}: {
	collection: Collection;
	entry: Entry;
	panels: PlacedPanel[];
	panelCards: (list: PlacedPanel[]) => ReactNode;
	meta: ReactNode;
}) {
	const app = useApp();
	const tabs = customerTabs(app);
	const [tab, setTab] = useState(OVERVIEW);
	const current = tabs.find((t) => t.id === tab) ?? tabs[0]!;
	const count = (t: (typeof tabs)[number]) => t.collections.reduce((n, c) => n + (entry.related?.[c.slug]?.total ?? 0), 0);
	const here = panels.filter((p) => p.place === current.id);
	return (
		<>
			<AlertStrip collection={collection.slug} id={entry.id} />
			<Highlights fields={highlightFields(collection)} entry={entry} />
			<div className="overflow-x-auto">
				<Tabs
					value={current.id}
					onValueChange={(v) => setTab(String(v))}
					tabs={tabs.map((t) => ({
						value: t.id,
						label: t.id === OVERVIEW ? t.label : `${t.label} · ${formatCount(count(t))}`,
					}))}
				/>
			</div>
			{current.id === OVERVIEW ? (
				<div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
					<Section title="Timeline">
						<Timeline collection={collection.slug} id={entry.id} />
					</Section>
					<aside className="flex flex-col gap-4">
						<Section title="Details">
							<DetailsList fields={detailFields(collection)} entry={entry} columns={1} />
						</Section>
						{panelCards(here)}
						{meta}
					</aside>
				</div>
			) : (
				<div className={cn("grid grid-cols-1 items-start gap-6", here.length > 0 && "lg:grid-cols-[minmax(0,1fr)_22rem]")}>
					<div className="flex min-w-0 flex-col gap-4">
						{current.collections.map((c) => (
							<RelatedSection key={c.slug} child={c} customerId={entry.id} related={entry.related?.[c.slug]} />
						))}
					</div>
					{here.length > 0 && <aside className="flex flex-col gap-4">{panelCards(here)}</aside>}
				</div>
			)}
		</>
	);
}

function EntryEditor({ collection, entry, presetCustomer }: { collection: Collection; entry: Entry | null; presetCustomer: string | null }) {
	const app = useApp();
	const router = useRouter();
	const queryClient = useQueryClient();
	const toast = useToast();
	const canWrite = useCan("member");
	const canPurge = useCan("manager");
	const isNew = !entry;
	const trashed = !!entry?.deletedAt;
	const editable = canWrite && !trashed;
	const fields = sortedFields(collection);
	const customers = customerCollection(app.collections);

	const [base, setBase] = useState<Values>(() => initialValues(collection, entry));
	const [values, setValues] = useState<Values>(base);
	const [baseCustomer, setBaseCustomer] = useState<string | null>(entry?.customerId ?? presetCustomer);
	const [customerId, setCustomerId] = useState<string | null>(baseCustomer);
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [formError, setFormError] = useState<string | null>(null);
	const [conflict, setConflict] = useState(false);
	const [emailing, setEmailing] = useState(false);
	const [confirm, setConfirm] = useState<"trash" | "purge" | null>(null);
	// Entries open to read; editing is a deliberate step. A new entry is all editing.
	const [mode, setMode] = useState<"view" | "edit">(isNew ? "edit" : "view");
	const editing = mode === "edit";
	const [uploading, setUploading] = useState<Record<string, boolean>>({});
	const waiting = Object.values(uploading).some(Boolean);

	const changed = useMemo(() => fields.filter((f) => !sameFormValue(values[f.slug] ?? null, base[f.slug] ?? null)), [fields, values, base]);
	const customerChanged = collection.scope === "child" && customerId !== baseCustomer;
	const dirty = isNew ? true : changed.length > 0 || customerChanged;
	useLeaveWarning(!isNew && dirty);

	const invalidateLists = () => {
		void queryClient.invalidateQueries({ queryKey: ["entries", collection.slug] });
		void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
		void queryClient.invalidateQueries({ queryKey: ["timeline"] });
		if (customerId) void queryClient.invalidateQueries({ queryKey: ["entry", customers?.slug, customerId] });
	};

	const save = useMutation({
		mutationFn: async () => {
			const data: Record<string, unknown> = {};
			const fieldErrors: Record<string, string> = {};
			for (const f of isNew ? fields : changed) {
				const parsed = fromFormValue(f, values[f.slug] ?? null);
				if (!parsed.ok) fieldErrors[f.slug] = parsed.error;
				else if (!isNew || parsed.value !== null) data[f.slug] = parsed.value;
			}
			if (collection.scope === "child" && !customerId) fieldErrors.__customer = `Choose a ${customers?.labelSingular.toLowerCase() ?? "customer"}`;
			if (Object.keys(fieldErrors).length) throw new ApiError("VALIDATION_ERROR", "Fix the highlighted fields.", 400, {
				issues: Object.entries(fieldErrors).map(([path, message]) => ({ path, message })),
			});
			if (isNew) {
				return api<Entry>(`/api/entries/${collection.slug}`, {
					method: "POST",
					body: { data, ...(collection.scope === "child" ? { customerId } : {}) },
				});
			}
			return api<Entry>(`/api/entries/${collection.slug}/${encodeURIComponent(entry.id)}`, {
				method: "PATCH",
				body: { data, version: entry.version, ...(customerChanged ? { customerId } : {}) },
			});
		},
		onMutate: () => {
			setErrors({});
			setFormError(null);
		},
		onSuccess: (saved) => {
			invalidateLists();
			queryClient.setQueryData(["entry", collection.slug, saved.id], saved);
			if (isNew) {
				toast.success(`${collection.labelSingular} created`);
				void router.navigate({ href: href.entry(collection.slug, saved.id), replace: true });
				return;
			}
			toast.success("Saved");
			queryClient.setQueryData<Entry>(["entry", collection.slug, saved.id, "full"], (old) => ({ ...saved, related: saved.related ?? old?.related }));
			void queryClient.invalidateQueries({ queryKey: ["alerts", collection.slug, saved.id] });
			void queryClient.invalidateQueries({ queryKey: ["plugin-panel"] });
			setMode("view");
		},
		onError: (err) => {
			if (err instanceof ApiError && err.status === 409) return setConflict(true);
			if (err instanceof ApiError && err.code === "VALIDATION_ERROR") {
				setErrors(err.fieldErrors);
				setFormError(Object.keys(err.fieldErrors).length ? "Fix the highlighted fields." : err.message);
				return;
			}
			setFormError(err.message);
		},
	});

	// A newer copy from the server becomes the new baseline once the user has nothing unsaved.
	useEffect(() => {
		if (!entry) return;
		const next = initialValues(collection, entry);
		setBase(next);
		setValues(next);
		setBaseCustomer(entry.customerId);
		setCustomerId(entry.customerId);
		setConflict(false);
	}, [entry?.id, entry?.version]); // eslint-disable-line react-hooks/exhaustive-deps

	const submit = useCallback(() => {
		if (editable && editing && dirty && !waiting && !save.isPending) save.mutate();
	}, [editable, editing, dirty, waiting, save]);
	useHotkey("s", submit, editable && editing);

	const discard = () => {
		setValues(base);
		setCustomerId(baseCustomer);
		setErrors({});
		setFormError(null);
	};
	const cancelEdit = () => {
		discard();
		setUploading({});
		setMode("view");
	};

	const lifecycle = async (kind: "trash" | "purge" | "restore") => {
		if (!entry) return;
		const path = `/api/entries/${collection.slug}/${encodeURIComponent(entry.id)}`;
		try {
			if (kind === "restore") {
				await api(`${path}/restore`, { method: "POST" });
				toast.success("Restored");
				void queryClient.invalidateQueries({ queryKey: ["entry", collection.slug, entry.id] });
			} else {
				await api(path, { method: "DELETE", query: { permanent: kind === "purge" ? 1 : undefined } });
				toast.success(kind === "purge" ? "Deleted for good" : "Moved to trash");
				queryClient.removeQueries({ queryKey: ["entry", collection.slug, entry.id] });
				void router.navigate({ href: href.list(collection.slug) });
			}
			invalidateLists();
		} catch (err) {
			toast.error(err);
			throw err;
		}
	};

	const panels = isNew || trashed ? [] : placedPanels(app, collection).filter((p) => p.place !== HIDDEN);
	const actions = isNew || trashed || !canWrite || editing ? [] : app.plugins.actions.filter((a) => a.collections.includes(collection.slug));
	const [pendingAction, setPendingAction] = useState<PluginAction | null>(null);
	const [runningAction, setRunningAction] = useState<string | null>(null);

	const runAction = async (action: PluginAction) => {
		if (!entry) return;
		setRunningAction(`${action.pluginId}/${action.id}`);
		try {
			const res = await adminRoute(action.pluginId, { type: "entry_action", action: action.id, entry: { collection: collection.slug, id: entry.id } });
			if (res.toast?.type === "error") toast.error(new Error(res.toast.message), action.label);
			else if (res.toast) toast.success(res.toast.message);
			if (res.refresh) {
				void queryClient.invalidateQueries({ queryKey: ["entry", collection.slug, entry.id] });
				void queryClient.invalidateQueries({ queryKey: ["plugin-panel"] });
				void queryClient.invalidateQueries({ queryKey: ["alerts"] });
				void queryClient.invalidateQueries({ queryKey: ["timeline"] });
				invalidateLists();
			}
			const to = res.navigate ? linkTarget(action.pluginId, res.navigate) : null;
			if (to?.startsWith("/")) void router.navigate({ href: to });
			else if (to) window.open(to, "_blank", "noopener");
		} catch (err) {
			toast.error(err, action.label);
			throw err;
		} finally {
			setRunningAction(null);
		}
	};
	const startAction = (action: PluginAction) => (action.confirm ? setPendingAction(action) : void runAction(action).catch(() => {}));

	const Icon = iconFor(collection.icon);
	const related = entry?.related;
	const customerOfChild = collection.scope === "child" ? related?.customers?.items[0] : undefined;
	const isCustomer = collection.scope === "customer";

	const meta = entry && (
		<LayerCard className="p-4">
			<Meta
				items={[
					["Created", <span title={formatDateTime(entry.createdAt, app.settings)}>{relativeTime(entry.createdAt)}</span>],
					["Updated", <span title={formatDateTime(entry.updatedAt, app.settings)}>{relativeTime(entry.updatedAt)}</span>],
					["Created by", userName(app, entry.createdBy)],
					["Version", <span className="tabular">{entry.version}</span>],
					["ID", <code className="font-mono text-xs" title={entry.id}>{entry.id}</code>],
				]}
			/>
		</LayerCard>
	);
	const customerCard = customerOfChild && customers && (
		<LayerCard className="p-4">
			<div className="mb-2 text-xs font-medium uppercase tracking-wide text-kumo-subtle">{customers.labelSingular}</div>
			<AppLink href={href.entry(customers.slug, customerOfChild.id)} className="inline-flex items-center gap-1.5 font-medium text-kumo-default hover:underline">
				{customerOfChild.title}
				<ArrowSquareOutIcon className="size-3.5 text-kumo-subtle" />
			</AppLink>
		</LayerCard>
	);
	const panelCards = (list: PlacedPanel[]) =>
		entry &&
		list.map((p) => (
			<Section key={`${p.pluginId}/${p.id}`} title={p.title}>
				<LazyPluginBlocks pluginId={p.pluginId} panel={{ id: p.id, entry: { collection: collection.slug, id: entry.id } }} compact />
			</Section>
		));

	// An entry of a customer sits under that customer: Customers › Ana › Invoices › FT 1.
	const ownerId = collection.scope === "child" ? (customerOfChild?.id ?? (isNew ? presetCustomer : null)) : null;
	const ownerCrumbs = useCustomerCrumbs(ownerId, customerOfChild?.title);
	const listCrumb = { label: collection.label, href: href.list(collection.slug, ownerId ? { customer: ownerId } : undefined) };
	useBreadcrumbs([...ownerCrumbs, listCrumb, { label: isNew ? `New ${collection.labelSingular.toLowerCase()}` : entry.title }]);

	return (
		<Page>
			<PageHeader
				icon={isCustomer && entry ? <Avatar name={entry.title} size="lg" className="-m-px size-10" /> : <Icon className="size-5" />}
				title={isNew ? `New ${collection.labelSingular.toLowerCase()}` : editing ? `Editing ${entry.title}` : entry.title}
				actions={
					<>
						{!isNew && trashed && canWrite && (
							<Button variant="secondary" icon={ArrowCounterClockwiseIcon} onClick={() => lifecycle("restore")}>
								Restore
							</Button>
						)}
						{actions.map((a) => (
							<Button
								key={`${a.pluginId}/${a.id}`}
								variant={a.danger ? "secondary-destructive" : "secondary"}
								icon={a.icon ? iconFor(a.icon) : undefined}
								loading={runningAction === `${a.pluginId}/${a.id}`}
								disabled={!!runningAction && runningAction !== `${a.pluginId}/${a.id}`}
								onClick={() => startAction(a)}
							>
								{a.label}
							</Button>
						))}
						{isCustomer && entry && editable && !editing && app.email.ready && (
							<Button variant="secondary" icon={EnvelopeSimpleIcon} onClick={() => setEmailing(true)}>
								Email
							</Button>
						)}
						{editable && !editing && (
							<Button variant="primary" icon={PencilSimpleIcon} onClick={() => setMode("edit")}>
								Edit
							</Button>
						)}
						{editable && editing && !isNew && (
							<Button variant="secondary" onClick={cancelEdit} disabled={save.isPending}>
								Cancel
							</Button>
						)}
						{editable && editing && (
							<Button variant="primary" icon={FloppyDiskIcon} loading={save.isPending} disabled={!dirty || waiting} onClick={submit}>
								{isNew ? "Create" : "Save"}
							</Button>
						)}
						{!isNew && canWrite && !editing && (
							<DropdownMenu>
								<DropdownMenu.Trigger render={<Button variant="secondary" shape="square" icon={DotsThreeIcon} aria-label="More actions" />} />
								<DropdownMenu.Content align="end">
									{!trashed && (
										<DropdownMenu.Item icon={TrashIcon} onClick={() => setConfirm("trash")}>
											Move to trash
										</DropdownMenu.Item>
									)}
									{canPurge && (
										<DropdownMenu.Item icon={TrashIcon} variant="danger" onClick={() => setConfirm("purge")}>
											Delete for good
										</DropdownMenu.Item>
									)}
								</DropdownMenu.Content>
							</DropdownMenu>
						)}
					</>
				}
			/>

			{emailing && entry && <EmailDialog customer={entry} to={emailOf(collection, entry)} onClose={() => setEmailing(false)} />}
			{trashed && (
				<Banner
					variant="alert"
					icon={<TrashIcon />}
					title="This entry is in the trash"
					description={`Trashed ${relativeTime(entry?.deletedAt)}. Restore it to edit it again.`}
				/>
			)}
			{conflict && (
				<Banner
					variant="alert"
					icon={<WarningIcon />}
					title="Someone else saved this entry"
					description="Your changes weren't saved. Reload to see the latest version, then make your changes again."
					action={
						<Button size="sm" variant="secondary" onClick={() => queryClient.invalidateQueries({ queryKey: ["entry", collection.slug, entry?.id, "full"] })}>
							Reload
						</Button>
					}
				/>
			)}
			{formError && !conflict && <Banner variant="error" icon={<WarningIcon />} description={formError} />}

			{editing ? (
				<div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
					<form
						className="min-w-0"
						onSubmit={(e) => {
							e.preventDefault();
							submit();
						}}
					>
						<Section title="Details">
							<div className="grid grid-cols-1 gap-x-5 gap-y-5 md:grid-cols-2">
								{collection.scope === "child" && customers && (
									<div className="md:col-span-2">
										<EntryPicker
											collection={customers.slug}
											value={customerId}
											onChange={(id) => setCustomerId(id)}
											label={customers.labelSingular}
											required
											error={errors.__customer}
											disabled={!editable}
											description={!isNew && customerChanged ? `Saving moves this ${collection.labelSingular.toLowerCase()} to another ${customers.labelSingular.toLowerCase()}.` : undefined}
										/>
									</div>
								)}
								{fields.map((f) => (
									<div key={f.slug} className={cn(WIDE.includes(f.type) && "md:col-span-2")}>
										<FieldInput
											field={f}
											value={values[f.slug] ?? null}
											onChange={(v) => setValues((s) => ({ ...s, [f.slug]: v }))}
											onBusy={(busy) => setUploading((s) => ({ ...s, [f.slug]: busy }))}
											error={errors[f.slug]}
											disabled={!editable}
										/>
									</div>
								))}
								{fields.length === 0 && <p className="text-sm text-kumo-subtle">This collection has no fields yet.</p>}
							</div>
							{/* Lets Enter in a text input submit the form. */}
							<button type="submit" hidden aria-hidden="true" tabIndex={-1} />
						</Section>
					</form>

					{!isNew && (
						<aside className="flex flex-col gap-4">
							{customerCard}
							{dirty && (
								<div className="flex items-center justify-between gap-2 rounded-lg bg-kumo-recessed px-3 py-2 text-sm text-kumo-strong">
									<span>
										{changed.length + (customerChanged ? 1 : 0)} unsaved change{changed.length + (customerChanged ? 1 : 0) === 1 ? "" : "s"}
									</span>
									<Button size="sm" variant="ghost" onClick={discard}>
										Discard
									</Button>
								</div>
							)}
							{meta}
						</aside>
					)}
				</div>
			) : isCustomer && entry ? (
				<CustomerView collection={collection} entry={entry} panels={panels} panelCards={panelCards} meta={meta} />
			) : (
				entry && (
					<>
						<AlertStrip collection={collection.slug} id={entry.id} />
						<Highlights fields={highlightFields(collection)} entry={entry} />
						<div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
							<div className="flex min-w-0 flex-col gap-6">
								<Section title="Details">
									<DetailsList fields={detailFields(collection)} entry={entry} />
								</Section>
								{!trashed && !!collection.layout.timeline?.length && (
									<Section title="Timeline">
										<Timeline collection={collection.slug} id={entry.id} />
									</Section>
								)}
							</div>
							<aside className="flex flex-col gap-4">
								{customerCard}
								{panelCards(panels)}
								{meta}
							</aside>
						</div>
					</>
				)
			)}

			<ConfirmDialog
				open={!!pendingAction}
				onOpenChange={(o) => !o && setPendingAction(null)}
				title={pendingAction?.label ?? ""}
				description={pendingAction?.confirm}
				confirmLabel={pendingAction?.label ?? "Run"}
				destructive={pendingAction?.danger ?? false}
				onConfirm={() => (pendingAction ? runAction(pendingAction) : undefined)}
			/>
			<ConfirmDialog
				open={confirm === "trash"}
				onOpenChange={(o) => !o && setConfirm(null)}
				title={`Move ${entry?.title ?? ""} to the trash?`}
				description="You can restore it from the trash later."
				confirmLabel="Move to trash"
				onConfirm={() => lifecycle("trash")}
			/>
			<ConfirmDialog
				open={confirm === "purge"}
				onOpenChange={(o) => !o && setConfirm(null)}
				title={`Delete ${entry?.title ?? ""} for good?`}
				description={
					collection.scope === "customer"
						? `This deletes the ${collection.labelSingular.toLowerCase()} and everything they own${owned(app.collections)}. It can't be undone.`
						: "This can't be undone."
				}
				confirmLabel="Delete for good"
				onConfirm={() => lifecycle("purge")}
			/>
		</Page>
	);
}

function LoadingEntry() {
	return (
		<Page>
			<div className="flex flex-col gap-2">
				<SkeletonLine className="h-4 w-24" />
				<SkeletonLine className="h-8 w-64" />
			</div>
			<LayerCard className="flex flex-col gap-4 p-5">
				{Array.from({ length: 6 }, (_, i) => (
					<SkeletonLine key={i} />
				))}
			</LayerCard>
		</Page>
	);
}

/** ": contacts, invoices and notes", from the workspace's own collections. */
function owned(collections: Collection[]): string {
	const labels = childCollections(collections).map((c) => c.label.toLowerCase());
	if (!labels.length) return "";
	return `: ${labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}` : labels[0]}`;
}

export function EntryPage() {
	const { collection: slug, id } = useParams({ strict: false }) as { collection?: string; id?: string };
	const collection = useCollection(slug);
	const wantsRelated = collection?.scope === "customer" || collection?.scope === "child";
	const query = useQuery({
		queryKey: ["entry", slug, id, "full"],
		queryFn: () => api<Entry>(`/api/entries/${slug}/${encodeURIComponent(id!)}`, { query: { include: wantsRelated ? "related" : undefined } }),
		enabled: !!collection && !!id,
	});
	if (!collection) return <NotFound what="collection" />;
	if (query.isLoading) return <LoadingEntry />;
	if (query.error) {
		const listCrumb = { label: collection.label, href: href.list(collection.slug) };
		const missing = query.error instanceof ApiError && query.error.status === 404;
		return (
			<>
				<BreadcrumbClaim trail={[listCrumb, { label: missing ? "Not found" : "Couldn't load" }]} />
				{missing ? (
					<NotFound what={collection.labelSingular.toLowerCase()} />
				) : (
					<Page>
						<ErrorState error={query.error} onRetry={() => query.refetch()} />
					</Page>
				)}
			</>
		);
	}
	if (!query.data) return <LoadingEntry />;
	return <EntryEditor key={`${collection.slug}/${query.data.id}`} collection={collection} entry={query.data} presetCustomer={null} />;
}

export function NewEntryPage() {
	const { collection: slug } = useParams({ strict: false }) as { collection?: string };
	const search = useSearch({ strict: false }) as { customer?: unknown };
	const collection = useCollection(slug);
	const canWrite = useCan("member");
	if (!collection || !canWrite) return <NotFound what="collection" />;
	const customer = search.customer != null && search.customer !== "" ? String(search.customer) : null;
	return <EntryEditor key={`${collection.slug}/new/${customer}`} collection={collection} entry={null} presetCustomer={customer} />;
}

