import { beforeEach, expect, it } from "vitest";
import { createChild, createCustomer, createWorkspace, type TestWorkspace } from "./helpers.js";

const DAY = 86_400_000;
let t: TestWorkspace;
let ana: any;

beforeEach(async () => {
	t = await createWorkspace();
	await t.api("POST", "/schema/collections", { slug: "documents", label: "Documents", labelSingular: "Document" });
	await t.api("POST", "/schema/collections/documents/fields", { slug: "name", label: "Name", type: "text" });
	await t.api("POST", "/schema/collections/documents/fields", { slug: "files", label: "Files", type: "file", searchable: true });
	ana = await createCustomer(t, { name: "Ana" });
});

async function upload(content = "hello", name = "contract.pdf", type = "application/pdf", token = t.token) {
	const res = await t.raw("POST", `/api/files?name=${encodeURIComponent(name)}`, {
		headers: { authorization: `Bearer ${token}`, "content-type": type, "content-length": String(Buffer.byteLength(content)) },
		body: content,
	});
	return { status: res.status, body: (await res.json()) as any };
}
const file = async (...args: Parameters<typeof upload>) => (await upload(...args)).body.data;
const download = (entry: any, id: string, query = "") => t.raw("GET", `/api/entries/${entry.collection}/${entry.id}/files/${id}${query}`, { headers: { authorization: `Bearer ${t.token}` } });
const stored = () => [...t.files.bytes.keys()].sort();
/** Let whatever is due be deleted. */
const sweep = () => t.rt.tick();
const patch = (entry: any, body: unknown) => t.api("PATCH", `/entries/${entry.collection}/${entry.id}`, body);

it("keeps a file with its entry, described by its upload and not by the caller", async () => {
	const f = await file("hello", "Contrato ação.pdf");
	expect(f).toMatchObject({ name: "Contrato ação.pdf", size: 5, type: "application/pdf" });
	const doc = await createChild(t, "documents", ana.id, { name: "Contract", files: [{ id: f.id, name: "other.exe", size: 1, type: "text/html" }] });
	expect(doc.data.files).toEqual([f]);
	expect((await t.api("GET", `/entries/documents/${doc.id}`)).body.data.data.files).toEqual([f]);
	expect((await t.api("GET", "/search?q=contrato")).body.data.items.map((i: any) => i.id)).toEqual([doc.id]);

	const res = await download(doc, f.id);
	expect(await res.text()).toBe("hello");
	expect(res.headers.get("content-disposition")).toBe(`attachment; filename="Contrato a__o.pdf"; filename*=UTF-8''Contrato%20a%C3%A7%C3%A3o.pdf`);
	t.clock.now += 30 * DAY;
	await sweep();
	expect(stored()).toEqual([f.id]);
});

it("shows only PDFs and images in the browser, and never lets a file run on the CRM's address", async () => {
	const page = await file("<script>alert(1)</script>", "x.html", "text/html");
	const svg = await file("<svg/>", "x.svg", "image/svg+xml");
	const pdf = await file("%PDF", "x.pdf");
	const doc = await createChild(t, "documents", ana.id, { files: [page.id, svg.id, pdf.id] });
	for (const f of [page, svg]) {
		const res = await download(doc, f.id, "?inline=1");
		expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
		expect(res.headers.get("content-security-policy")).toContain("sandbox");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
	}
	expect((await download(doc, pdf.id, "?inline=1")).headers.get("content-disposition")).toMatch(/^inline/);
});

it("deletes an upload no entry was saved with after a day", async () => {
	const f = await file();
	t.clock.now += DAY - 1000;
	await sweep();
	expect(stored()).toEqual([f.id]);
	expect(t.rt.nextWake()).toBeLessThanOrEqual(t.clock.now + 1000);
	t.clock.now += 1000;
	const late = await t.api("POST", "/entries/documents", { customerId: ana.id, data: { files: [f.id] } });
	expect(late.body.error.code).toBe("VALIDATION_ERROR");
	await sweep();
	expect(stored()).toEqual([]);
});

it("deletes files taken off an entry, and those of entries deleted for good but not of trashed ones", async () => {
	const [a, b] = [await file("a"), await file("b")];
	const doc = await createChild(t, "documents", ana.id, { files: [a.id, b.id] });
	const saved = await patch(doc, { data: { files: [b] } });
	expect(saved.body.data.data.files).toEqual([b]);
	expect((await download(doc, a.id)).status).toBe(404);
	await sweep();
	expect(stored()).toEqual([b.id]);

	await t.api("DELETE", `/entries/documents/${doc.id}`);
	await sweep();
	expect(stored()).toEqual([b.id]);
	expect((await download(doc, b.id)).status).toBe(404);
	await t.api("DELETE", `/entries/documents/${doc.id}?permanent=1`);
	await sweep();
	expect(stored()).toEqual([]);
});

it("deletes a customer's files with the customer", async () => {
	const rui = await createCustomer(t, { name: "Rui" });
	const [mine, theirs] = [await file("a"), await file("b")];
	await createChild(t, "documents", ana.id, { files: [mine.id] });
	await createChild(t, "documents", rui.id, { files: [theirs.id] });
	await t.api("DELETE", `/entries/customers/${ana.id}?permanent=1`);
	await sweep();
	expect(stored()).toEqual([theirs.id]);
});

