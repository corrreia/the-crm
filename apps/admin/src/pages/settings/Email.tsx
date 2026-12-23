import { Badge, Banner, Button, DropdownMenu, Input, Select } from "@cloudflare/kumo";
import { DotsThreeIcon, PencilSimpleIcon, PlusIcon, StarIcon, TrashIcon, WarningIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog, ModalFrame } from "../../components/Dialogs";
import { ErrorState, Page, PageHeader, Section, SkeletonRows } from "../../components/Page";
import { useToast } from "../../components/toast";
import { ApiError, api } from "../../lib/api";
import type { EmailSettings, Sender } from "../../lib/types";

const senderLabel = (s: { name: string; email: string }) => (s.name ? `${s.name} · ${s.email}` : s.email);

function SenderDialog({ sender, builtin, onClose, onSaved }: { sender: Sender | null; builtin: boolean; onClose: () => void; onSaved: () => void }) {
	const [email, setEmail] = useState(sender?.email ?? "");
	const [name, setName] = useState(sender?.name ?? "");
	const [replyTo, setReplyTo] = useState(sender?.replyTo ?? "");
	const save = useMutation({
		mutationFn: () =>
			sender
				? api(`/api/email/senders/${encodeURIComponent(sender.id)}`, { method: "PATCH", body: { name, replyTo } })
				: api("/api/email/senders", { method: "POST", body: { email, name, replyTo } }),
		onSuccess: () => {
			onSaved();
			onClose();
		},
	});
	const errors = save.error instanceof ApiError ? save.error.fieldErrors : {};
	return (
		<ModalFrame
			open
			onOpenChange={(o) => !o && onClose()}
			title={sender ? sender.email : "Add a sender"}
			onSubmit={() => save.mutate()}
			footer={
				<>
					<Button variant="secondary" onClick={onClose}>
						Cancel
					</Button>
					<Button type="submit" variant="primary" loading={save.isPending} disabled={!email.trim()}>
						{sender ? "Save" : "Add"}
					</Button>
				</>
			}
		>
			{!sender && (
				<Input
					label="Address"
					type="email"
					value={email}
					onChange={(e) => setEmail(e.target.value)}
					placeholder="billing@example.com"
					description={builtin ? "Its domain must be set up for sending in Cloudflare Email." : undefined}
					error={errors.email}
					autoFocus
				/>
			)}
			<Input label="Name" value={name} onChange={(e) => setName(e.target.value)} description="What people see in their inbox." error={errors.name} />
			<Input label="Send answers to" type="email" value={replyTo} onChange={(e) => setReplyTo(e.target.value)} description="Leave empty to get them at the address itself." error={errors.replyTo} />
			{save.error && !Object.keys(errors).length && <Banner variant="error" icon={<WarningIcon />} description={save.error.message} />}
		</ModalFrame>
	);
}

