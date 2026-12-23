import { bindings, defineConfig, exports } from "cf/config";

/**
 * Who else people can sign in with. A secret listed here must exist for the
 * Worker to deploy, so add "GOOGLE", "MICROSOFT" or "GITHUB" once you have
 * set its <NAME>_CLIENT_ID and <NAME>_CLIENT_SECRET.
 */
const SIGN_IN: Array<"GOOGLE" | "MICROSOFT" | "GITHUB"> = [];
const signIn = Object.fromEntries(SIGN_IN.flatMap((name) => [`${name}_CLIENT_ID`, `${name}_CLIENT_SECRET`]).map((name) => [name, bindings.secret()]));

// The secrets come from .dev.vars locally; in production set them as secrets.
export default defineConfig({
	worker: {
		name: "the-crm",
		compatibilityDate: "2026-04-01",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "src/index.ts",
		// Behind Access, also set `domains: ["crm.example.com"], workersDev: false, previewUrls: false`: Access covers only the domain.
		observability: { enabled: true },
		assets: {
			notFoundHandling: "single-page-application",
			// The app is served from the root behind a sign-in, so only built files skip the Worker.
			runWorkerFirst: ["/*", "!/assets/*"],
		},
		env: {
			// People's sessions, passkeys and linked accounts (Better Auth).
			AUTH_DB: bindings.d1({ name: "the-crm-auth" }),
			// Signs the cookies of signed-in people. Changing it signs everyone out.
			AUTH_SECRET: bindings.secret(),
			// Cloudflare Access in front of the whole CRM signs people in, once both are set (see the README).
			ACCESS_TEAM_DOMAIN: bindings.text(""),
			ACCESS_AUD: bindings.text(""),
			// Encrypts what plugins keep as secrets. Losing it means entering them again.
			ENCRYPTION_KEY: bindings.secret(),
			// Cloudflare Email Sending. Its senders must be on a domain set up for it in the account.
			EMAIL: bindings.sendEmail(),
			// What email is from until an admin adds an address, such as crm@example.com.
			EMAIL_FROM: bindings.text(""),
			...signIn,
			// One company's directory id, or "common" for any Microsoft account.
			MICROSOFT_TENANT: bindings.text("common"),
			// The files people attach to entries.
			FILES: bindings.r2({ name: "the-crm-files" }),
			LOADER: bindings.workerLoader(),
			ASSETS: bindings.assets(),
		},
		exports: {
			// The directory, one per deployment: schema, users, plugins, and the index lists and search read.
			WorkspaceDO: exports.durableObject({ storage: "sqlite" }),
			// One per end customer: the customer and everything that belongs to it.
			CustomerDO: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
