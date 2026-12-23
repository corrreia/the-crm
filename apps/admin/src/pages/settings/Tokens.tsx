import { Badge, Banner, Button, Checkbox, ClipboardText, Input, LayerCard, Table } from "@cloudflare/kumo";
import { KeyIcon, PlusIcon, WarningIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog, ModalFrame } from "../../components/Dialogs";
import { EmptyState, ErrorState, Fieldset, Page, PageHeader, Section, SkeletonRows } from "../../components/Page";
import { useToast } from "../../components/toast";
import { ApiError, api } from "../../lib/api";
import { useApp } from "../../lib/app";
import { formatDate, relativeTime } from "../../lib/format";
import type { Token } from "../../lib/types";

type TokenScope = Token["scopes"][number];
const SCOPES: Array<{ value: TokenScope; label: string; help: string }> = [
	{ value: "read", label: "Read", help: "Read entries" },
	{ value: "write", label: "Write", help: "Read, create, edit and trash entries" },
	{ value: "schema", label: "Structure", help: "All of that, and change collections, fields and general settings" },
	{ value: "admin", label: "Admin", help: "Everything your account can do" },
];

function CreateTokenDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
	const queryClient = useQueryClient();
	const [name, setName] = useState("");
	const [scopes, setScopes] = useState<TokenScope[]>(["read"]);
	const [expires, setExpires] = useState("");
	const [created, setCreated] = useState<string | null>(null);
	const create = useMutation({
		mutationFn: () =>
			api<{ token: string; info: Token }>("/api/tokens", {
				method: "POST",
				body: { name: name.trim(), scopes, ...(expires ? { expiresAt: new Date(`${expires}T23:59:59`).toISOString() } : {}) },
			}),
		onSuccess: (r) => {
			setCreated(r.token);
			void queryClient.invalidateQueries({ queryKey: ["tokens"] });
		},
	});
	const close = (o: boolean) => {
		onOpenChange(o);
		if (!o) {
			setName("");
			setScopes(["read"]);
			setExpires("");
			setCreated(null);
			create.reset();
		}
	};
	const fieldErrors = create.error instanceof ApiError ? create.error.fieldErrors : {};

	return (
		<ModalFrame
			open={open}
			onOpenChange={close}
			title={created ? "Copy your token" : "New API token"}
			description={created ? "This is the only time it's shown. Store it somewhere safe." : "Tokens act as you, limited to the scopes you pick."}
			onSubmit={created ? undefined : () => create.mutate()}
			footer={
				created ? (
					<Button variant="primary" onClick={() => close(false)}>
						Done
					</Button>
				) : (
					<>
						<Button variant="secondary" onClick={() => close(false)}>
							Cancel
						</Button>
						<Button type="submit" variant="primary" loading={create.isPending} disabled={!name.trim() || scopes.length === 0}>
							Create token
						</Button>
					</>
				)
			}
		>
			{created ? (
				<ClipboardText text={created} />
			) : (
				<>
					<Input label="Name" placeholder="Billing sync" value={name} onChange={(e) => setName(e.target.value)} autoFocus error={fieldErrors.name} />
					<Fieldset label="Scopes" error={fieldErrors.scopes}>
						<div className="flex w-full flex-col gap-2.5">
							{SCOPES.map((s) => (
								<div key={s.value} className="flex items-start gap-2">
									<Checkbox
										label={s.label}
										checked={scopes.includes(s.value)}
										onCheckedChange={(c) => setScopes((cur) => (c ? [...cur, s.value] : cur.filter((x) => x !== s.value)))}
									/>
									<span className="pt-px text-xs text-kumo-subtle">{s.help}</span>
								</div>
							))}
						</div>
					</Fieldset>
					<Input label="Expires" description="Leave empty for a token that doesn't expire." type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
					{create.error && !Object.keys(fieldErrors).length && <Banner variant="error" icon={<WarningIcon />} description={create.error.message} />}
				</>
			)}
		</ModalFrame>
	);
}

