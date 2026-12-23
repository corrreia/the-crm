import { Banner, Button, Input } from "@cloudflare/kumo";
import { FingerprintIcon, WarningIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { ConfirmDialog } from "../components/Dialogs";
import { ErrorState, Page, PageHeader, Section, SkeletonRows } from "../components/Page";
import { providerIcon } from "../components/ProviderButtons";
import { useToast } from "../components/toast";
import { api } from "../lib/api";
import { useApp } from "../lib/app";
import { relativeTime } from "../lib/format";
import { addPasskey, deletePasskey, linkAccount, listAccounts, listPasskeys, type Passkey, passkeysWork, signInError, unlinkAccount } from "../lib/auth";
import type { Account, User } from "../lib/types";

function Row({ icon, title, detail, action }: { icon: ReactNode; title: string; detail: string; action: ReactNode }) {
	return (
		<li className="flex items-center gap-3 px-5 py-3">
			<span className="text-kumo-subtle">{icon}</span>
			<div className="min-w-0 flex-1">
				<div className="truncate text-sm font-medium text-kumo-default">{title}</div>
				<div className="truncate text-xs text-kumo-subtle">{detail}</div>
			</div>
			{action}
		</li>
	);
}

function AccountSections({ account }: { account: Account }) {
	const { access } = useApp();
	const queryClient = useQueryClient();
	const toast = useToast();
	const [name, setName] = useState(account.user.name ?? "");
	const [removing, setRemoving] = useState<Passkey | null>(null);
	useEffect(() => setName(account.user.name ?? ""), [account.user.name]);
	const passkeys = useQuery({ queryKey: ["account", "passkeys"], queryFn: listPasskeys, enabled: !access });
	const accounts = useQuery({ queryKey: ["account", "linked"], queryFn: listAccounts, enabled: !access });
	const refresh = () => queryClient.invalidateQueries({ queryKey: ["account"] });

	const rename = useMutation({
		mutationFn: () => api<User>("/api/account", { method: "PATCH", body: { name: name.trim() } }),
		onSuccess: () => {
			void refresh();
			void queryClient.invalidateQueries({ queryKey: ["app"] });
			toast.success("Name saved");
		},
		onError: (err) => toast.error(err),
	});
	const add = useMutation({
		mutationFn: addPasskey,
		onSuccess: (added) => {
			if (!added) return;
			void refresh();
			toast.success("Passkey added");
		},
		onError: (err) => toast.error(err, "Couldn't add a passkey"),
	});
	const link = useMutation({ mutationFn: (provider: string) => linkAccount(provider, "/account"), onError: (err) => toast.error(err) });
	const unlink = useMutation({ mutationFn: unlinkAccount, onSuccess: refresh, onError: (err) => toast.error(err) });
	const linked = accounts.data ?? [];
	// A provider the deployment no longer offers can still be unlinked.
	const providers = [...account.providers, ...linked.filter((a) => !account.providers.some((p) => p.id === a.providerId)).map((a) => ({ id: a.providerId, label: a.providerId }))];

	return (
		<>
			<Section title="You" description={account.user.email}>
				<form
					className="flex items-end gap-3"
					onSubmit={(e) => {
						e.preventDefault();
						rename.mutate();
					}}
				>
					<div className="min-w-0 flex-1">
						<Input label="Name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
					</div>
					<Button type="submit" variant="primary" loading={rename.isPending} disabled={!name.trim() || name.trim() === account.user.name}>
						Save
					</Button>
				</form>
			</Section>
			{access && <p className="px-1 text-sm text-kumo-subtle">You sign in through Cloudflare Access.</p>}
			{!access && <Section
				flush
				title="Passkeys"
				description="Sign in with your fingerprint, face or screen lock."
				actions={
					passkeysWork && (
						<Button size="sm" variant="secondary" icon={FingerprintIcon} loading={add.isPending} onClick={() => add.mutate()}>
							Add a passkey
						</Button>
					)
				}
			>
				{passkeys.error ? (
					<ErrorState error={passkeys.error} onRetry={() => passkeys.refetch()} />
				) : !passkeys.data ? (
					<SkeletonRows />
				) : passkeys.data.length ? (
					<ul className="divide-y divide-kumo-hairline">
						{passkeys.data.map((p) => (
							<Row
								key={p.id}
								icon={<FingerprintIcon className="size-5" />}
								title={p.name || "Passkey"}
								detail={`Added ${relativeTime(new Date(p.createdAt).toISOString())}`}
								action={
									<Button size="sm" variant="ghost" onClick={() => setRemoving(p)}>
										Remove
									</Button>
								}
							/>
						))}
					</ul>
				) : (
					<p className="px-5 py-4 text-sm text-kumo-subtle">
						{passkeysWork ? "None yet. Add one so you can always get back in." : "Browsers only allow passkeys on a secure (https) address or on localhost."}
					</p>
				)}
			</Section>}
			{providers.length > 0 && (
				<Section flush title="Linked accounts" description="Sign in with an account you already have.">
					<ul className="divide-y divide-kumo-hairline">
						{providers.map((p) => {
							const mine = linked.find((a) => a.providerId === p.id);
							const Icon = providerIcon(p.id);
							return (
								<Row
									key={p.id}
									icon={<Icon className="size-5" />}
									title={p.label}
									detail={mine ? `Linked ${relativeTime(new Date(mine.createdAt).toISOString())}` : "Not linked"}
									action={
										<Button size="sm" variant={mine ? "ghost" : "secondary"} disabled={!accounts.data || link.isPending || unlink.isPending} onClick={() => (mine ? unlink.mutate(mine.id) : link.mutate(p.id))}>
											{mine ? "Unlink" : "Link"}
										</Button>
									}
								/>
							);
						})}
					</ul>
				</Section>
			)}
			<ConfirmDialog
				open={!!removing}
				onOpenChange={(o) => !o && setRemoving(null)}
				title={`Remove ${removing?.name ?? "passkey"}?`}
				description="It will no longer sign you in here. Your device may keep showing it until you delete it there too."
				confirmLabel="Remove"
				onConfirm={async () => {
					try {
						await deletePasskey(removing!.id);
						await refresh();
					} catch (err) {
						toast.error(err);
						throw err;
					}
				}}
			/>
		</>
	);
}

export function AccountPage() {
	const { error } = useSearch({ strict: false }) as { error?: unknown };
	const failed = signInError(error);
	const account = useQuery({ queryKey: ["account"], queryFn: () => api<Account>("/api/account") });
	return (
		<Page width="narrow">
			<PageHeader title="Your account" description="Your name and the ways you sign in." />
			{failed && <Banner variant="error" icon={<WarningIcon />} description={failed} />}
			{account.error ? <ErrorState error={account.error} onRetry={() => account.refetch()} /> : account.data ? <AccountSections account={account.data} /> : <SkeletonRows />}
		</Page>
	);
}