function EmailForm({ settings }: { settings: EmailSettings }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [editing, setEditing] = useState<Sender | "new" | null>(null);
	const [removing, setRemoving] = useState<Sender | null>(null);
	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: ["email"] });
		void queryClient.invalidateQueries({ queryKey: ["app"] });
	};
	const change = useMutation({
		mutationFn: (body: { provider?: string; plugins?: Record<string, string[]> }) => api<EmailSettings>("/api/email", { method: "PATCH", body }),
		onSuccess: (s) => {
			queryClient.setQueryData(["email"], s);
			refresh();
			toast.success("Saved");
		},
		onError: (err) => toast.error(err),
	});
	const makeDefault = useMutation({
		mutationFn: (s: Sender) => api(`/api/email/senders/${encodeURIComponent(s.id)}`, { method: "PATCH", body: { isDefault: true } }),
		onSuccess: refresh,
		onError: (err) => toast.error(err),
	});
	const test = useMutation({
		mutationFn: (sender?: string) => api<{ to: string }>("/api/email/test", { method: "POST", body: { sender } }),
		onSuccess: ({ to }) => toast.success(`Test sent to ${to}`),
		onError: (err) => toast.error(err, "The test wasn't sent"),
	});

	const builtin = settings.providers.find((p) => p.id === settings.provider)?.builtin ?? false;
	const canAdd = !!settings.provider;
	const senderItems = settings.senders.map((s) => ({ value: s.id, label: senderLabel(s) }));

	return (
		<>
			{!settings.ready && (
				<Banner
					variant="alert"
					icon={<WarningIcon />}
					title="Email isn't set up yet"
					description="Until it is, invites have to be shared by hand, and plugins can't send. Ask whoever runs this deployment for an address, or install a plugin that sends email."
				/>
			)}
			<Section
				title="Sent with"
				actions={
					<Button size="sm" variant="secondary" loading={test.isPending} disabled={!settings.ready} onClick={() => test.mutate(undefined)}>
						Send me a test
					</Button>
				}
			>
				{settings.providers.length > 1 ? (
					<Select
						aria-label="Sent with"
						className="w-full"
						value={settings.provider ?? ""}
						onValueChange={(v) => v && change.mutate({ provider: String(v) })}
						items={settings.providers.map((p) => ({ value: p.id, label: p.label }))}
					/>
				) : (
					<p className="text-sm text-kumo-default">{settings.providers[0]?.label ?? "Nothing yet"}</p>
				)}
			</Section>
			<Section
				flush
				title="Senders"
				description={
					settings.senders.length || !settings.from ? "The addresses this workspace writes from." : `Email goes out as ${senderLabel(settings.from)} until you add your own.`
				}
				actions={
					canAdd && (
						<Button size="sm" variant="secondary" icon={PlusIcon} onClick={() => setEditing("new")}>
							Add
						</Button>
					)
				}
			>
				{settings.senders.length === 0 ? (
					<p className="px-5 py-4 text-sm text-kumo-subtle">
						No addresses yet.
					</p>
				) : (
					<ul className="divide-y divide-kumo-hairline">
						{settings.senders.map((s) => (
							<li key={s.id} className="flex items-center gap-3 px-5 py-3">
								<div className="min-w-0 flex-1">
									<div className="flex items-center gap-2 text-sm font-medium text-kumo-default">
										<span className="truncate">{s.name || s.email}</span>
										{s.isDefault && <Badge variant="outline">Default</Badge>}
									</div>
									<div className="truncate text-xs text-kumo-subtle">
										{s.email}
										{s.replyTo && ` · answers to ${s.replyTo}`}
									</div>
								</div>
								<DropdownMenu>
									<DropdownMenu.Trigger render={<Button size="sm" variant="ghost" shape="square" icon={DotsThreeIcon} aria-label={`Actions for ${s.email}`} />} />
									<DropdownMenu.Content align="end">
										<DropdownMenu.Item icon={PencilSimpleIcon} onClick={() => setEditing(s)}>
											Edit
										</DropdownMenu.Item>
										{!s.isDefault && (
											<DropdownMenu.Item icon={StarIcon} onClick={() => makeDefault.mutate(s)}>
												Make default
											</DropdownMenu.Item>
										)}
										<DropdownMenu.Item icon={TrashIcon} variant="danger" onClick={() => setRemoving(s)}>
											Remove
										</DropdownMenu.Item>
									</DropdownMenu.Content>
								</DropdownMenu>
							</li>
						))}
					</ul>
				)}
			</Section>
			{settings.plugins.length > 0 && (
				<Section title="Plugins that send email" description="Each may only write from the addresses you give it. With none, it uses the default.">
					<div className="flex flex-col gap-5">
						{settings.plugins.map((p) => (
							<Select
								key={p.id}
								label={p.name}
								hideLabel={false}
								className="w-full"
								multiple
								disabled={!senderItems.length || change.isPending}
								value={p.senders}
								items={senderItems}
								placeholder="Default sender"
								renderValue={(ids: string[]) => (ids.length ? ids.map((id) => settings.senders.find((s) => s.id === id)?.email ?? id).join(", ") : "Default sender")}
								onValueChange={(ids) => change.mutate({ plugins: { [p.id]: ids as string[] } })}
							/>
						))}
					</div>
				</Section>
			)}
			{editing && <SenderDialog sender={editing === "new" ? null : editing} builtin={builtin} onClose={() => setEditing(null)} onSaved={refresh} />}
			<ConfirmDialog
				open={!!removing}
				onOpenChange={(o) => !o && setRemoving(null)}
				title={`Remove ${removing?.email ?? "sender"}?`}
				description="Plugins that only had this address go back to the default."
				confirmLabel="Remove"
				onConfirm={async () => {
					try {
						await api(`/api/email/senders/${encodeURIComponent(removing!.id)}`, { method: "DELETE" });
						refresh();
					} catch (err) {
						toast.error(err);
						throw err;
					}
				}}
			/>
		</>
	);
}

export function EmailSettingsPage() {
	const settings = useQuery({ queryKey: ["email"], queryFn: () => api<EmailSettings>("/api/email") });
	return (
		<Page width="narrow">
			<PageHeader title="Email" description="What sends this workspace's email, and from which addresses." />
			{settings.error ? <ErrorState error={settings.error} onRetry={() => settings.refetch()} /> : settings.data ? <EmailForm settings={settings.data} /> : <SkeletonRows />}
		</Page>
	);
}
