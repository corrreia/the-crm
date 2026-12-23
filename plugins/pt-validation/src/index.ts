import type { SandboxedPlugin } from "@the-crm/core/plugin";

/** A NIF is 9 digits; the last is a mod-11 check of the other eight. */
function validNif(nif: string): boolean {
	if (!/^[1-35689]\d{8}$/.test(nif) && !/^(45|7\d)\d{7}$/.test(nif)) return false;
	let sum = 0;
	for (let i = 0; i < 8; i++) sum += Number(nif[i]) * (9 - i);
	const check = 11 - (sum % 11);
	return (check >= 10 ? 0 : check) === Number(nif[8]);
}

function changed(data: Record<string, unknown>, previous: Record<string, unknown> | undefined, field: string): data is Record<string, unknown> {
	return typeof data[field] === "string" && data[field] !== "" && data[field] !== previous?.[field];
}

export default {
	hooks: {
		async "entry:beforeSave"(event, ctx) {
			if (event.collection !== "customers" && event.collection !== "contacts") return;
			const previous = event.previous?.data;
			const country = String({ ...previous, ...event.data }.country ?? "PT").toUpperCase();
			if (country && country !== "PT") return;
			const out = { ...event.data };

			// Only what is being changed: older records keep saving even if they were typed in wrong.
			if (event.collection === "customers" && changed(event.data, previous, "tax_id")) {
				const nif = String(event.data.tax_id).replace(/\s/g, "").replace(/^PT/i, "");
				if (/^\d{9}$/.test(nif) && !validNif(nif) && (await ctx.settings.get("strictNif")) !== false) {
					return { cancel: true, reason: `${String(event.data.tax_id)} is not a valid NIF: the check digit does not match` };
				}
				if (/^\d{9}$/.test(nif)) out.tax_id = nif;
			}
			if (event.collection === "customers" && changed(event.data, previous, "postal_code")) {
				const digits = String(event.data.postal_code).replace(/\D/g, "");
				if (digits.length !== 7) return { cancel: true, reason: "A Portuguese postal code has 7 digits: 1000-001" };
				out.postal_code = `${digits.slice(0, 4)}-${digits.slice(4)}`;
			}
			if (changed(event.data, previous, "phone")) {
				const n = String(event.data.phone).replace(/[\s.()-]/g, "").replace(/^(\+|00)351/, "");
				if (/^[239]\d{8}$/.test(n)) out.phone = `+351 ${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`;
			}
			return out;
		},
	},
} satisfies SandboxedPlugin;
