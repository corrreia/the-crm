import { Badge, Banner, Button, ClipboardText, Input, LayerCard, Select, Switch, Table } from "@cloudflare/kumo";
import { LinkIcon, UserPlusIcon, WarningIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Avatar } from "../../components/Avatar";
import { ModalFrame } from "../../components/Dialogs";
import { ErrorState, Page, PageHeader, SkeletonRows } from "../../components/Page";
import { useToast } from "../../components/toast";
import { ApiError, api } from "../../lib/api";
import { ROLE_HELP, ROLE_LABEL, ROLES, useApp } from "../../lib/app";
import { relativeTime } from "../../lib/format";
import type { Role, User } from "../../lib/types";

const roleItems = ROLES.map((r) => ({ value: r, label: ROLE_LABEL[r] }));

function InviteDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
	const [email, setEmail] = useState("");
	const [role, setRole] = useState<Role>("member");
	const [result, setResult] = useState<{ url: string; email: string; emailed: boolean } | null>(null);
	const invite = useMutation({
		mutationFn: () => api<{ url: string; email: string; role: Role; emailed: boolean }>("/api/invites", { method: "POST", body: { email: email.trim(), role } }),
		onSuccess: (r) => setResult(r),
	});
	const close = (o: boolean) => {
		onOpenChange(o);
		if (!o) {
			setEmail("");
			setRole("member");
			setResult(null);
			invite.reset();
		}
	};
	const fieldErrors = invite.error instanceof ApiError ? invite.error.fieldErrors : {};

	return (
		<ModalFrame
			open={open}
			onOpenChange={close}
			title={result ? (result.emailed ? "Invite sent" : "Invite ready") : "Invite someone"}
			description={result ? (result.emailed ? `We emailed ${result.email}. You can also share this link; it works once.` : `Send this link to ${result.email}. It works once.`) : "They'll get a link to join this workspace."}
			onSubmit={result ? undefined : () => invite.mutate()}
			footer={
				result ? (
					<Button variant="primary" onClick={() => close(false)}>
						Done
					</Button>
				) : (
					<>
						<Button variant="secondary" onClick={() => close(false)}>
							Cancel
						</Button>
						<Button type="submit" variant="primary" loading={invite.isPending} disabled={!email.trim()}>
							Create invite
						</Button>
					</>
				)
			}
		>
			{result ? (
				<ClipboardText text={result.url} />
			) : (
				<>
					<Input label="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus error={fieldErrors.email} />
					<Select
						label="Role"
						hideLabel={false}
					className="w-full"
						value={role}
						onValueChange={(v) => v && setRole(v as Role)}
						items={roleItems}
						description={ROLE_HELP[role]}
					/>
					{invite.error && !Object.keys(fieldErrors).length && <Banner variant="error" icon={<WarningIcon />} description={invite.error.message} />}
				</>
			)}
		</ModalFrame>
	);
}

function SignInLinkDialog({ link, onClose }: { link: { user: User; url: string } | null; onClose: () => void }) {
	return (
		<ModalFrame
			open={!!link}
			onOpenChange={(o) => !o && onClose()}
			title="Sign-in link"
			description={link ? `Whoever opens this signs in as ${link.user.name ?? link.user.email}. Give it only to them. It works once, for a day.` : undefined}
			footer={
				<Button variant="primary" onClick={onClose}>
					Done
				</Button>
			}
		>
			{link && <ClipboardText text={link.url} />}
		</ModalFrame>
	);
}

