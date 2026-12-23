import { Banner, Button, Input, SensitiveInput } from "@cloudflare/kumo";
import { EnvelopeSimpleIcon, FingerprintIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { Failure, Frame, Waiting } from "../components/AuthFrame";
import { OfferPasskey } from "../components/OfferPasskey";
import { ProviderButtons } from "../components/ProviderButtons";
import { ApiError, api, errorMessage } from "../lib/api";
import { ROLE_LABEL } from "../lib/app";
import { ACCESS_SIGN_OUT, emailedLinkHref, emailLink, enter, passkeysWork, signInError, signInWith, signInWithPasskey } from "../lib/auth";
import type { Role, SignInMethods } from "../lib/types";

/** Only same-origin paths, so a crafted link can't send someone elsewhere after sign-in. */
function safeRedirect(value: unknown): string {
	// Resolved as the browser will: it drops tabs and newlines, so "/\t/evil.example" is another site.
	const url = typeof value === "string" && URL.canParse(value, window.location.origin) ? new URL(value, window.location.origin) : null;
	if (!url || url.origin !== window.location.origin || url.pathname.startsWith("/login") || url.pathname.startsWith("//")) return "/";
	return url.pathname + url.search + url.hash;
}

function Or() {
	return (
		<div className="flex items-center gap-3 text-xs text-kumo-subtle" aria-hidden="true">
			<span className="h-px flex-1 bg-kumo-line" />
			or
			<span className="h-px flex-1 bg-kumo-line" />
		</div>
	);
}

function useMethods() {
	return useQuery({ queryKey: ["sign-in"], queryFn: () => api<SignInMethods>("/api/sign-in", { noAuthRedirect: true }), retry: false });
}

function TokenForm({ redirect }: { redirect: string }) {
	const [token, setToken] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (!token.trim()) return setError("Paste your access token.");
		setBusy(true);
		setError(null);
		try {
			await enter(token.trim());
			window.location.assign(redirect);
		} catch (err) {
			setError(err instanceof ApiError && err.status < 429 ? "That token isn't valid for this workspace." : errorMessage(err));
			setBusy(false);
		}
	};

	return (
		<form onSubmit={submit} className="flex flex-col gap-4">
			<SensitiveInput
				label="Access token"
				value={token}
				onValueChange={setToken}
				placeholder="crm_…"
				autoFocus
				autoComplete="current-password"
				variant={error ? "error" : "default"}
			/>
			<Failure>{error}</Failure>
			<Button type="submit" variant="primary" loading={busy} className="w-full justify-center">
				Sign in
			</Button>
		</form>
	);
}

function LinkForm({ redirect, primary, onSent }: { redirect: string; primary: boolean; onSent: (email: string) => void }) {
	const [email, setEmail] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const submit = async (e: FormEvent) => {
		e.preventDefault();
		setBusy(true);
		setError(null);
		try {
			await emailLink(email.trim(), redirect);
			onSent(email.trim());
		} catch (err) {
			setError(errorMessage(err));
			setBusy(false);
		}
	};
	return (
		<form onSubmit={submit} className="flex flex-col gap-4">
			<Input label="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required error={error ?? undefined} />
			<Button type="submit" variant={primary ? "primary" : "secondary"} icon={EnvelopeSimpleIcon} loading={busy} className="w-full justify-center">
				Email me a sign-in link
			</Button>
		</form>
	);
}

function SignIn({ redirect, failed }: { redirect: string; failed: string | null }) {
	const methods = useMethods();
	const [error, setError] = useState(failed);
	const [busy, setBusy] = useState(false);
	const [byToken, setByToken] = useState(false);
	const [sentTo, setSentTo] = useState<string | null>(null);

	if (methods.isLoading) return <Waiting title="Sign in" />;
	const { workspace = "this workspace", link = false, providers = [] } = methods.data ?? {};
	if (sentTo) {
		return (
			<Frame title="Check your email" subtitle={`If ${sentTo} belongs to ${workspace}, a sign-in link is on its way. It works once, for 15 minutes.`}>
				<Button variant="secondary" className="w-full justify-center" onClick={() => setSentTo(null)}>
					Back
				</Button>
			</Frame>
		);
	}
	const others = passkeysWork || link || providers.length > 0;
	if (byToken || !others) {
		return (
			<Frame title={`Sign in to ${workspace}`} subtitle="Use an access token with the admin scope.">
				<Failure>{error}</Failure>
				<TokenForm redirect={redirect} />
				{others && (
					<Button variant="ghost" size="sm" className="w-full justify-center" onClick={() => setByToken(false)}>
						Sign in another way
					</Button>
				)}
			</Frame>
		);
	}
	const passkey = async () => {
		setBusy(true);
		setError(null);
		try {
			if (await signInWithPasskey()) return window.location.assign(redirect);
		} catch (err) {
			setError(errorMessage(err));
		}
		setBusy(false);
	};
	return (
		<Frame title={`Sign in to ${workspace}`} subtitle="New here? Ask an admin for an invite.">
			<Failure>{error}</Failure>
			{(passkeysWork || providers.length > 0) && (
				<div className="flex flex-col gap-2">
					{passkeysWork && (
						<Button variant="primary" icon={FingerprintIcon} loading={busy} className="w-full justify-center" onClick={passkey}>
							Sign in with a passkey
						</Button>
					)}
					<ProviderButtons providers={providers} verb="Continue with" go={(id) => signInWith(id, redirect)} onError={(e) => setError(errorMessage(e))} />
				</div>
			)}
			{link && (
				<>
					{(passkeysWork || providers.length > 0) && <Or />}
					<LinkForm redirect={redirect} primary={!passkeysWork} onSent={setSentTo} />
				</>
			)}
			<Button variant="ghost" size="sm" className="w-full justify-center" onClick={() => setByToken(true)}>
				Use an access token
			</Button>
		</Frame>
	);
}

