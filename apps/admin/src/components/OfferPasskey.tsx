import { Button } from "@cloudflare/kumo";
import { FingerprintIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { errorMessage } from "../lib/api";
import { addPasskey, linkAccount, passkeysWork } from "../lib/auth";
import type { SignInProvider } from "../lib/types";
import { Failure, Frame } from "./AuthFrame";
import { ProviderButtons } from "./ProviderButtons";

/** Right after joining: the session ends one day, and this is how they get back in. */
export function OfferPasskey({ providers = [] }: { providers?: SignInProvider[] }) {
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const home = () => window.location.assign("/");
	const add = async () => {
		setBusy(true);
		setError(null);
		try {
			if (await addPasskey()) return home();
		} catch (err) {
			setError(errorMessage(err));
		}
		setBusy(false);
	};
	return (
		<Frame
			title="Sign in faster next time"
			subtitle={passkeysWork ? "A passkey uses your fingerprint, face or screen lock. There is no password to remember." : "Link an account you already have, so you can get back in."}
		>
			<Failure>{error}</Failure>
			<div className="flex flex-col gap-2">
				{passkeysWork && (
					<Button variant="primary" icon={FingerprintIcon} loading={busy} className="w-full justify-center" onClick={add}>
						Create a passkey
					</Button>
				)}
				<ProviderButtons providers={providers} verb="Link" go={(id) => linkAccount(id, "/")} onError={(e) => setError(errorMessage(e))} />
				<Button variant="ghost" className="w-full justify-center" onClick={home}>
					Not now
				</Button>
			</div>
		</Frame>
	);
}
