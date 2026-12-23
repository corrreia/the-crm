import { Badge, Banner, Button, Input, InputArea, Select, SensitiveInput, Switch } from "@cloudflare/kumo";
import { WarningIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { useBreadcrumbs } from "../../components/Breadcrumbs";
import { ErrorState, Page, PageHeader, Section, SkeletonRows } from "../../components/Page";
import { useToast } from "../../components/toast";
import { ApiError, api } from "../../lib/api";
import type { Plugin, PluginSettings as Data, SettingField } from "../../lib/types";

function initial(data: Data): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, field] of Object.entries(data.fields)) {
		if (field.type === "secret") out[key] = "";
		else out[key] = data.values[key] ?? ("default" in field ? field.default : undefined) ?? (field.type === "boolean" ? false : "");
	}
	return out;
}

function SettingInput({
	field,
	value,
	onChange,
	secretSet,
	error,
}: {
	field: SettingField;
	value: unknown;
	onChange: (v: unknown) => void;
	secretSet: boolean;
	error?: string;
}) {
	const description = field.description;
	switch (field.type) {
		case "boolean":
			return (
				<div className="flex flex-col gap-1">
					<Switch label={field.label} checked={value === true} onCheckedChange={onChange} />
					{description && <p className="text-xs text-kumo-subtle">{description}</p>}
				</div>
			);
		case "select":
			return (
				<Select label={field.label} hideLabel={false}
					className="w-full" description={description} error={error} value={String(value ?? "")} onValueChange={(v) => onChange(v)} items={field.options} />
			);
		case "secret":
			return (
				<div className="flex flex-col gap-1.5">
					<SensitiveInput
						label={
							<span className="inline-flex items-center gap-2">
								{field.label}
								{secretSet && <Badge variant="secondary">Set</Badge>}
							</span>
						}
						description={secretSet ? "Leave empty to keep the stored value." : description}
						value={String(value ?? "")}
						onValueChange={onChange}
						placeholder={secretSet ? "••••••••" : undefined}
						autoComplete="off"
						error={error}
					/>
				</div>
			);
		case "number":
			return (
				<Input
					label={field.label}
					description={description}
					error={error}
					type="number"
					min={field.min}
					max={field.max}
					value={value === undefined || value === null ? "" : String(value)}
					onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
				/>
			);
		default:
			return field.multiline ? (
				<InputArea label={field.label} description={description} error={error} value={String(value ?? "")} onValueChange={onChange} autoResize minRows={3} />
			) : (
				<Input label={field.label} description={description} error={error} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />
			);
	}
}

function SettingsForm({ pluginId, data }: { pluginId: string; data: Data }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [values, setValues] = useState(() => initial(data));
	useEffect(() => setValues(initial(data)), [data]);
	const save = useMutation({
		mutationFn: () => api<Data>(`/api/plugins/${encodeURIComponent(pluginId)}/settings`, { method: "PATCH", body: { values } }),
		onSuccess: (d) => {
			queryClient.setQueryData(["plugin-settings", pluginId], d);
			toast.success("Settings saved");
		},
	});
	const fieldErrors = save.error instanceof ApiError ? save.error.fieldErrors : {};
	const submit = (e: FormEvent) => {
		e.preventDefault();
		save.mutate();
	};
	return (
		<form onSubmit={submit} className="flex flex-col gap-6">
			{save.error && !Object.keys(fieldErrors).length && <Banner variant="error" icon={<WarningIcon />} description={save.error.message} />}
			<Section>
				<div className="flex flex-col gap-5">
					{Object.entries(data.fields).map(([key, field]) => (
						<SettingInput
							key={key}
							field={field}
							value={values[key]}
							onChange={(v) => setValues((s) => ({ ...s, [key]: v }))}
							secretSet={!!data.secretsSet[key]}
							error={fieldErrors[key]}
						/>
					))}
				</div>
			</Section>
			<div className="flex justify-end">
				<Button type="submit" variant="primary" loading={save.isPending}>
					Save
				</Button>
			</div>
		</form>
	);
}

export function PluginSettingsPage() {
	const { id = "" } = useParams({ strict: false }) as { id?: string };
	const plugins = useQuery({ queryKey: ["plugins"], queryFn: () => api<{ installed: Plugin[] }>("/api/plugins") });
	const settings = useQuery({
		queryKey: ["plugin-settings", id],
		queryFn: () => api<Data>(`/api/plugins/${encodeURIComponent(id)}/settings`),
		enabled: !!id,
	});
	const plugin = plugins.data?.installed.find((p) => p.id === id);
	useBreadcrumbs([
		{ label: "Settings", href: "/settings/general" },
		{ label: "Plugins", href: "/settings/plugins" },
		{ label: plugin?.name ?? (plugins.isLoading ? undefined : id) },
	]);
	return (
		<Page width="narrow">
			<PageHeader
				title={plugin?.name ?? id}
				description={plugin?.description ?? undefined}
			/>
			{settings.error ? (
				<ErrorState error={settings.error} onRetry={() => settings.refetch()} />
			) : !settings.data ? (
				<SkeletonRows />
			) : Object.keys(settings.data.fields).length === 0 ? (
				<p className="text-sm text-kumo-subtle">This plugin has no settings.</p>
			) : (
				<SettingsForm pluginId={id} data={settings.data} />
			)}
		</Page>
	);
}
