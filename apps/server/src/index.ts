import { type CrmEnv, createCrm } from "@the-crm/cloudflare";
import { TEMPLATES } from "@the-crm/core";
import { github, google, microsoft } from "@the-crm/core/sign-in";
import auditLog from "@the-crm/plugin-audit-log";
import followUps from "@the-crm/plugin-follow-ups/catalog";
import leadScoring from "@the-crm/plugin-lead-scoring/catalog";
import resend from "@the-crm/plugin-resend/catalog";
import supportTickets from "@the-crm/plugin-support-tickets/catalog";
import webForms from "@the-crm/plugin-web-forms/catalog";
import webhooks from "@the-crm/plugin-webhooks/catalog";
import telcoLines from "@the-crm/plugin-telco-lines/catalog";
import numberPortability from "@the-crm/plugin-number-portability/catalog";
import loyaltyPeriod from "@the-crm/plugin-loyalty-period/catalog";
import multibanco from "@the-crm/plugin-multibanco/catalog";
import networkOutages from "@the-crm/plugin-network-outages/catalog";
import ptValidation from "@the-crm/plugin-pt-validation/catalog";

const TELECOM = [telcoLines, numberPortability, loyaltyPeriod, multibanco, networkOutages, ptValidation];

interface Env extends CrmEnv {
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	MICROSOFT_CLIENT_ID?: string;
	MICROSOFT_CLIENT_SECRET?: string;
	MICROSOFT_TENANT?: string;
	GITHUB_CLIENT_ID?: string;
	GITHUB_CLIENT_SECRET?: string;
}

/**
 * The deployment: what the workspace can start from, and which plugins it
 * can install. Native plugins run in the directory object; the bundled ones
 * run sandboxed. Admins can also upload their own sandboxed plugins.
 */
const crm = createCrm<Env>({
	signIn: (env) => [
		google({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }),
		microsoft({ clientId: env.MICROSOFT_CLIENT_ID, clientSecret: env.MICROSOFT_CLIENT_SECRET, tenant: env.MICROSOFT_TENANT }),
		github({ clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET }),
	],
	templates: [
		...TEMPLATES,
		{
			id: "telecom-pt",
			label: "Telecom operator (Portugal)",
			description: "Subscriptions and billing, with lines, number portability, loyalty periods, Multibanco references and network outages.",
			collections: TEMPLATES.find((t) => t.id === "billing")!.collections,
			plugins: TELECOM.map((p) => p.manifest.id),
		},
	],
	catalog: [
		{ ...auditLog, autoInstall: true },
		webhooks, leadScoring, webForms, followUps, supportTickets, resend,
		...TELECOM,
	],
});

export const WorkspaceDO = crm.WorkspaceDO;
export const CustomerDO = crm.CustomerDO;
export const PluginBridge = crm.PluginBridge;
export default crm.worker;
