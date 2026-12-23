import type { CollectionScope, FieldType } from "./types.js";

export interface SeedField {
	slug: string;
	label: string;
	type: FieldType;
	required?: boolean;
	unique?: boolean;
	searchable?: boolean;
	indexed?: boolean;
	defaultValue?: unknown;
	options?: string[];
	target?: string;
	min?: number;
	max?: number;
	description?: string;
}

export interface SeedCollection {
	slug: string;
	label: string;
	labelSingular: string;
	description?: string;
	icon?: string;
	scope: CollectionScope;
	titleField?: string;
	listColumns?: string[];
	group?: string;
	fields: SeedField[];
}

const BILLING_PERIODS = ["monthly", "quarterly", "semiannual", "yearly", "custom"];

// Amounts are in the workspace's currency (Settings), so no entry carries its own.
const money = (slug: string, label: string): SeedField => ({ slug, label, type: "money", indexed: true, min: 0 });

const COLLECTIONS: SeedCollection[] = [
	{
		slug: "customers",
		label: "Customers",
		labelSingular: "Customer",
		description: "People and companies you sell to. Each customer keeps its data in its own database.",
		icon: "Users",
		scope: "customer",
		titleField: "name",
		listColumns: ["kind", "email", "lifecycle"],
		fields: [
			{ slug: "name", label: "Name", type: "text", required: true, searchable: true },
			{
				slug: "kind",
				label: "Kind",
				type: "select",
				required: true,
				indexed: true,
				defaultValue: "person",
				options: ["person", "company"],
			},
			{ slug: "email", label: "Email", type: "email", searchable: true, indexed: true, max: 320 },
			{ slug: "phone", label: "Phone", type: "phone", searchable: true, max: 50 },
			{ slug: "tax_id", label: "Tax ID", type: "text", searchable: true, indexed: true, max: 50 },
			{
				slug: "lifecycle",
				label: "Lifecycle",
				type: "select",
				indexed: true,
				defaultValue: "active",
				options: ["lead", "active", "churned"],
			},
			{ slug: "billing_email", label: "Billing email", type: "email", max: 320 },
			{ slug: "address", label: "Address", type: "text", max: 500 },
			{ slug: "postal_code", label: "Postal code", type: "text", max: 20 },
			{ slug: "city", label: "City", type: "text", indexed: true },
			{ slug: "country", label: "Country", type: "text", indexed: true, max: 2 },
		],
	},
	{
		slug: "contacts",
		label: "Contacts",
		labelSingular: "Contact",
		description: "People at a company customer.",
		icon: "AddressBook",
		scope: "child",
		titleField: "name",
		listColumns: ["email", "role"],
		fields: [
			{ slug: "name", label: "Name", type: "text", required: true, searchable: true },
			{ slug: "email", label: "Email", type: "email", searchable: true, indexed: true },
			{ slug: "phone", label: "Phone", type: "phone", searchable: true },
			{ slug: "role", label: "Role", type: "text" },
			{ slug: "primary", label: "Primary contact", type: "boolean", defaultValue: false },
		],
	},
	{
		slug: "contracts",
		label: "Contracts",
		labelSingular: "Contract",
		icon: "FileText",
		scope: "child",
		titleField: "number",
		listColumns: ["state", "start_date", "end_date", "value"],
		group: "Billing",
		fields: [
			{ slug: "number", label: "Number", type: "text", required: true, searchable: true },
			{
				slug: "state",
				label: "State",
				type: "select",
				required: true,
				indexed: true,
				defaultValue: "active",
				options: ["pending", "active", "expired", "terminated"],
			},
			{ slug: "start_date", label: "Start date", type: "date", indexed: true },
			{ slug: "end_date", label: "End date", type: "date", indexed: true },
			{ slug: "auto_renew", label: "Renews automatically", type: "boolean", defaultValue: true },
			{ slug: "notice_days", label: "Notice period (days)", type: "integer", min: 0 },
			money("value", "Value"),
			{ slug: "terms", label: "Terms", type: "longText" },
		],
	},
	{
		slug: "subscriptions",
		label: "Subscriptions",
		labelSingular: "Subscription",
		icon: "ArrowsClockwise",
		scope: "child",
		titleField: "name",
		listColumns: ["state", "billing_period", "amount", "current_period_end"],
		group: "Billing",
		fields: [
			{ slug: "name", label: "Name", type: "text", required: true, searchable: true },
			{ slug: "plan", label: "Plan", type: "reference", indexed: true, target: "plans" },
			{
				slug: "state",
				label: "State",
				type: "select",
				required: true,
				indexed: true,
				defaultValue: "active",
				options: ["trialing", "active", "past_due", "paused", "cancelled"],
			},
			{
				slug: "billing_period",
				label: "Billing period",
				type: "select",
				required: true,
				indexed: true,
				defaultValue: "monthly",
				options: BILLING_PERIODS,
			},
			{ slug: "interval_months", label: "Months per period (custom)", type: "integer", min: 1, max: 120 },
			{ slug: "current_period_start", label: "Current period start", type: "date", indexed: true },
			{ slug: "current_period_end", label: "Current period end", type: "date", indexed: true },
			{ slug: "quantity", label: "Quantity", type: "integer", defaultValue: 1, min: 0 },
			money("amount", "Amount per period"),
			{ slug: "started_at", label: "Started", type: "date" },
			{ slug: "cancelled_at", label: "Cancelled", type: "date" },
		],
	},
	{
		slug: "invoices",
		label: "Invoices",
		labelSingular: "Invoice",
		description: "A record of invoices issued elsewhere. the-crm does not charge.",
		icon: "Receipt",
		scope: "child",
		titleField: "number",
		listColumns: ["state", "issued_at", "due_at", "total"],
		group: "Billing",
		fields: [
			{ slug: "number", label: "Number", type: "text", required: true, searchable: true },
			{
				slug: "state",
				label: "State",
				type: "select",
				required: true,
				indexed: true,
				defaultValue: "issued",
				options: ["issued", "paid", "overdue", "void"],
			},
			{ slug: "issued_at", label: "Issued", type: "date", indexed: true },
			{ slug: "due_at", label: "Due", type: "date", indexed: true },
			{ slug: "paid_at", label: "Paid", type: "datetime" },
			{ slug: "period_start", label: "Period start", type: "date" },
			{ slug: "period_end", label: "Period end", type: "date" },
			money("subtotal", "Subtotal"),
			money("tax", "Tax"),
			money("total", "Total"),
			{ slug: "external_id", label: "External ID", type: "text", indexed: true },
			{ slug: "external_url", label: "External link", type: "url" },
		],
	},
	{
		slug: "notes",
		label: "Notes",
		labelSingular: "Note",
		description: "Calls, emails, meetings and notes on a customer.",
		icon: "Notepad",
		scope: "child",
		titleField: "subject",
		listColumns: ["kind", "occurred_at"],
		fields: [
			{ slug: "subject", label: "Subject", type: "text", required: true, searchable: true },
			{
				slug: "kind",
				label: "Kind",
				type: "select",
				indexed: true,
				defaultValue: "note",
				options: ["note", "call", "email", "meeting"],
			},
			{ slug: "occurred_at", label: "When", type: "datetime", indexed: true },
			{ slug: "body", label: "Body", type: "longText", searchable: true },
		],
	},
	{
		slug: "plans",
		label: "Plans",
		labelSingular: "Plan",
		description: "The catalogue subscriptions refer to.",
		icon: "Tag",
		scope: "global",
		titleField: "name",
		listColumns: ["billing_period", "amount", "active"],
		group: "Billing",
		fields: [
			{ slug: "name", label: "Name", type: "text", required: true, searchable: true },
			{ slug: "code", label: "Code", type: "text", unique: true, indexed: true },
			{
				slug: "billing_period",
				label: "Billing period",
				type: "select",
				defaultValue: "monthly",
				options: BILLING_PERIODS,
			},
			money("amount", "Amount per period"),
			{ slug: "active", label: "Active", type: "boolean", defaultValue: true },
			{ slug: "description", label: "Description", type: "longText" },
		],
	},
];

/**
 * What a new workspace starts with. Every template begins with customers;
 * fields and collections are the workspace's to change afterwards, and only
 * the customer's name is built in. A deployment can add its own templates,
 * which name the catalog plugins they install.
 */
export interface WorkspaceTemplate {
	id: string;
	label: string;
	description: string;
	collections: SeedCollection[];
	/** Catalog plugins installed with the template. */
	plugins?: string[];
}

const pick = (...slugs: string[]): SeedCollection[] => slugs.map((slug) => COLLECTIONS.find((c) => c.slug === slug)!);

export const TEMPLATES: WorkspaceTemplate[] = [
	{
		id: "essentials",
		label: "Essentials",
		description: "Customers, their contacts and notes. Add the records your business keeps.",
		collections: pick("customers", "contacts", "notes"),
	},
	{
		id: "billing",
		label: "Subscriptions and billing",
		description: "Essentials plus plans, contracts, subscriptions and invoices, for businesses that bill customers over time.",
		collections: pick("customers", "contacts", "contracts", "subscriptions", "invoices", "notes", "plans"),
	},
];

export const DEFAULT_TEMPLATE = "essentials";
