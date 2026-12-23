// Give a seeded workspace a telecom operator's data, through the API so the
// telecom plugins' hooks run: services (mobile lines, fiber, TV, fixed voice),
// portability requests, loyalty periods on contracts, and network outages.
// Needs the telco-lines, number-portability, loyalty-period and
// network-outages plugins installed.
//
//   node scripts/seed-telecom.mjs --url http://localhost:8787 --token crm_… --customers 300
import { fakerPT_PT as faker } from "@faker-js/faker";
import http from "node:http";
import https from "node:https";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
	options: {
		url: { type: "string" },
		token: { type: "string" },
		customers: { type: "string", default: "300" },
		concurrency: { type: "string", default: "4" },
		seed: { type: "string", default: "7" },
		// Customers to include first, by id, comma-separated.
		include: { type: "string", default: "" },
	},
});
if (!args.url || !args.token) {
	console.error("Usage: node scripts/seed-telecom.mjs --url http://localhost:8787 --token crm_… [--customers 300]");
	process.exit(1);
}

const base = new URL(args.url);
const client = base.protocol === "https:" ? https : http;
const agent = new client.Agent({ keepAlive: true, maxSockets: Number(args.concurrency) * 2 });
faker.seed(Number(args.seed));

function api(method, path, body) {
	const payload = body === undefined ? undefined : JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const req = client.request(
			{
				host: base.hostname,
				port: base.port || (base.protocol === "https:" ? 443 : 80),
				method,
				path: `/api${path}`,
				agent,
				headers: {
					host: base.host,
					authorization: `Bearer ${args.token}`,
					...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
				},
			},
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					let json;
					try {
						json = JSON.parse(text);
					} catch {
						return reject(new Error(`${method} ${path}: ${res.statusCode} ${text.slice(0, 200)}`));
					}
					if (!json.success) return reject(new Error(`${method} ${path}: ${res.statusCode} ${JSON.stringify(json.error).slice(0, 500)}`));
					resolve(json.data);
				});
			},
		);
		req.on("error", reject);
		if (payload) req.write(payload);
		req.end();
	});
}

const MOBILE = [
	["Unlimited 10GB", 15.99, 10],
	["Unlimited 30GB", 22.99, 30],
	["Unlimited 100GB", 29.99, 100],
	["Prepaid Top-up", 0, 5],
];
const BUSINESS = [
	["Business 20GB", 14.9, 20],
	["Business 50GB", 19.9, 50],
	["Business Unlimited", 34.9, 999],
];
const FIBER = [
	["Fiber 500 Mbps", 29.99],
	["Fiber 1 Gbps", 39.99],
	["Fiber 10 Gbps", 59.99],
];
const DONORS = ["NOS", "Vodafone", "Vodafone", "NOS", "DIGI", "DIGI", "NOWO", "Lycamobile"];

function mobileNumber() {
	return faker.helpers.arrayElement(["91", "92", "93", "96"]) + faker.string.numeric(7);
}

/** 89 (telecom) + 351 (Portugal) + issuer and serial, then a Luhn check digit. */
function iccid() {
	const body = `8935106${faker.string.numeric(11)}`;
	let sum = 0;
	for (let i = 0; i < body.length; i++) {
		let d = Number(body[body.length - 1 - i]);
		if (i % 2 === 0) {
			d *= 2;
			if (d > 9) d -= 9;
		}
		sum += d;
	}
	return body + String((10 - (sum % 10)) % 10);
}

function lineState() {
	return faker.helpers.weightedArrayElement([
		{ value: "active", weight: 90 },
		{ value: "suspended", weight: 4 },
		{ value: "pending", weight: 3 },
		{ value: "terminated", weight: 3 },
	]);
}

function servicesFor(customer) {
	const company = customer.data.kind === "company";
	const address = [customer.data.address, customer.data.postal_code, customer.data.city].filter(Boolean).join(", ");
	const out = [];
	const mobiles = company ? faker.number.int({ min: 2, max: 8 }) : faker.helpers.weightedArrayElement([{ value: 0, weight: 2 }, { value: 1, weight: 5 }, { value: 2, weight: 2 }, { value: 3, weight: 1 }]);
	for (let i = 0; i < mobiles; i++) {
		const [tariff, fee, gb] = faker.helpers.arrayElement(company ? BUSINESS : MOBILE);
		const state = lineState();
		out.push({
			number: mobileNumber(),
			kind: "mobile",
			state,
			tariff,
			monthly_fee: fee,
			data_gb: gb,
			iccid: iccid(),
			activated_at: state === "pending" ? null : faker.date.past({ years: 6 }).toISOString().slice(0, 10),
			suspended_reason: state === "suspended" ? faker.helpers.weightedArrayElement([{ value: "non_payment", weight: 6 }, { value: "lost_or_stolen", weight: 3 }, { value: "fraud", weight: 1 }]) : null,
		});
	}
	if (faker.datatype.boolean({ probability: company ? 0.8 : 0.6 })) {
		const [tariff, fee] = faker.helpers.arrayElement(FIBER);
		const since = faker.date.past({ years: 5 }).toISOString().slice(0, 10);
		const access = faker.string.alphanumeric({ length: 10, casing: "upper" });
		out.push({ number: `FTTH-${access}`, kind: "fiber", state: "active", tariff, monthly_fee: fee, installation_address: address, activated_at: since });
		if (!company && faker.datatype.boolean({ probability: 0.7 })) {
			out.push({ number: `IPTV-${access}`, kind: "tv", state: "active", tariff: faker.helpers.arrayElement(["TV 120 channels", "TV 150 channels + Sport"]), monthly_fee: faker.helpers.arrayElement([12, 24.5]), installation_address: address, activated_at: since });
		}
		if (faker.datatype.boolean({ probability: company ? 0.9 : 0.5 })) {
			out.push({ number: `2${faker.string.numeric(8)}`, kind: "fixed_voice", state: "active", tariff: "Unlimited national calls", monthly_fee: company ? 9.9 : 5, installation_address: address, activated_at: since });
		}
	}
	return out;
}