export function TokensSettings() {
	const app = useApp();
	const queryClient = useQueryClient();
	const toast = useToast();
	const [creating, setCreating] = useState(false);
	const [revoking, setRevoking] = useState<Token | null>(null);
	const tokens = useQuery({ queryKey: ["tokens"], queryFn: () => api<{ items: Token[] }>("/api/tokens") });

	return (
		<Page width="base">
			<PageHeader
				title="API tokens"
				description={
					<>
						For scripts and integrations. Send one as <code className="font-mono text-xs">Authorization: Bearer crm_…</code> to <code className="font-mono text-xs">/api</code>.
					</>
				}
				actions={
					<Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>
						New token
					</Button>
				}
			/>
			{tokens.error ? (
				<ErrorState error={tokens.error} onRetry={() => tokens.refetch()} />
			) : (
				<LayerCard className="overflow-hidden p-0">
					{!tokens.data ? (
						<SkeletonRows rows={3} />
					) : tokens.data.items.length === 0 ? (
						<EmptyState icon={<KeyIcon size={28} />} title="No tokens yet" description="Create one to call the API from your own code." />
					) : (
						<div className="overflow-x-auto">
							<Table>
								<Table.Header>
									<Table.Row>
										<Table.Head>Name</Table.Head>
										<Table.Head>Scopes</Table.Head>
										<Table.Head>Last used</Table.Head>
										<Table.Head>Expires</Table.Head>
										<Table.Head className="w-24" />
									</Table.Row>
								</Table.Header>
								<Table.Body>
									{tokens.data.items.map((t) => (
										<Table.Row key={t.id}>
											<Table.Cell>
												<div className="font-medium text-kumo-default">{t.name}</div>
												{t.connection ? <span className="text-xs text-kumo-subtle">Connected assistant</span> : <code className="font-mono text-xs text-kumo-subtle">{t.prefix}…</code>}
											</Table.Cell>
											<Table.Cell>
												<div className="flex flex-wrap gap-1">
													{t.scopes.map((s) => (
														<Badge key={s} variant="secondary">
															{s}
														</Badge>
													))}
												</div>
											</Table.Cell>
											<Table.Cell className="text-kumo-subtle">{t.lastUsedAt ? relativeTime(t.lastUsedAt) : "Never"}</Table.Cell>
											<Table.Cell className="text-kumo-subtle">{t.expiresAt ? formatDate(t.expiresAt, app.settings) : "Never"}</Table.Cell>
											<Table.Cell className="text-right">
												<Button size="sm" variant="secondary-destructive" onClick={() => setRevoking(t)}>
													Revoke
												</Button>
											</Table.Cell>
										</Table.Row>
									))}
								</Table.Body>
							</Table>
						</div>
					)}
				</LayerCard>
			)}
			<Section title="AI assistants" description="Claude, ChatGPT and other assistants that speak MCP can work in this CRM. Add this address in the assistant; it sends you here to choose what it can do. It then shows up in the list above, where you can revoke it.">
				<ClipboardText text={`${location.origin}/api/mcp`} />
			</Section>
			<Section title="API description" description="An OpenAPI document of this workspace's own collections and fields, for Postman, code generators and other tools. It opens with a token, or while signed in.">
				<ClipboardText text={`${location.origin}/api/openapi.json`} />
			</Section>
			<CreateTokenDialog open={creating} onOpenChange={setCreating} />
			<ConfirmDialog
				open={!!revoking}
				onOpenChange={(o) => !o && setRevoking(null)}
				title={`Revoke ${revoking?.name ?? "token"}?`}
				description="Anything using it stops working right away."
				confirmLabel="Revoke"
				onConfirm={async () => {
					if (!revoking) return;
					try {
						await api(`/api/tokens/${encodeURIComponent(revoking.id)}`, { method: "DELETE" });
						void queryClient.invalidateQueries({ queryKey: ["tokens"] });
						toast.success("Token revoked");
					} catch (err) {
						toast.error(err);
						throw err;
					}
				}}
			/>
		</Page>
	);
}
