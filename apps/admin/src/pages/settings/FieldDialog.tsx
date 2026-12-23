import { Banner, Button, Input, InputArea, Select, Switch } from "@cloudflare/kumo";
import { WarningIcon } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ModalFrame } from "../../components/Dialogs";
import { FieldInput, type FormValue, fromFormValue, toFormValue } from "../../components/FieldInput";
import { useToast } from "../../components/toast";
import { ApiError, api } from "../../lib/api";
import { useApp } from "../../lib/app";
import { slugify } from "../../lib/format";
import type { Collection, Field, FieldType } from "../../lib/types";

export const FIELD_TYPES: Array<{ value: FieldType; label: string; help: string }> = [
	{ value: "text", label: "Text", help: "A single line" },
	{ value: "longText", label: "Long text", help: "Paragraphs" },
	{ value: "email", label: "Email", help: "Checked to be an address" },
	{ value: "phone", label: "Phone", help: "A phone number" },
	{ value: "url", label: "Link", help: "A web address" },
	{ value: "number", label: "Number", help: "Decimals allowed, like a weight or a score" },
	{ value: "money", label: "Money", help: "An amount in the currency set in Settings" },
	{ value: "integer", label: "Whole number", help: "Counts, quantities" },
	{ value: "boolean", label: "Yes / no", help: "A switch" },
	{ value: "date", label: "Date", help: "A day, like a renewal date" },
	{ value: "datetime", label: "Date and time", help: "A moment" },
	{ value: "select", label: "Choice", help: "One of a list of options" },
	{ value: "multiSelect", label: "Multiple choice", help: "Any of a list of options" },
	{ value: "reference", label: "Link to entry", help: "Points at an entry of another collection, like a plan" },
	{ value: "file", label: "File", help: "PDFs, photos and other documents" },
	{ value: "json", label: "JSON", help: "Structured data for integrations" },
];

export const TYPE_LABEL = Object.fromEntries(FIELD_TYPES.map((t) => [t.value, t.label])) as Record<FieldType, string>;

interface Draft {
	slug: string;
	label: string;
	type: FieldType;
	required: boolean;
	unique: boolean;
	indexed: boolean;
	searchable: boolean;
	options: string;
	target: string;
	min: string;
	max: string;
	description: string;
	defaultValue: FormValue;
}

function draftFrom(field: Field | null): Draft {
	return {
		slug: field?.slug ?? "",
		label: field?.label ?? "",
		type: field?.type ?? "text",
		required: field?.required ?? false,
		unique: field?.unique ?? false,
		indexed: field?.indexed ?? false,
		searchable: field?.searchable ?? false,
		options: (field?.options ?? []).join("\n"),
		target: field?.target ?? "",
		min: field?.min == null ? "" : String(field.min),
		max: field?.max == null ? "" : String(field.max),
		description: field?.description ?? "",
		defaultValue: field ? toFormValue(field, field.defaultValue) : null,
	};
}

function draftField(d: Draft): Field {
	return {
		slug: d.slug,
		label: "Default value",
		type: d.type,
		required: false,
		unique: false,
		indexed: false,
		searchable: false,
		defaultValue: null,
		options: d.options.split("\n").map((s) => s.trim()).filter(Boolean),
		target: d.target || null,
		min: null,
		max: null,
		description: null,
		system: false,
		plugin: null,
		sortOrder: 0,
	};
}

const HAS_OPTIONS: FieldType[] = ["select", "multiSelect"];
const HAS_BOUNDS: FieldType[] = ["number", "money", "integer", "text", "longText"];
const TEXTUAL: FieldType[] = ["text", "longText", "email", "phone", "url"];