/** Opened from a link. A click, because mail scanners and chat previews open every link and this one works once. */
function LinkSignIn({ go }: { go: () => Promise<unknown> }) {
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const use = async () => {
		setBusy(true);
		try {
			await go();
		} catch (err) {
			setError(errorMessage(err));
			setBusy(false);
		}
	};
	return (
		<Frame title={error ? "This link can't be used" : "Almost there"} subtitle={error ? "Sign-in links work once and expire." : "Continue to sign in on this device."}>
			<Failure>{error}</Failure>
			{error ? (
				<Button variant="secondary" className="w-full justify-center" onClick={() => window.location.assign("/login")}>
					Go to sign in
				</Button>
			) : (
				<Button variant="primary" loading={busy} className="w-full justify-center" onClick={use}>
					Continue
				</Button>
			)}
		</Frame>
	);
}

function AcceptInvite({ token }: { token: string }) {
	const invite = useQuery({
		queryKey: ["invite", token],
		queryFn: () => api<{ email: string; role: Role }>(`/api/invites/${encodeURIComponent(token)}`, { noAuthRedirect: true }),
		retry: false,
	});
	const methods = useMethods();
	const [joined, setJoined] = useState(false);
	const [name, setName] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const providers = methods.data?.providers ?? [];
	if (joined) return <OfferPasskey providers={providers} />;
	if (invite.isLoading) return <Waiting title="Join workspace" subtitle="Checking your invite…" />;
	if (invite.error || !invite.data) {
		return (
			<Frame title="This invite can't be used" subtitle="It may have expired or already been accepted.">
				<Banner variant="error" icon={<WarningCircleIcon />} description={errorMessage(invite.error)} />
				<Button variant="secondary" className="w-full justify-center" onClick={() => window.location.assign("/login")}>
					Go to sign in
				</Button>
			</Frame>
		);
	}

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (!name.trim()) return setError("Tell us your name.");
		setBusy(true);
		setError(null);
		try {
			await enter(token, name.trim());
			if (passkeysWork || providers.length) setJoined(true);
			else window.location.assign("/");
		} catch (err) {
			setError(errorMessage(err));
			setBusy(false);
		}
	};

	return (
		<Frame
			title="Join workspace"
			subtitle={
				<>
					You're joining as <span className="font-medium text-kumo-default">{invite.data.email}</span>, with the{" "}
					{ROLE_LABEL[invite.data.role] ?? invite.data.role} role.
				</>
			}
		>
			<form onSubmit={submit} className="flex flex-col gap-4">
				<Input label="Your name" value={name} onChange={(e) => setName(e.target.value)} autoFocus autoComplete="name" variant={error ? "error" : "default"} />
				{error && <Banner variant="error" icon={<WarningCircleIcon />} description={error} />}
				<Button type="submit" variant="primary" loading={busy} className="w-full justify-center">
					Join
				</Button>
			</form>
		</Frame>
	);
}

/** Cloudflare Access let them through, or should have, and the workspace didn't. */
function AccessRefused({ workspace, redirect, why }: { workspace: string; redirect: string; why: string | null }) {
	return (
		<Frame title={`You can't open ${workspace} yet`} subtitle="People sign in here through Cloudflare Access.">
			<Failure>{why}</Failure>
			<Button variant="primary" className="w-full justify-center" onClick={() => window.location.assign(redirect)}>
				Try again
			</Button>
			<Button variant="ghost" size="sm" className="w-full justify-center" onClick={() => window.location.assign(ACCESS_SIGN_OUT)}>
				Sign in as somebody else
			</Button>
		</Frame>
	);
}

/** The router reads a search value that looks like a number or JSON as one; tokens are text. */
const text = (value: unknown) => (value == null ? "" : String(value));

export function LoginPage() {
	const search = useSearch({ strict: false }) as { redirect?: unknown; invite?: unknown; link?: unknown; key?: unknown; error?: unknown };
	const redirect = safeRedirect(search.redirect);
	const methods = useMethods();
	if (methods.isLoading) return <Waiting title="Sign in" />;
	if (methods.data?.access) return <AccessRefused workspace={methods.data.workspace} redirect={redirect} why={signInError(search.error)} />;
	if (search.invite) return <AcceptInvite token={text(search.invite)} />;
	if (search.link) return <LinkSignIn go={async () => window.location.assign(emailedLinkHref(text(search.link), redirect))} />;
	if (search.key) return <LinkSignIn go={async () => { await enter(text(search.key)); window.location.assign(redirect); }} />;
	return <SignIn redirect={redirect} failed={signInError(search.error)} />;
}
