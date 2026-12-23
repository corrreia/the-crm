import { CrmError } from "../db/driver.js";
import { isRecord } from "../util.js";

const KEY = /^crm_enc_v1_([A-Za-z0-9_-]{43})$/;

interface Envelope {
	$crm: "secret";
	/** Which key sealed it, so keys can be replaced. */
	kid: string;
	iv: string;
	data: string;
}

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export function isSealed(value: unknown): value is Envelope {
	return isRecord(value) && value.$crm === "secret" && typeof value.kid === "string" && typeof value.iv === "string" && typeof value.data === "string";
}

/**
 * Encrypts plugins' secret settings with the deployment's ENCRYPTION_KEY,
 * which is never in the database: a copy of a workspace's data has no usable
 * secrets in it. Several keys, comma-separated: the first seals, all open.
 */
export class SecretBox {
	private keys: Promise<Array<{ kid: string; key: CryptoKey }>> | null = null;

	constructor(private readonly raw: string | undefined) {}

	get available(): boolean {
		return !!this.raw?.trim();
	}

	/** Read on first use, so a bad key only stops what needs it. */
	private load() {
		this.keys ??= Promise.all(
			(this.raw ?? "")
				.split(",")
				.map((k) => k.trim())
				.filter(Boolean)
				.map(async (entry) => {
					const body = KEY.exec(entry)?.[1];
					if (!body) throw new CrmError("ENCRYPTION_KEY_INVALID", "This deployment's ENCRYPTION_KEY is malformed", 500);
					const bytes = fromBase64(`${body.replaceAll("-", "+").replaceAll("_", "/")}=`);
					const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
					return {
						kid: [...digest.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join(""),
						key: await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]),
					};
				}),
		);
		return this.keys;
	}

	/** Ties a sealed value to its place: copied to another plugin or setting, it does not open. */
	private place(pluginId: string, setting: string) {
		return new TextEncoder().encode(JSON.stringify(["crm-plugin-secret", 2, pluginId, setting]));
	}

	async seal(pluginId: string, setting: string, value: string): Promise<Envelope> {
		const [primary] = await this.load();
		if (!primary) throw new CrmError("ENCRYPTION_KEY_MISSING", "Secrets can't be saved: this deployment has no ENCRYPTION_KEY", 501);
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: this.place(pluginId, setting) }, primary.key, new TextEncoder().encode(value));
		return { $crm: "secret", kid: primary.kid, iv: toBase64(iv), data: toBase64(new Uint8Array(data)) };
	}

	async open(pluginId: string, setting: string, sealed: Envelope): Promise<string> {
		const match = (await this.load()).find((k) => k.kid === sealed.kid);
		if (!match) throw new CrmError("SECRET_UNREADABLE", `The secret "${setting}" was saved with a key this deployment no longer has; enter it again`, 409);
		try {
			const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(sealed.iv), additionalData: this.place(pluginId, setting) }, match.key, fromBase64(sealed.data));
			return new TextDecoder().decode(data);
		} catch {
			throw new CrmError("SECRET_UNREADABLE", `The secret "${setting}" can't be read; enter it again`, 409);
		}
	}

	/** Whether a stored secret should be sealed again: it is still plain text, or an older key's. */
	async stale(stored: unknown): Promise<boolean> {
		if (!this.available) return false;
		return !isSealed(stored) || stored.kid !== (await this.load())[0]?.kid;
	}
}
