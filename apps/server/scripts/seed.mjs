// Fill a workspace with fake customers through POST /api/import: people and
// companies with contacts, contracts, subscriptions, invoices and notes.
//
//   node scripts/seed.mjs --url http://localhost:8787 --token crm_… --customers 100000
//
// Deterministic: batch n always generates the same customers, so a run that
// stops resumes where it left off (progress is kept in .seed-<host>.json).
import { fakerPT_PT as faker } from "@faker-js/faker";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
	options: {
		url: { type: "string" },
		token: { type: "string" },
		customers: { type: "string", default: "10000" },
		batch: { type: "string", default: "100" },
		concurrency: { type: "string", default: "4" },
		seed: { type: "string", default: "1" },
	},
});
if (!args.url || !args.token) {
	console.error("Usage: node scripts/seed.mjs --url http://localhost:8787 --token crm_… [--customers 100000] [--batch 100] [--concurrency 4]");
	process.exit(1);
}

const base = new URL(args.url);
const TOTAL = Number(args.customers);
const BATCH = Number(args.batch);
const CONCURRENCY = Number(args.concurrency);
const SEED = Number(args.seed);
const client = base.protocol === "https:" ? https : http;
const agent = new client.Agent({ keepAlive: true, maxSockets: CONCURRENCY * 2 });
const progressFile = new URL(`../.seed-${base.hostname.split(".")[0]}.json`, import.meta.url);

/** node:http, not fetch, to keep a fixed pool of connections. */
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

// ── Plans ──

const PLAN_SEEDS = [
	{ name: "Essencial", code: "essencial", billing_period: "monthly", amount: 9.9 },
	{ name: "Profissional", code: "pro", billing_period: "monthly", amount: 29 },
	{ name: "Profissional anual", code: "pro-anual", billing_period: "yearly", amount: 290 },
	{ name: "Empresa", code: "empresa", billing_period: "monthly", amount: 99 },
	{ name: "Empresa trimestral", code: "empresa-tri", billing_period: "quarterly", amount: 279 },
];

async function plans() {
	const existing = (await api("GET", "/entries/plans?limit=100")).items;
	const out = [];
	for (const seed of PLAN_SEEDS) {
		const found = existing.find((p) => p.data.code === seed.code);
		out.push(found ?? (await api("POST", "/entries/plans", { data: { ...seed, active: true } })));
	}
	return out;
}

// ── Fake data ──