export function UsersSettings() {
	const app = useApp();
	const queryClient = useQueryClient();
	const toast = useToast();
	const [inviting, setInviting] = useState(false);
	const users = useQuery({ queryKey: ["users"], queryFn: () => api<{ items: User[] }>("/api/users") });
	const [link, setLink] = useState<{ user: User; url: string } | null>(null);
	const makeLink = useMutation({
		mutationFn: async (user: User) => ({ user, url: (await api<{ url: string }>(`/api/users/${encodeURIComponent(user.id)}/sign-in-link`, { method: "POST" })).url }),
		onSuccess: setLink,
		onError: (err) => toast.error(err),
	});
	const update = useMutation({
		mutationFn: ({ id, patch }: { id: string; patch: Partial<Pick<User, "role" | "disabled" | "name">> }) =>
			api<User>(`/api/users/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
		onSuccess: (u) => {
			queryClient.setQueryData<{ items: User[] }>(["users"], (old) => (old ? { items: old.items.map((x) => (x.id === u.id ? u : x)) } : old));
			toast.success(`Updated ${u.name ?? u.email}`);
		},
		onError: (err) => toast.error(err),
	});

	return (
		<Page width="base">
			<PageHeader
				title="People"
				description="Who can sign in to this workspace, and what they can do."
				actions={
					<Button variant="primary" icon={UserPlusIcon} onClick={() => setInviting(true)}>
						Invite
					</Button>
				}
			/>
			{users.error ? (
				<ErrorState error={users.error} onRetry={() => users.refetch()} />
			) : (
				<LayerCard className="overflow-hidden p-0">
					{!users.data ? (
						<SkeletonRows rows={4} />
					) : (
						<div className="overflow-x-auto">
							<Table>
								<Table.Header>
									<Table.Row>
										<Table.Head>Person</Table.Head>
										<Table.Head className="w-44">Role</Table.Head>
										<Table.Head className="w-36">Last sign-in</Table.Head>
										<Table.Head className="w-28 text-right">Active</Table.Head>
										<Table.Head className="w-12" aria-label="Actions" />
									</Table.Row>
								</Table.Header>
								<Table.Body>
									{users.data.items.map((u) => {
										const self = u.id === app.user.id;
										return (
											<Table.Row key={u.id}>
												<Table.Cell>
													<div className="flex items-center gap-3">
														<Avatar name={u.name ?? u.email} />
														<div className="min-w-0">
															<div className="flex items-center gap-2 truncate font-medium text-kumo-default">
																{u.name ?? u.email}
																{self && <Badge variant="outline">You</Badge>}
																{u.disabled && <Badge variant="secondary">Disabled</Badge>}
															</div>
															<div className="truncate text-xs text-kumo-subtle">{u.email}</div>
														</div>
													</div>
												</Table.Cell>
												<Table.Cell>
													<Select
														aria-label={`Role of ${u.email}`}
														size="sm"
														value={u.role}
														items={roleItems}
														disabled={self}
														onValueChange={(v) => v && v !== u.role && update.mutate({ id: u.id, patch: { role: v as Role } })}
													/>
												</Table.Cell>
												<Table.Cell className="text-kumo-subtle">{u.lastLoginAt ? relativeTime(u.lastLoginAt) : "Never"}</Table.Cell>
												<Table.Cell className="text-right">
													<div className="flex justify-end">
														<Switch
															aria-label={u.disabled ? `Enable ${u.email}` : `Disable ${u.email}`}
															checked={!u.disabled}
															disabled={self}
															onCheckedChange={(c) => update.mutate({ id: u.id, patch: { disabled: !c } })}
														/>
													</div>
												</Table.Cell>
												<Table.Cell>
													{!self && !u.disabled && !app.access && (
														<Button size="sm" variant="ghost" shape="square" icon={LinkIcon} aria-label={`Sign-in link for ${u.email}`} title="Sign-in link" onClick={() => makeLink.mutate(u)} />
													)}
												</Table.Cell>
											</Table.Row>
										);
									})}
								</Table.Body>
							</Table>
						</div>
					)}
				</LayerCard>
			)}
			<SignInLinkDialog link={link} onClose={() => setLink(null)} />
			<InviteDialog open={inviting} onOpenChange={setInviting} />
		</Page>
	);
}
