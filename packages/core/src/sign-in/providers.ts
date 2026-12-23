import type { BetterAuthOptions } from "better-auth";
import type { GenericOAuthConfig } from "better-auth/plugins/generic-oauth";

/**
 * A way to sign in with an account from elsewhere. The deployment brings
 * these, never a plugin: whoever answers "who is this?" can be anyone.
 */
export interface SignInProvider {
	id: string;
	label: string;
	/** One Better Auth knows by name. */
	social?: BetterAuthOptions["socialProviders"];
	/** Any other. */
	oauth?: GenericOAuthConfig;
}

interface Credentials {
	clientId?: string;
	clientSecret?: string;
}

/** The provider, or null when the deployment has no credentials for it. */
export function google({ clientId, clientSecret }: Credentials): SignInProvider | null {
	return clientId && clientSecret ? { id: "google", label: "Google", social: { google: { clientId, clientSecret, prompt: "select_account" } } } : null;
}

export function github({ clientId, clientSecret }: Credentials): SignInProvider | null {
	return clientId && clientSecret ? { id: "github", label: "GitHub", social: { github: { clientId, clientSecret } } } : null;
}

const DIRECTORY = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PERSONAL_ACCOUNTS = "9188040d-6c67-4c5b-b112-36a304b66dad";

/** `tenant`: one company's directory id, or `common` (the default) for any Microsoft account. */
export function microsoft({ clientId, clientSecret, ...rest }: Credentials & { tenant?: string }): SignInProvider | null {
	if (!clientId || !clientSecret) return null;
	const tenantId = (rest.tenant || "common").toLowerCase();
	if (!DIRECTORY.test(tenantId) && !["common", "organizations", "consumers"].includes(tenantId)) throw new Error("The Microsoft tenant must be a directory id, common, organizations or consumers");
	const directory = DIRECTORY.test(tenantId) && tenantId !== PERSONAL_ACCOUNTS;
	return {
		id: "microsoft",
		label: "Microsoft",
		social: {
			microsoft: {
				clientId,
				clientSecret,
				tenantId,
				prompt: "select_account",
				disableProfilePhoto: true,
				mapProfileToUser: (profile) => microsoftAddress(profile as unknown as Record<string, unknown>, directory),
			},
		},
	};
}

/**
 * Any company's admin can write any address on an account, so `email` alone
 * proves nothing. Microsoft's own check (xms_edov) does, or our one
 * directory's own domain on its own member.
 */
export function microsoftAddress(claims: Record<string, unknown>, directory: boolean): { email: string; emailVerified: boolean } {
	const text = (value: unknown) => (typeof value === "string" ? value : "");
	const domain = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();
	const login = text(claims.preferred_username);
	const email = text(claims.email) || login;
	const checked = [true, "true", 1, "1"].includes(claims.xms_edov as never);
	const guest = claims.idp !== undefined && claims.idp !== claims.iss;
	return { email, emailVerified: email.includes("@") && (checked || (directory && !guest && domain(email) === domain(login))) };
}

/** Any OpenID Connect provider that says itself whether an address is verified, such as Okta, Auth0 or Keycloak. */
export function oidc({ id, label, issuer, clientId, clientSecret }: Credentials & { id: string; label: string; issuer: string }): SignInProvider | null {
	if (!clientId || !clientSecret) return null;
	const discoveryUrl = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
	return { id, label, oauth: { providerId: id, clientId, clientSecret, discoveryUrl, scopes: ["openid", "email", "profile"] } };
}
