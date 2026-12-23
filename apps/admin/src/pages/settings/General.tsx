import { Banner, Button, Combobox, Input, Select } from "@cloudflare/kumo";
import { WarningIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { ErrorState, Page, PageHeader, Section, SkeletonRows } from "../../components/Page";
import { useToast } from "../../components/toast";
import { ApiError, api } from "../../lib/api";
import type { Settings } from "../../lib/types";

const DATE_FORMATS = ["YYYY-MM-DD", "DD/MM/YYYY", "MM/DD/YYYY", "DD.MM.YYYY", "DD-MM-YYYY"];

function timeZones(): string[] {
	try {
		return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
	} catch {
		return ["UTC", "Europe/Lisbon", "Europe/London", "America/New_York"];
	}
}

const sample = "2026-03-09";

function SettingsForm({ settings }: { settings: Settings }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [form, setForm] = useState(settings);
	const [errors, setErrors] = useState<Record<string, string>>({});
	useEffect(() => setForm(settings), [settings]);
	const zones = timeZones();
	const dirty = JSON.stringify(form) !== JSON.stringify(settings);

	const save = useMutation({
		mutationFn: () => api<Settings>("/api/settings", { method: "PATCH", body: form }),
		onSuccess: (s) => {
			queryClient.setQueryData(["settings"], s);
			void queryClient.invalidateQueries({ queryKey: ["app"] });
			setErrors({});
			toast.success("Settings saved");
		},
		onError: (err) => {
			if (err instanceof ApiError) setErrors(err.fieldErrors);
		},
	});

	const submit = (e: FormEvent) => {
		e.preventDefault();
		save.mutate();
	};

	return (
		<form onSubmit={submit} className="flex flex-col gap-6">
			{save.error && !Object.keys(errors).length && <Banner variant="error" icon={<WarningIcon />} description={save.error.message} />}
			<Section title="Workspace" description="Shown in the sidebar and on the dashboard.">
				<Input label="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} error={errors.name} required />
			</Section>
			<Section title="Regional" description="How dates, times and money are shown to everyone in this workspace.">
				<div className="grid grid-cols-1 items-start gap-5 md:grid-cols-2">
					<Combobox
						items={zones}
						value={form.timezone}
						onValueChange={(v: string | null) => v && setForm({ ...form, timezone: v })}
						label="Time zone"
						error={errors.timezone}
					>
						<Combobox.TriggerInput placeholder="UTC" />
						<Combobox.Content>
							<Combobox.Empty>No time zone found</Combobox.Empty>
							<Combobox.List>
								{(z: string) => (
									<Combobox.Item key={z} value={z}>
										{z.replace(/_/g, " ")}
									</Combobox.Item>
								)}
							</Combobox.List>
						</Combobox.Content>
					</Combobox>
					<Input
						label="Currency"
						description="ISO 4217 code, like EUR or USD."
						value={form.currency}
						maxLength={3}
						onChange={(e) => setForm({ ...form, currency: e.target.value.toUpperCase() })}
						error={errors.currency}
					/>
					<Select
						label="Language for numbers and months"
						hideLabel={false}
						className="w-full"
						value={form.locale}
						onValueChange={(v) => v && setForm({ ...form, locale: String(v) })}
						items={[...new Set([form.locale, ...LOCALES])].map((l) => ({ value: l, label: `${localeName(l)}  ·  ${moneySample(l, form.currency)}` }))}
						error={errors.locale}
					/>
					<Select
						label="Date format"
						hideLabel={false}
						className="w-full"
						value={form.dateFormat}
						onValueChange={(v) => v && setForm({ ...form, dateFormat: String(v) })}
						items={DATE_FORMATS.map((f) => ({
							value: f,
							label: `${f}  ·  ${f.replace("YYYY", sample.slice(0, 4)).replace("MM", sample.slice(5, 7)).replace("DD", sample.slice(8, 10))}`,
						}))}
						error={errors.dateFormat}
					/>
				</div>
			</Section>
			<div className="flex justify-end">
				<Button type="submit" variant="primary" loading={save.isPending} disabled={!dirty}>
					Save
				</Button>
			</div>
		</form>
	);
}

const LOCALES = ["en-GB", "en-US", "pt-PT", "pt-BR", "es-ES", "fr-FR", "de-DE", "it-IT", "nl-NL"];

function localeName(locale: string): string {
	try {
		return new Intl.DisplayNames([locale], { type: "language" }).of(locale) ?? locale;
	} catch {
		return locale;
	}
}

function moneySample(locale: string, currency: string): string {
	try {
		return new Intl.NumberFormat(locale, { style: "currency", currency: /^[A-Z]{3}$/.test(currency) ? currency : "EUR" }).format(1234.5);
	} catch {
		return "";
	}
}

export function GeneralSettings() {
	const settings = useQuery({ queryKey: ["settings"], queryFn: () => api<Settings>("/api/settings") });
	return (
		<Page width="narrow">
			<PageHeader title="General" description="Workspace name and regional settings." />
			{settings.error ? (
				<ErrorState error={settings.error} onRetry={() => settings.refetch()} />
			) : settings.data ? (
				<SettingsForm settings={settings.data} />
			) : (
				<SkeletonRows />
			)}
		</Page>
	);
}
