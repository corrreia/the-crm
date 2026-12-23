import { Banner, Button, Input, Radio } from "@cloudflare/kumo";
import { WarningCircleIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Failure, Frame, Waiting } from "../components/AuthFrame";
import { OfferPasskey } from "../components/OfferPasskey";
import { ApiError, api, errorMessage } from "../lib/api";
import { enter, passkeysWork, signInError } from "../lib/auth";

interface SetupState {
	done: boolean;
	access: boolean;
	/** The address Cloudflare Access proved, which is the first admin's. */
	email: string | null;
	templates: Array<{ id: string; label: string; description: string }>;
}

/** The first page of a new deployment: names the workspace and makes its first admin. */
export function SetupPage() {
	const setup = useQuery({ queryKey: ["setup"], queryFn: () => api<SetupState>("/api/setup", { noAuthRedirect: true }), retry: false, staleTime: Infinity });
	const [form, setForm] = useState({ name: "", ownerName: "", email: "" });
	const [template, setTemplate] = useState<string | null>(null);
	const [error, setError] = useState<ApiError | Error | null>(null);
	const [busy, setBusy] = useState(false);
	const [ready, setReady] = useState(false);

	if (ready) return <OfferPasskey />;
	if (setup.isLoading) return <Waiting title="Set up your CRM" />;
	if (!setup.data || setup.data.done) {
		return (
			<Frame title={setup.data ? "Already set up" : "Can't open the setup"} subtitle={setup.data ? "This CRM has its first admin." : errorMessage(setup.error)}>
				<Button variant="secondary" className="w-full justify-center" onClick={() => window.location.assign("/login")}>
					Go to sign in
				</Button>
			</Frame>
		);
	}

	const { templates, access, email } = setup.data;
	if (access && !email) {
		return (
			<Frame title="Can't open the setup" subtitle="This CRM is meant to be behind Cloudflare Access.">
				<Failure>{signInError("ACCESS_REQUIRED")}</Failure>
			</Frame>
		);
	}
	const chosen = template ?? templates[0]?.id;
	const fields = error instanceof ApiError ? error.fieldErrors : {};
	const set = (key: keyof typeof form) => (value: string) => setForm((f) => ({ ...f, [key]: value }));
	const submit = async (e: FormEvent) => {
		e.preventDefault();
		setBusy(true);
		setError(null);
		try {
			const { key } = await api<{ key: string | null }>("/api/setup", { method: "POST", body: { ...form, template: chosen }, noAuthRedirect: true });
			if (key) await enter(key);
			if (key && passkeysWork) setReady(true);
			else window.location.assign("/");
		} catch (err) {
			setError(err as Error);
			setBusy(false);
		}
	};

	return (
		<Frame title="Set up your CRM" subtitle="Name it, choose what it starts with, and you are its first admin.">
			<form onSubmit={submit} className="flex flex-col gap-4">
				<Input label="Business name" value={form.name} onChange={(e) => set("name")(e.target.value)} autoComplete="organization" autoFocus required error={fields.name} />
				<Input label="Your name" value={form.ownerName} onChange={(e) => set("ownerName")(e.target.value)} autoComplete="name" required error={fields.ownerName} />
				<Input label="Your email" type="email" value={email ?? form.email} readOnly={!!email} description={email ? "From Cloudflare Access." : undefined} onChange={(e) => set("email")(e.target.value)} autoComplete="email" required error={fields.email} />
				{templates.length > 1 && (
					<Radio.Group legend="Start with" appearance="card" value={chosen} onValueChange={(v) => setTemplate(String(v))}>
						{templates.map((t) => (
							<Radio.Item key={t.id} value={t.id} label={t.label} description={t.description} />
						))}
					</Radio.Group>
				)}
				{error && Object.keys(fields).length === 0 && <Banner variant="error" icon={<WarningCircleIcon />} description={errorMessage(error)} />}
				<Button type="submit" variant="primary" loading={busy} className="w-full justify-center">
					Create workspace
				</Button>
			</form>
		</Frame>
	);
}
