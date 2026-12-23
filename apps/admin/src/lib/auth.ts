import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/client";
import { ApiError } from "./api";

const client = createAuthClient({ basePath: "/api/auth", plugins: [passkeyClient()] });

/** Browsers only have passkeys on https and on localhost, so not on a plain address of the local network. */
export const passkeysWork = typeof window !== "undefined" && window.isSecureContext && "PublicKeyCredential" in window;

/** What a person sees for each way of not getting in. Codes come from the-crm, Better Auth or the provider. */
const MESSAGES: Record<string, string> = {
	NO_ACCOUNT: "Nobody in this workspace has that email. Ask an admin for an invite.",
	ACCESS_REQUIRED: "Cloudflare Access didn't vouch for you at this address. Open the CRM at its usual address, or ask whoever runs it to check its Access settings.",
	EMAIL_NOT_VERIFIED: "That account's email isn't verified. Sign in another way, then link the account from your account page.",
	ACCOUNT_DISABLED: "Your account is disabled. Ask an admin of this workspace.",
	INVALID_LINK: "This link has expired or was already used. Ask for a new one.",
	INVALID_TOKEN: "This link has expired or was already used. Ask for a new one.",
	EXPIRED_TOKEN: "This link has expired or was already used. Ask for a new one.",
	ATTEMPTS_EXCEEDED: "This link has expired or was already used. Ask for a new one.",
	PASSKEY_NOT_FOUND: "This passkey isn't registered here. Sign in another way, then add one from your account page.",
	ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED: "This device already has a passkey here.",
	ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER: "That account is already linked to somebody else here.",
	ACCESS_DENIED: "The sign-in was cancelled.",
	STATE_MISMATCH: "That sign-in expired. Try again.",
	STATE_NOT_FOUND: "That sign-in expired. Try again.",
	PLEASE_RESTART_THE_PROCESS: "That sign-in expired. Try again.",
};
export function signInError(code: unknown): string | null {
	return typeof code === "string" && code ? (MESSAGES[code.toUpperCase()] ?? "The sign-in didn't work. Try again.") : null;
}

interface Answer<T> {
	data: T | null;
	error: { code?: string; message?: string; status: number } | null;
}
function unwrap<T>({ data, error }: Answer<T>): T {
	if (!error) return data as T;
	const code = error.code ?? `HTTP_${error.status}`;
	const message = error.status === 429 ? "Too many attempts. Wait a minute." : (MESSAGES[code] ?? error.message ?? "Something went wrong.");
	throw new ApiError(code, message, error.status);
}

/** Closing the browser's dialog is not an error. */
const cancelled = (code?: string) => code === "AUTH_CANCELLED" || code === "ERROR_CEREMONY_ABORTED";

/** False when the person closed the dialog. */
export async function signInWithPasskey(): Promise<boolean> {
	const answer = (await client.signIn.passkey()) as Answer<unknown>;
	if (cancelled(answer.error?.code)) return false;
	unwrap(answer);
	return true;
}

/** False when the person closed the dialog. */
export async function addPasskey(): Promise<boolean> {
	const answer = (await client.passkey.addPasskey({ name: deviceName() })) as Answer<unknown>;
	if (cancelled(answer.error?.code)) return false;
	unwrap(answer);
	return true;
}

/** An invite, a link an admin handed over, or an access token. */
export const enter = async (key: string, name?: string) => unwrap(await client.$fetch<unknown>("/enter", { method: "POST", body: { key, name } }));
export const emailLink = async (email: string, callbackURL: string) =>
	unwrap(await client.$fetch<unknown>("/sign-in/magic-link", { method: "POST", body: { email, callbackURL, errorCallbackURL: "/login" } }));
/** Where the browser goes to use a link from an email. */
export const emailedLinkHref = (token: string, callbackURL: string) => `/api/auth/magic-link/verify?${new URLSearchParams({ token, callbackURL, errorCallbackURL: "/login" })}`;

/** Both leave for the provider's page, and come back signed in or linked. */
export const signInWith = async (provider: string, callbackURL: string) => void unwrap(await client.signIn.social({ provider, callbackURL, errorCallbackURL: "/login" }));
export const linkAccount = async (provider: string, callbackURL: string) => void unwrap(await client.linkSocial({ provider, callbackURL, errorCallbackURL: "/account" }));

export interface Passkey {
	id: string;
	name?: string | null;
	createdAt: string | Date;
}
export interface LinkedAccount {
	id: string;
	providerId: string;
	createdAt: string | Date;
}
export const listPasskeys = async () => unwrap(await client.$fetch<Passkey[]>("/passkey/list-user-passkeys", { method: "GET" }));
export const deletePasskey = async (id: string) => unwrap(await client.$fetch<unknown>("/passkey/delete-passkey", { method: "POST", body: { id } }));
export const listAccounts = async () => unwrap(await client.$fetch<LinkedAccount[]>("/list-accounts", { method: "GET" }));
export const unlinkAccount = async (accountId: string) => unwrap(await client.$fetch<unknown>("/unlink-account", { method: "POST", body: { accountId } }));
export const signOut = () => client.signOut();
/** Ends the person's Cloudflare Access session, here and in every other application behind it. */
export const ACCESS_SIGN_OUT = "/cdn-cgi/access/logout";

/** "Chrome on Windows": enough to tell one's passkeys apart. */
function deviceName(): string {
	const ua = navigator.userAgent;
	const find = (names: Array<[RegExp, string]>) => names.find(([pattern]) => pattern.test(ua))?.[1];
	const browser = find([[/Edg\//, "Edge"], [/Firefox\//, "Firefox"], [/Chrome\//, "Chrome"], [/Safari\//, "Safari"]]) ?? "Browser";
	const system = find([[/iPhone|iPad/, "iOS"], [/Android/, "Android"], [/Windows/, "Windows"], [/Mac OS/, "Mac"], [/Linux/, "Linux"]]);
	return system ? `${browser} on ${system}` : browser;
}
