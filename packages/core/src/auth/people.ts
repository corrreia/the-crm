import { CrmError } from "../db/driver.js";
import { inviteEmail, signInEmail } from "../email/messages.js";
import type { WorkspaceRuntime } from "../workspace/runtime.js";
import { randomSecret, type User } from "./auth.js";
import { RateLimiter } from "./limiter.js";
import { OnceStore } from "./once.js";

/** A link an admin hands over themselves, which takes a while to reach the person. */
const HANDED_LINK_TTL_MS = 24 * 3600_000;
/** For the browser that just set the workspace up. */
const SETUP_KEY_TTL_MS = 5 * 60_000;
const LINKS_PER_MINUTE = 3;
const LINKS_PER_DAY = 20;

export interface Person {
	id: string;
	email: string;
	name: string;
}

/**
 * What signing in asks the workspace. Better Auth proves who somebody is;
 * who may come in, and as what, is the workspace's to say.
 */
export interface Door {
	/** The person with this address, which has been proven theirs. A pending invite makes them one. */
	admit(email: string): Promise<Person>;
	/** Called for every new session; throws when the person may not have one. */
	enter(userId: string): Promise<void>;
	/** The person a key opens for: an invite, a link an admin handed over, or a token with the admin scope. */
	redeem(key: string, name?: string): Promise<Person>;
	canEmail(): Promise<boolean>;
	/** Email the link, if the address is anybody's here. Never says whether it was. */
	emailLink(email: string, url: string): Promise<void>;
}

const person = (user: User): Person => ({ id: user.id, email: user.email, name: user.name ?? user.email });

export class People implements Door {
	private readonly once: OnceStore;
	private readonly links: RateLimiter;
	private readonly dailyLinks: RateLimiter;

	constructor(private readonly rt: WorkspaceRuntime) {
		this.once = new OnceStore(rt.db, rt.now);
		this.links = new RateLimiter(LINKS_PER_MINUTE, rt.now);
		this.dailyLinks = new RateLimiter(LINKS_PER_DAY, rt.now, 24 * 3600_000);
	}

	private active(user: User | null): Person {
		if (!user || user.disabled) throw new CrmError("ACCOUNT_DISABLED", "This account can't sign in. Ask an admin of the workspace.", 403);
		return person(user);
	}

	async admit(email: string): Promise<Person> {
		const user = this.rt.auth.byEmail(email) ?? this.rt.auth.acceptPendingInvite(email);
		if (!user) throw new CrmError("NO_ACCOUNT", "Nobody here has that email", 403);
		return this.active(user);
	}

	async enter(userId: string): Promise<void> {
		this.active(this.rt.auth.get(userId));
		this.rt.auth.touchLogin(userId);
	}

	async redeem(key: string, name?: string): Promise<Person> {
		if (key.startsWith("crm_")) {
			const principal = await this.rt.auth.authenticate(key).catch(() => null);
			// An assistant's connection is not a person at a keyboard.
			if (!principal || principal.clientId || !principal.scopes?.includes("admin")) {
				throw new CrmError("INVALID_TOKEN", "That token is not valid here, or lacks the admin scope", 401);
			}
			return person(principal.user);
		}
		const link = await this.once.take<{ userId: string }>("link", key);
		if (link) return this.active(this.rt.auth.get(link.userId));
		return person(await this.rt.auth.acceptInvite(key, name));
	}

	async canEmail(): Promise<boolean> {
		return this.rt.mailer.ready();
	}

	async emailLink(email: string, url: string): Promise<void> {
		const user = this.rt.auth.byEmail(email);
		if (user ? user.disabled : !this.rt.auth.isInvited(email)) return;
		if (!this.links.allow(email.toLowerCase()) || !this.dailyLinks.allow(email.toLowerCase())) return;
		await this.rt.mailer
			.sendOwn(signInEmail(user?.email ?? email, this.rt.workspaceName(), url))
			.catch((error) => this.rt.log({ level: "error", message: "Could not send a sign-in link", data: String(error) }));
	}

	/** For an admin to hand to somebody who can't get in. */
	async linkFor(user: User, origin: string, by: string): Promise<string> {
		if (this.rt.access) throw new CrmError("SIGN_IN_WITH_ACCESS", "People sign in to this workspace through Cloudflare Access", 409);
		if (user.disabled) throw new CrmError("ACCOUNT_DISABLED", "Enable this person first", 409);
		return `${origin}/login?key=${await this.keyFor(user.id, HANDED_LINK_TTL_MS, by)}`;
	}

	async keyFor(userId: string, ttlMs = SETUP_KEY_TTL_MS, by?: string): Promise<string> {
		const key = randomSecret();
		await this.once.put("link", key, { userId, by }, ttlMs);
		return key;
	}

	/** Whether the invite went out by email; the inviter has the link either way. */
	async sendInvite(email: string, inviter: User, url: string): Promise<boolean> {
		if (!this.rt.mailer.ready()) return false;
		try {
			await this.rt.mailer.sendOwn(inviteEmail(email, this.rt.workspaceName(), inviter.name ?? inviter.email, url));
			return true;
		} catch (error) {
			this.rt.log({ level: "warn", message: "Could not email an invite", data: String(error) });
			return false;
		}
	}
}
