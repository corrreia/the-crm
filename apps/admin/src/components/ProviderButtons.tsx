import { Button } from "@cloudflare/kumo";
import { GithubLogoIcon, GoogleLogoIcon, SignInIcon, WindowsLogoIcon } from "@phosphor-icons/react";
import { useState } from "react";
import type { SignInProvider } from "../lib/types";

const ICONS: Record<string, typeof SignInIcon> = { google: GoogleLogoIcon, github: GithubLogoIcon, microsoft: WindowsLogoIcon };

export function providerIcon(id: string) {
	return ICONS[id] ?? SignInIcon;
}

/** Each leaves for the provider's own page and comes back. */
export function ProviderButtons({
	providers,
	verb,
	go,
	onError,
}: {
	providers: SignInProvider[];
	verb: "Continue with" | "Link";
	go: (id: string) => Promise<void>;
	onError: (error: unknown) => void;
}) {
	const [busy, setBusy] = useState<string | null>(null);
	const leave = async (id: string) => {
		setBusy(id);
		try {
			await go(id);
		} catch (error) {
			setBusy(null);
			onError(error);
		}
	};
	return providers.map((p) => (
		<Button key={p.id} variant="secondary" icon={providerIcon(p.id)} loading={busy === p.id} disabled={busy !== null && busy !== p.id} className="w-full justify-center" onClick={() => leave(p.id)}>
			{verb} {p.label}
		</Button>
	));
}