async function seedCustomer(customer, stats) {
	for (const data of servicesFor(customer)) {
		await api("POST", "/entries/services", { data, customerId: customer.id });
		stats.services++;
	}
	if (faker.datatype.boolean({ probability: 0.08 })) {
		const state = faker.helpers.arrayElement(["requested", "validated", "scheduled"]);
		const window = new Date(Date.now() + faker.number.int({ min: 1, max: 4 }) * 86_400_000);
		window.setUTCHours(6, 0, 0, 0);
		await api("POST", "/entries/port_requests", {
			customerId: customer.id,
			data: { number: mobileNumber(), kind: "mobile", donor: faker.helpers.arrayElement(DONORS), donor_account: faker.string.numeric(9), state, window_at: state === "scheduled" ? window.toISOString() : null },
		});
		stats.ports++;
	}
	const { items: contracts } = await api("GET", `/entries/contracts?customer=${customer.id}&limit=20`);
	for (const c of contracts) {
		if (c.data.state !== "active" || c.data.loyalty_months || !faker.datatype.boolean({ probability: 0.7 })) continue;
		const months = faker.helpers.arrayElement([12, 24, 24, 24]);
		// A loyalty period started some time ago, so some are about to end.
		const start = faker.date.past({ years: months / 12 }).toISOString().slice(0, 10);
		await api("PATCH", `/entries/contracts/${c.id}`, {
			data: { start_date: start, loyalty_months: months, benefits_value: faker.helpers.arrayElement([60, 120, 240, 360, 480]) },
		});
		stats.contracts++;
	}
}

const wanted = Number(args.customers);
const customers = [];
for (const id of args.include.split(",").filter(Boolean)) customers.push(await api("GET", `/entries/customers/${id}`));
let cursor;
while (customers.length < wanted) {
	const page = await api("GET", `/entries/customers?limit=100&sort=createdAt&order=asc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
	customers.push(...page.items.filter((c) => !customers.some((x) => x.id === c.id)));
	if (!page.nextCursor) break;
	cursor = page.nextCursor;
}
customers.length = Math.min(customers.length, wanted);

const stats = { customers: 0, services: 0, ports: 0, contracts: 0, outages: 0 };
const started = Date.now();
let next = 0;
await Promise.all(
	Array.from({ length: Number(args.concurrency) }, async () => {
		while (next < customers.length) {
			const customer = customers[next++];
			try {
				await seedCustomer(customer, stats);
			} catch (error) {
				console.error(`${customer.id}: ${error.message}`);
			}
			if (++stats.customers % 25 === 0) console.log(`${stats.customers}/${customers.length} customers, ${stats.services} services (${Math.round((Date.now() - started) / 1000)}s)`);
		}
	}),
);

// Outages where some of these customers live, so their pages show a warning.
const areas = [...new Set(customers.map((c) => String(c.data.postal_code ?? "").slice(0, 4)).filter((p) => /^\d{4}$/.test(p)))];
const outages = [
	{ title: "Fiber cut after roadworks", services: ["fiber", "tv", "fixed_voice"], hours: 6 },
	{ title: "Cell site down: power failure", services: ["mobile"], hours: 3 },
	{ title: "TV platform: channels freezing", services: ["tv"], hours: 2 },
];
for (const [i, o] of outages.entries()) {
	const prefixes = areas.slice(i * 3, i * 3 + 3);
	if (!prefixes.length) break;
	const city = customers.find((c) => String(c.data.postal_code ?? "").startsWith(prefixes[0]))?.data.city ?? "";
	await api("POST", "/entries/outages", {
		data: {
			title: o.title,
			state: "active",
			area: city,
			postal_prefixes: prefixes.join(", "),
			services: o.services,
			started_at: new Date(Date.now() - 45 * 60_000).toISOString(),
			eta: new Date(Date.now() + o.hours * 3_600_000).toISOString(),
			details: "Teams are on site. Customers calling about it can be told the expected fix time.",
		},
	});
	stats.outages++;
}
console.log(`Done in ${Math.round((Date.now() - started) / 1000)}s:`, stats);