export function FieldDialog({
	collection,
	field,
	open,
	onOpenChange,
}: {
	collection: Collection;
	field: Field | null;
	open: boolean;
	onOpenChange: (o: boolean) => void;
}) {
	const app = useApp();
	const queryClient = useQueryClient();
	const toast = useToast();
	const editing = !!field;
	const [d, setD] = useState<Draft>(() => draftFrom(field));
	const [slugTouched, setSlugTouched] = useState(editing);
	const [errors, setErrors] = useState<Record<string, string>>({});
	const set = (patch: Partial<Draft>) => setD((s) => ({ ...s, ...patch }));

	const save = useMutation({
		mutationFn: () => {
			const local: Record<string, string> = {};
			const options = d.options.split("\n").map((s) => s.trim()).filter(Boolean);
			if (HAS_OPTIONS.includes(d.type) && !options.length) local.options = "Add at least one option";
			if (d.type === "reference" && !d.target) local.target = "Choose a collection";
			const parsedDefault = fromFormValue(draftField(d), d.defaultValue);
			if (!parsedDefault.ok) local.defaultValue = parsedDefault.error;
			const num = (s: string) => (s.trim() === "" ? null : Number(s));
			if (d.min && !Number.isFinite(Number(d.min))) local.min = "Enter a number";
			if (d.max && !Number.isFinite(Number(d.max))) local.max = "Enter a number";
			if (Object.keys(local).length) {
				throw new ApiError("VALIDATION_ERROR", "Fix the highlighted fields.", 400, { issues: Object.entries(local).map(([path, message]) => ({ path, message })) });
			}
			const raw = parsedDefault.ok ? parsedDefault.value : null;
			const defaultValue = Array.isArray(raw) && raw.length === 0 ? null : raw;
			const common = {
				label: d.label.trim(),
				required: d.required,
				unique: d.unique,
				indexed: d.indexed,
				searchable: d.searchable,
				defaultValue,
				options: HAS_OPTIONS.includes(d.type) ? options : null,
				min: HAS_BOUNDS.includes(d.type) ? num(d.min) : null,
				max: HAS_BOUNDS.includes(d.type) ? num(d.max) : null,
				description: d.description.trim() || null,
			};
			const base = `/api/schema/collections/${collection.slug}/fields`;
			if (editing) return api<Field>(`${base}/${field.slug}`, { method: "PATCH", body: common });
			return api<Field>(base, { method: "POST", body: { ...common, slug: d.slug, type: d.type, target: d.type === "reference" ? d.target : null } });
		},
		onMutate: () => setErrors({}),
		onSuccess: (f) => {
			void queryClient.invalidateQueries({ queryKey: ["app"] });
			void queryClient.invalidateQueries({ queryKey: ["entries", collection.slug] });
			toast.success(editing ? `Saved ${f.label}` : `Added ${f.label}`);
			onOpenChange(false);
		},
		onError: (err) => {
			if (err instanceof ApiError) setErrors(err.fieldErrors);
		},
	});

	const typeHelp = FIELD_TYPES.find((t) => t.value === d.type)?.help;
	const targets = app.collections.filter((c) => c.slug !== collection.slug && c.scope !== "child");

	return (
		<ModalFrame
			open={open}
			onOpenChange={onOpenChange}
			title={editing ? `Edit ${field.label}` : "Add a field"}
			description={editing ? `${TYPE_LABEL[field.type]} · a field's type can't change.` : `Every ${collection.labelSingular.toLowerCase()} gets this field.`}
			size="xl"
			onSubmit={() => save.mutate()}
			footer={
				<>
					<Button variant="secondary" onClick={() => onOpenChange(false)}>
						Cancel
					</Button>
					<Button type="submit" variant="primary" loading={save.isPending} disabled={!d.label.trim() || !d.slug}>
						{editing ? "Save" : "Add field"}
					</Button>
				</>
			}
		>
			{save.error && !Object.keys(errors).length && <Banner variant="error" icon={<WarningIcon />} description={save.error.message} />}
			<div className="grid grid-cols-1 gap-4 md:grid-cols-2">
				<Input
					label="Label"
					value={d.label}
					autoFocus
					error={errors.label}
					onChange={(e) => set({ label: e.target.value, ...(slugTouched ? {} : { slug: slugify(e.target.value) }) })}
				/>
				<Input
					label="Key"
					description="Used by the API. Can't change later."
					value={d.slug}
					disabled={editing}
					error={errors.slug}
					className="font-mono"
					onChange={(e) => {
						setSlugTouched(true);
						set({ slug: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "") });
					}}
				/>
				<Select
					label="Type"
					hideLabel={false}
					className="w-full"
					value={d.type}
					disabled={editing}
					description={typeHelp}
					onValueChange={(v) => v && set({ type: v as FieldType, defaultValue: null, ...(v === "file" && { unique: false, indexed: false }) })}
					items={FIELD_TYPES.filter((t) => t.value !== "file" || app.files.ready || d.type === "file").map((t) => ({ value: t.value, label: t.label }))}
				/>
				{d.type === "reference" && (
					<Select
						label="Links to"
						hideLabel={false}
					className="w-full"
						value={d.target || undefined}
						disabled={editing}
						placeholder="Choose a collection"
						error={errors.target}
						onValueChange={(v) => v && set({ target: String(v) })}
						items={targets.map((c) => ({ value: c.slug, label: c.label }))}
					/>
				)}
			</div>

			{HAS_OPTIONS.includes(d.type) && (
				<InputArea
					label="Options"
					description="One per line."
					value={d.options}
					onValueChange={(v) => set({ options: v })}
					autoResize
					minRows={3}
					maxRows={10}
					error={errors.options}
				/>
			)}

			{HAS_BOUNDS.includes(d.type) && (
				<div className="grid grid-cols-2 gap-4">
					<Input label={TEXTUAL.includes(d.type) ? "Min length" : "Minimum"} type="number" value={d.min} onChange={(e) => set({ min: e.target.value })} error={errors.min} />
					<Input label={TEXTUAL.includes(d.type) ? "Max length" : "Maximum"} type="number" value={d.max} onChange={(e) => set({ max: e.target.value })} error={errors.max} />
				</div>
			)}

			<Input label="Help text" description="Shown under the input." value={d.description} onChange={(e) => set({ description: e.target.value })} error={errors.description} />

			{d.type !== "reference" && d.type !== "file" && (
				<FieldInput field={draftField(d)} value={d.defaultValue} onChange={(v) => set({ defaultValue: v })} error={errors.defaultValue} />
			)}

			<div className="grid grid-cols-1 gap-3 rounded-lg bg-kumo-recessed p-4 sm:grid-cols-2">
				<Switch label="Required" checked={d.required} onCheckedChange={(c) => set({ required: c })} />
				{d.type !== "file" && <Switch label="Unique" checked={d.unique} onCheckedChange={(c) => set({ unique: c })} />}
				{d.type !== "file" && <Switch label="Filter and sort in lists" checked={d.indexed} onCheckedChange={(c) => set({ indexed: c })} />}
				<Switch label="Include in search" checked={d.searchable} onCheckedChange={(c) => set({ searchable: c })} />
			</div>
		</ModalFrame>
	);
}