it("follows an entry to another customer and back, whatever the old customer resends", async () => {
	const rui = await createCustomer(t, { name: "Rui" });
	const f = await file();
	const doc = await createChild(t, "documents", ana.id, { files: [f.id] });
	await patch(doc, { customerId: rui.id });
	await patch(doc, { customerId: ana.id });
	for (const id of [ana.id, rui.id]) t.rt.applyIndexOps(t.customers.runtime(id).pendingOps().ops);
	await t.api("DELETE", `/entries/customers/${rui.id}?permanent=1`);
	await sweep();
	expect(stored()).toEqual([f.id]);
	await t.api("DELETE", `/entries/customers/${ana.id}?permanent=1`);
	await sweep();
	expect(stored()).toEqual([]);
});

it("never shares a file between entries, or deletes it with one that was refused it", async () => {
	const f = await file();
	const doc = await createChild(t, "documents", ana.id, { files: [f.id] });
	const thief = await t.api("POST", "/entries/documents", { customerId: ana.id, data: { files: [f.id] } });
	expect(thief.body.error.code).toBe("VALIDATION_ERROR");
	expect((await patch(doc, { data: { files: [f.id, f.id] } })).status).toBe(400);
	await sweep();
	expect(stored()).toEqual([f.id]);
});

it("gives a file back when the save is refused, and keeps it when nobody knows", async () => {
	const f = await file();
	const doc = await createChild(t, "documents", ana.id, { name: "x" });
	const real = t.rt.customers;
	const failing = (error: () => unknown) => {
		(t.rt as any).customers = (id: string) => ({
			exec: async (r: any) => (r.op.op === "update" ? error() : real(id).exec(r)),
		});
	};
	failing(() => ({ error: { code: "CONFLICT", message: "Changed", status: 409 } }));
	expect((await patch(doc, { data: { files: [f.id] } })).status).toBe(409);
	failing(() => {
		throw new Error("connection lost");
	});
	expect((await patch(doc, { data: { files: [f.id] } })).status).toBe(500);
	(t.rt as any).customers = real;
	t.clock.now += 2 * DAY;
	await sweep();
	expect(stored()).toEqual([f.id]);
	expect((await patch(doc, { data: { files: [f.id] } })).status).toBe(200);
});

it("deletes the files of a deleted field or collection", async () => {
	await t.api("POST", "/schema/collections/documents/fields", { slug: "photos", label: "Photos", type: "file" });
	const [a, b] = [await file("a"), await file("b")];
	await createChild(t, "documents", ana.id, { files: [a.id], photos: [b.id] });
	await t.api("DELETE", "/schema/collections/documents/fields/photos");
	await sweep();
	expect(stored()).toEqual([a.id]);
	await t.api("DELETE", "/schema/collections/documents?force=1");
	await sweep();
	expect(stored()).toEqual([]);
});

it("tries again later when the storage does not answer", async () => {
	const f = await file();
	const real = t.files.delete;
	t.files.delete = async () => {
		throw new Error("R2 is down");
	};
	t.clock.now += 2 * DAY;
	await sweep();
	expect(t.rt.nextWake()).toBeGreaterThan(t.clock.now);
	t.files.delete = real;
	t.clock.now += 3_600_000;
	expect(stored()).toEqual([f.id]);
	await sweep();
	expect(stored()).toEqual([]);
});

it("refuses uploads from readers, too large, empty or cut short", async () => {
	const reader = (await t.api("POST", "/tokens", { name: "r", scopes: ["read"] })).body.data.token;
	expect((await upload("x", "x", "text/plain", reader)).status).toBe(403);
	expect((await upload("")).status).toBe(400);
	const send = (length: string | null) =>
		t.raw("POST", "/api/files?name=x", { headers: { authorization: `Bearer ${t.token}`, ...(length && { "content-length": length }) }, body: "hello" });
	expect((await send(null)).status).toBe(411);
	expect((await send(String(51 * 1024 * 1024))).status).toBe(413);
	expect((await send("50")).status).toBe(502);
	await sweep();
	expect(t.rt.db.all("SELECT id FROM _crm_files")).toEqual([]);
});

it("works for collections of the whole workspace, and refuses rules files can't follow", async () => {
	await t.api("POST", "/schema/collections", { slug: "manuals", label: "Manuals", labelSingular: "Manual", scope: "global" });
	const add = (extra: object) => t.api("POST", "/schema/collections/manuals/fields", { slug: "pdf", label: "PDF", type: "file", ...extra });
	for (const extra of [{ unique: true }, { indexed: true }, { defaultValue: ["x"] }]) expect((await add(extra)).status).toBe(400);
	await add({ required: true });
	expect((await t.api("PATCH", "/schema/collections/manuals", { titleField: "pdf" })).status).toBe(400);
	expect((await t.api("POST", "/entries/manuals", { data: { pdf: [] } })).status).toBe(400);
	const f = await file();
	const manual = (await t.api("POST", "/entries/manuals", { data: { pdf: [f.id] } })).body.data;
	expect(await (await download(manual, f.id)).text()).toBe("hello");
	await t.api("DELETE", `/entries/manuals/${manual.id}?permanent=1`);
	await sweep();
	expect(stored()).toEqual([]);
});
