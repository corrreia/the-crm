import { Checkbox, Input, InputArea, Select, Switch } from "@cloudflare/kumo";
import type { Field, FileRef } from "../lib/types";
import { EntryPicker } from "./EntryPicker";
import { FileInput } from "./Files";
import { Fieldset } from "./Page";

/**
 * What an input holds while editing. Numbers, datetimes and JSON stay as the
 * text the user typed until save, so a half-typed value is never lost.
 */
export type FormValue = string | boolean | string[] | FileRef[] | null;

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

function isoToLocalInput(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function toFormValue(field: Field, value: unknown): FormValue {
	switch (field.type) {
		case "boolean":
			return value === true;
		case "multiSelect":
			return Array.isArray(value) ? value.map(String) : [];
		case "file":
			return Array.isArray(value) ? (value as FileRef[]) : [];
		case "reference":
			return typeof value === "string" && value ? value : null;
		case "number":
		case "money":
		case "integer":
			return typeof value === "number" ? String(value) : "";
		case "datetime":
			return typeof value === "string" && value ? isoToLocalInput(value) : "";
		case "json":
			return value === null || value === undefined ? "" : JSON.stringify(value, null, 2);
		default:
			return value === null || value === undefined ? "" : String(value);
	}
}

export type Parsed = { ok: true; value: unknown } | { ok: false; error: string };

/** Turns what the input holds into the API value; empty becomes null. */
export function fromFormValue(field: Field, v: FormValue): Parsed {
	switch (field.type) {
		case "boolean":
			return { ok: true, value: v === true };
		case "multiSelect":
		case "file":
			return { ok: true, value: Array.isArray(v) ? v : [] };
		case "reference":
			return { ok: true, value: v || null };
		case "number":
		case "money":
		case "integer": {
			const s = String(v ?? "").trim();
			if (!s) return { ok: true, value: null };
			const n = Number(s);
			if (!Number.isFinite(n)) return { ok: false, error: "Enter a number" };
			if (field.type === "integer" && !Number.isInteger(n)) return { ok: false, error: "Enter a whole number" };
			return { ok: true, value: n };
		}
		case "datetime": {
			const s = String(v ?? "").trim();
			if (!s) return { ok: true, value: null };
			const d = new Date(s);
			return Number.isNaN(d.getTime()) ? { ok: false, error: "Enter a date and time" } : { ok: true, value: d.toISOString() };
		}
		case "json": {
			const s = String(v ?? "").trim();
			if (!s) return { ok: true, value: null };
			try {
				return { ok: true, value: JSON.parse(s) };
			} catch {
				return { ok: false, error: "This isn't valid JSON" };
			}
		}
		default: {
			const s = String(v ?? "");
			return { ok: true, value: s.trim() === "" ? null : s };
		}
	}
}

export function sameFormValue(a: FormValue, b: FormValue): boolean {
	if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
	return (a ?? "") === (b ?? "");
}

const INPUT_TYPE: Partial<Record<Field["type"], string>> = {
	email: "email",
	phone: "tel",
	url: "url",
	number: "number",
	money: "number",
	integer: "number",
	date: "date",
	datetime: "datetime-local",
};

const NONE = "__none__";

export function FieldInput({
	field,
	value,
	onChange,
	onBusy,
	error,
	disabled,
}: {
	field: Field;
	value: FormValue;
	onChange: (v: FormValue) => void;
	/** While true, the value is not all there yet: a file is uploading. */
	onBusy?: (busy: boolean) => void;
	error?: string;
	disabled?: boolean;
}) {
	const description = field.description ?? undefined;
	const numeric = field.type === "number" || field.type === "money" || field.type === "integer";
	const common = { label: field.label, description, error, required: field.required, disabled };

	switch (field.type) {
		case "longText":
		case "json":
			return (
				<InputArea
					{...common}
					value={String(value ?? "")}
					onValueChange={(v) => onChange(v)}
					autoResize
					minRows={field.type === "json" ? 4 : 3}
					maxRows={14}
					variant={error ? "error" : "default"}
					className={field.type === "json" ? "font-mono text-sm" : undefined}
					spellCheck={field.type !== "json"}
				/>
			);
		case "boolean":
			return (
				<div className="flex flex-col gap-1">
					<Switch label={field.label} checked={value === true} onCheckedChange={(c) => onChange(c)} disabled={disabled} />
					{description && <p className="text-xs text-kumo-subtle">{description}</p>}
					{error && <p className="text-xs text-kumo-danger">{error}</p>}
				</div>
			);
		case "select": {
			const options = field.options ?? [];
			return (
				<Select
					{...common}
					hideLabel={false}
					className="w-full"
					value={value ? String(value) : field.required ? null : NONE}
					onValueChange={(v) => onChange(v === NONE || v == null ? null : String(v))}
					items={[...(field.required ? [] : [{ value: NONE, label: "—" }]), ...options.map((o) => ({ value: o, label: o }))]}
					placeholder="Choose…"
				/>
			);
		}
		case "multiSelect": {
			const selected = new Set(Array.isArray(value) ? (value as string[]) : []);
			return (
				<Fieldset label={field.label} description={description} error={error}>
						{(field.options ?? []).map((o) => (
							<Checkbox
								key={o}
								label={o}
								checked={selected.has(o)}
								disabled={disabled}
								onCheckedChange={(c) => {
									const next = new Set(selected);
									if (c) next.add(o);
									else next.delete(o);
									onChange((field.options ?? []).filter((x) => next.has(x)));
								}}
							/>
						))}
				</Fieldset>
			);
		}
		case "file":
			return <FileInput field={field} value={Array.isArray(value) ? (value as FileRef[]) : []} onChange={onChange} onBusy={onBusy} error={error} disabled={disabled} />;
		case "reference":
			return (
				<EntryPicker
					collection={field.target ?? ""}
					value={typeof value === "string" ? value : null}
					onChange={(id) => onChange(id)}
					label={field.label}
					description={description}
					error={error}
					required={field.required}
					disabled={disabled}
				/>
			);
		default:
			return (
				<Input
					{...common}
					type={INPUT_TYPE[field.type] ?? "text"}
					value={String(value ?? "")}
					onChange={(e) => onChange(e.target.value)}
					variant={error ? "error" : "default"}
					step={field.type === "integer" ? 1 : numeric ? "any" : undefined}
					min={numeric ? (field.min ?? undefined) : undefined}
					max={numeric ? (field.max ?? undefined) : undefined}
					maxLength={field.type === "text" && field.max ? field.max : undefined}
					inputMode={field.type === "integer" ? "numeric" : numeric ? "decimal" : undefined}
					autoComplete="off"
				/>
			);
	}
}