const MONTHS = { monthly: 1, quarterly: 3, semiannual: 6, yearly: 12 };
const NOTE_SUBJECTS = {
	call: ["Chamada de acompanhamento", "Pedido de informação sobre a fatura", "Ligou a pedir desconto", "Chamada sobre a renovação", "Suporte: problema no acesso"],
	email: ["Envio de proposta", "Pedido de segunda via da fatura", "Confirmação de alteração de plano", "Lembrete de pagamento", "Boas-vindas"],
	meeting: ["Reunião de apresentação", "Reunião trimestral", "Revisão do contrato", "Demonstração do produto"],
	note: ["Prefere contacto por email", "Interessado no plano anual", "Cliente sensível ao preço", "Pediu para ligar no próximo mês", "Decisor é o diretor financeiro"],
};
const day = (date) => date.toISOString().slice(0, 10);
const addMonths = (date, n) => {
	const d = new Date(date);
	d.setUTCMonth(d.getUTCMonth() + n);
	return d;
};
const slugify = (s) =>
	s
		.normalize("NFD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "")
		.slice(0, 20) || "cliente";
const nif = (first) => `${first}${faker.string.numeric(8)}`;

function customer(index, planList) {
	const now = new Date("2026-12-19T00:00:00Z");
	const company = faker.datatype.boolean({ probability: 0.35 });
	const lifecycle = faker.helpers.weightedArrayElement([
		{ value: "active", weight: 70 },
		{ value: "lead", weight: 15 },
		{ value: "churned", weight: 15 },
	]);
	const country = faker.helpers.weightedArrayElement([
		{ value: "PT", weight: 88 },
		{ value: "ES", weight: 6 },
		{ value: "FR", weight: 3 },
		{ value: "BR", weight: 3 },
	]);
	const first = faker.person.firstName();
	const last = faker.person.lastName();
	const name = company ? faker.company.name() : `${first} ${last}`;
	const domain = company ? `${slugify(name)}.pt` : faker.helpers.arrayElement(["gmail.com", "hotmail.com", "sapo.pt", "outlook.pt", "icloud.com"]);
	const email = company ? `geral@${domain}` : `${slugify(first)}.${slugify(last)}${faker.number.int(99)}@${domain}`;
	const data = {
		name,
		kind: company ? "company" : "person",
		email,
		phone: `+351 9${faker.string.numeric(8)}`,
		lifecycle,
		address: faker.location.streetAddress(),
		postal_code: `${faker.string.numeric(4)}-${faker.string.numeric(3)}`,
		city: faker.location.city(),
		country,
		...(company || faker.datatype.boolean({ probability: 0.6 }) ? { tax_id: company ? `PT${nif(5)}` : nif(2) } : {}),
		...(company ? { billing_email: `faturacao@${domain}` } : {}),
	};
	const related = { contacts: [], contracts: [], subscriptions: [], invoices: [], notes: [] };

	if (company) {
		const count = faker.number.int({ min: 1, max: 4 });
		for (let i = 0; i < count; i++) {
			const f = faker.person.firstName();
			const l = faker.person.lastName();
			related.contacts.push({
				data: {
					name: `${f} ${l}`,
					email: `${slugify(f)}.${slugify(l)}@${domain}`,
					phone: `+351 9${faker.string.numeric(8)}`,
					role: faker.helpers.arrayElement(["Diretor financeiro", "CEO", "Responsável de compras", "Gestor de TI", "Contabilista", "Office manager"]),
					primary: i === 0,
				},
			});
		}
	}

	if (lifecycle !== "lead") {
		const subscriptions = faker.helpers.weightedArrayElement([
			{ value: 1, weight: 75 },
			{ value: 2, weight: 20 },
			{ value: 3, weight: 5 },
		]);
		for (let s = 0; s < subscriptions; s++) {
			const plan = company ? faker.helpers.arrayElement(planList) : faker.helpers.arrayElement(planList.slice(0, 3));
			const months = MONTHS[plan.data.billing_period];
			const started = faker.date.between({ from: "2023-01-01T00:00:00Z", to: "2026-11-30T00:00:00Z" });
			const quantity = company ? faker.number.int({ min: 1, max: 25 }) : 1;
			const amount = Math.round(plan.data.amount * quantity * 100) / 100;
			const cancelled = lifecycle === "churned" ? faker.date.between({ from: started, to: now }) : null;
			const end = cancelled ?? now;
			let periodStart = new Date(started);
			let periods = 0;
			while (addMonths(periodStart, months) <= end && periods < 200) {
				periodStart = addMonths(periodStart, months);
				periods++;
			}
			const state = cancelled
				? "cancelled"
				: faker.helpers.weightedArrayElement([
						{ value: "active", weight: 88 },
						{ value: "past_due", weight: 5 },
						{ value: "paused", weight: 3 },
						{ value: "trialing", weight: 4 },
					]);
			related.subscriptions.push({
				data: {
					name: plan.data.name,
					plan: plan.id,
					state,
					billing_period: plan.data.billing_period,
					current_period_start: day(periodStart),
					current_period_end: day(addMonths(periodStart, months)),
					quantity,
					amount,
					started_at: day(started),
					...(cancelled ? { cancelled_at: day(cancelled) } : {}),
				},
			});
			// The last few invoices of each subscription.
			const invoices = Math.min(periods + 1, faker.number.int({ min: 1, max: 6 }));
			for (let k = invoices - 1; k >= 0; k--) {
				const issued = addMonths(periodStart, -months * k);
				const due = new Date(issued.getTime() + 30 * 86_400_000);
				const subtotal = amount;
				const tax = Math.round(subtotal * 0.23 * 100) / 100;
				const late = due < now && faker.datatype.boolean({ probability: state === "past_due" && k === 0 ? 0.9 : 0.03 });
				const paid = !late && (due < now || faker.datatype.boolean({ probability: 0.5 }));
				related.invoices.push({
					data: {
						number: `FT ${issued.getUTCFullYear()}/${index}${s}${k}`,
						state: late ? "overdue" : paid ? "paid" : "issued",
						issued_at: day(issued),
						due_at: day(due),
						...(paid ? { paid_at: new Date(issued.getTime() + faker.number.int({ min: 0, max: 25 }) * 86_400_000).toISOString() } : {}),
						period_start: day(issued),
						period_end: day(addMonths(issued, months)),
						subtotal,
						tax,
						total: Math.round((subtotal + tax) * 100) / 100,
						external_id: `inv_${faker.string.alphanumeric(14)}`,
					},
				});
			}
		}
	}

	if (company && faker.datatype.boolean({ probability: 0.5 })) {
		const start = faker.date.between({ from: "2022-01-01T00:00:00Z", to: "2026-10-01T00:00:00Z" });
		const end = addMonths(start, faker.helpers.arrayElement([12, 24, 36]));
		related.contracts.push({
			data: {
				number: `CT-${start.getUTCFullYear()}-${String(index).padStart(7, "0")}`,
				state: end < now ? "expired" : lifecycle === "churned" ? "terminated" : "active",
				start_date: day(start),
				end_date: day(end),
				auto_renew: faker.datatype.boolean({ probability: 0.7 }),
				notice_days: faker.helpers.arrayElement([30, 60, 90]),
				value: faker.number.int({ min: 12, max: 600 }) * 100,
			},
		});
	}

	const notes = faker.helpers.weightedArrayElement([
		{ value: 0, weight: 35 },
		{ value: 1, weight: 35 },
		{ value: 2, weight: 20 },
		{ value: 3, weight: 10 },
	]);
	for (let n = 0; n < notes; n++) {
		const kind = faker.helpers.arrayElement(["call", "email", "meeting", "note"]);
		related.notes.push({
			data: {
				subject: faker.helpers.arrayElement(NOTE_SUBJECTS[kind]),
				kind,
				occurred_at: faker.date.between({ from: "2025-01-01T00:00:00Z", to: now }).toISOString(),
				body: faker.helpers.arrayElement([
					"Ficou de rever a proposta com a equipa e responder até ao fim da semana.",
					"Sem problemas a reportar. Satisfeito com o serviço.",
					"Pediu detalhe das faturas dos últimos três meses.",
					"Quer saber se há desconto para pagamento anual.",
					"Voltar a contactar depois das férias.",
				]),
			},
		});
	}

	for (const key of Object.keys(related)) if (!related[key].length) delete related[key];
	return { data, related };
}

// ── Run ──

const done = existsSync(progressFile) ? JSON.parse(readFileSync(progressFile, "utf8")) : { batches: [] };
const finished = new Set(done.batches);
const totalBatches = Math.ceil(TOTAL / BATCH);
const planList = await plans();
console.log(`${planList.length} plans. ${finished.size} of ${totalBatches} batches already in. Importing…`);

let next = 0;
let customersIn = 0;
let entriesIn = 0;
const started = Date.now();
const save = () => writeFileSync(progressFile, JSON.stringify({ batches: [...finished] }));

async function worker() {
	for (;;) {
		const n = next++;
		if (n >= totalBatches) return;
		if (finished.has(n)) continue;
		faker.seed(SEED * 1_000_003 + n);
		const count = Math.min(BATCH, TOTAL - n * BATCH);
		const customers = Array.from({ length: count }, (_, i) => customer(n * BATCH + i, planList));
		for (let attempt = 1; ; attempt++) {
			try {
				const result = await api("POST", "/import", { customers });
				customersIn += result.customers;
				entriesIn += result.entries;
				break;
			} catch (error) {
				if (attempt >= 5) throw error;
				console.warn(`batch ${n}: ${error.message}; retrying`);
				await new Promise((r) => setTimeout(r, 1000 * attempt));
			}
		}
		finished.add(n);
		save();
	}
}

const timer = setInterval(() => {
	const seconds = (Date.now() - started) / 1000;
	const rate = customersIn / seconds;
	const left = TOTAL - finished.size * BATCH;
	console.log(
		`${(finished.size * BATCH).toLocaleString("pt-PT")} / ${TOTAL.toLocaleString("pt-PT")} customers · ${entriesIn.toLocaleString("pt-PT")} entries this run · ${rate.toFixed(0)} customers/s · ~${rate ? Math.round(left / rate / 60) : "?"} min left`,
	);
}, 10_000);

try {
	await Promise.all(Array.from({ length: CONCURRENCY }, worker));
} finally {
	clearInterval(timer);
	save();
	agent.destroy();
}
console.log(`Done: ${customersIn.toLocaleString("pt-PT")} customers and ${entriesIn.toLocaleString("pt-PT")} entries in ${Math.round((Date.now() - started) / 1000)} s.`);
