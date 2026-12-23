import { Banner, Button, Loader, Radio } from "@cloudflare/kumo";
import { WarningCircleIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, errorMessage } from "../lib/api";
import type { Token } from "../lib/types";
import { Frame } from "../components/AuthFrame";

type Scope = Token["scopes"][number];
interface Request {
	client: { name: string; redirect: string };
	scopes: Scope[];
	user: { name: string | null; email: string };
	workspace: string;
}

// Read before the router starts: it rewrites values that look like JSON, and these must stay as the assistant sent them.
const params = Object.fromEntries(new URLSearchParams(window.location.search));

const ACCESS: Record<Scope, { label: string; help: string }> = {
	read: { label: "Read", help: "Look things up, change nothing" },
	write: { label: "Read and write", help: "Also create, edit and remove entries" },
	schema: { label: "Read, write and change the structure", help: "Also change and delete collections and fields, and change general settings" },
	admin: { label: "Everything you can do", help: "Also manage plugins and see who has access" },
};

/**
 * True once the page has been in front of the person for a second. A site
 * could otherwise have them double-click, and open this under the second click.
 */
function useSettled(): boolean {
	const [settled, setSettled] = useState(false);
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const restart = () => {
			clearTimeout(timer);
			setSettled(false);
			if (document.visibilityState === "visible" && document.hasFocus()) timer = setTimeout(() => setSettled(true), 1000);
		};
		restart();
		document.addEventListener("visibilitychange", restart);
		window.addEventListener("focus", restart);
		window.addEventListener("blur", restart);
		return () => {
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", restart);
			window.removeEventListener("focus", restart);
			window.removeEventListener("blur", restart);
		};
	}, []);
	return settled;
}

function Consent({ request }: { request: Request }) {
	// Never start on more than writing: that is for the person to pick.
	const [scope, setScope] = useState<Scope>(request.scopes.includes("write") ? "write" : "read");
	const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const settled = useSettled();

	const answer = async (approve: boolean) => {
		setBusy(approve ? "approve" : "deny");
		setError(null);
		try {
			const { redirect } = await api<{ redirect: string }>("/api/oauth/authorize", { method: "POST", body: { params, scope, approve } });
			window.location.assign(redirect);
		} catch (err) {
			setError(errorMessage(err));
			setBusy(null);
		}
	};

	return (
		<Frame
			title={`Connect ${request.client.name}?`}
			subtitle={
				<>
					It will work in <span className="font-medium text-kumo-default">{request.workspace}</span> as you, {request.user.name ?? request.user.email}.
				</>
			}
		>
			<Radio.Group appearance="card" legend="What it can do" value={scope} onValueChange={(v) => setScope(v as Scope)}>
				{request.scopes.map((s) => (
					<Radio.Item key={s} value={s} label={ACCESS[s].label} description={ACCESS[s].help} />
				))}
			</Radio.Group>
			<p className="text-xs text-kumo-subtle">
				You'll be sent back to <span className="font-medium break-all text-kumo-default">{request.client.redirect}</span>. The app chose its own name, so only connect it if you just asked for this.
			</p>
			{error && <Banner variant="error" icon={<WarningCircleIcon />} description={error} />}
			<div className="grid grid-cols-2 gap-3">
				<Button variant="secondary" className="w-full justify-center" loading={busy === "deny"} disabled={busy !== null} onClick={() => answer(false)}>
					Cancel
				</Button>
				<Button variant="primary" className="w-full justify-center" loading={busy === "approve"} disabled={!settled || busy !== null} onClick={() => answer(true)}>
					Connect
				</Button>
			</div>
		</Frame>
	);
}

/** Where an AI assistant sends a person to let it into the CRM. */
export function AuthorizePage() {
	const request = useQuery({ queryKey: ["authorize"], queryFn: () => api<Request>("/api/oauth/authorize", { query: params }), retry: false, staleTime: Infinity });
	if (request.data) return <Consent request={request.data} />;
	if (request.error) {
		return (
			<Frame title="Can't connect this app" subtitle="Nothing was shared with it.">
				<Banner variant="error" icon={<WarningCircleIcon />} description={errorMessage(request.error)} />
			</Frame>
		);
	}
	return (
		<Frame title="Connect an app" subtitle="Checking the request…">
			<div className="flex justify-center py-4">
				<Loader />
			</div>
		</Frame>
	);
}
