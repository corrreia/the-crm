import { Banner, Button, cn, Loader } from "@cloudflare/kumo";
import { DownloadSimpleIcon, FileIcon, FilePdfIcon, ImageIcon, UploadSimpleIcon, WarningIcon, XIcon } from "@phosphor-icons/react";
import { type DragEvent, useEffect, useId, useRef, useState } from "react";
import { api, errorMessage, withQuery } from "../lib/api";
import { useApp } from "../lib/app";
import { formatBytes } from "../lib/format";
import type { Field, FileRef } from "../lib/types";
import { ModalFrame } from "./Dialogs";

/** What the server shows in the browser; it sends anything else as a download. */
const VIEWABLE = ["application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];
const MAX_FILES = 20;

export interface FileOwner {
	collection: string;
	id: string;
}

function fileHref(owner: FileOwner, file: FileRef, inline = false): string {
	return withQuery(`/api/entries/${owner.collection}/${encodeURIComponent(owner.id)}/files/${encodeURIComponent(file.id)}`, { inline });
}

function TypeIcon({ type }: { type: string }) {
	const Icon = type === "application/pdf" ? FilePdfIcon : type.startsWith("image/") ? ImageIcon : FileIcon;
	return <Icon className="size-4 shrink-0 text-kumo-subtle" aria-hidden="true" />;
}

function Preview({ owner, file, onClose }: { owner: FileOwner; file: FileRef; onClose: () => void }) {
	const src = fileHref(owner, file, true);
	return (
		<ModalFrame
			open
			onOpenChange={(o) => !o && onClose()}
			title={<span className="break-all">{file.name}</span>}
			description={formatBytes(file.size)}
			size="xl"
			footer={
				<a href={fileHref(owner, file)} download={file.name} className="inline-flex items-center gap-1.5 text-sm font-medium text-kumo-link hover:underline">
					<DownloadSimpleIcon className="size-4" />
					Download
				</a>
			}
		>
			{file.type === "application/pdf" ? (
				<iframe src={src} title={file.name} className="h-[60vh] w-full rounded-lg bg-kumo-recessed" />
			) : (
				<img src={src} alt={file.name} className="mx-auto max-h-[60vh] max-w-full rounded-lg object-contain" />
			)}
		</ModalFrame>
	);
}

/** An entry's files: PDFs and images open here, the rest download. */
export function FileLinks({ files, owner }: { files: FileRef[]; owner?: FileOwner }) {
	const [open, setOpen] = useState<FileRef | null>(null);
	const link = "min-w-0 truncate text-left text-kumo-link hover:underline";
	return (
		// Rows and cards around this open the entry when clicked, also from inside the preview.
		<span className="inline-flex max-w-full flex-col gap-1" onClick={(e) => e.stopPropagation()}>
			{files.map((f) => (
				<span key={f.id} className="inline-flex min-w-0 items-center gap-1.5">
					<TypeIcon type={f.type} />
					{!owner ? (
						<span className="truncate">{f.name}</span>
					) : VIEWABLE.includes(f.type) ? (
						<button type="button" className={cn(link, "cursor-pointer")} title={f.name} onClick={() => setOpen(f)}>
							{f.name}
						</button>
					) : (
						<a href={fileHref(owner, f)} download={f.name} className={link} title={f.name}>
							{f.name}
						</a>
					)}
					<span className="shrink-0 text-xs text-kumo-subtle">{formatBytes(f.size)}</span>
				</span>
			))}
			{open && owner && <Preview owner={owner} file={open} onClose={() => setOpen(null)} />}
		</span>
	);
}

export function FileInput({
	field,
	value,
	onChange,
	onBusy,
	error,
	disabled,
}: {
	field: Field;
	value: FileRef[];
	onChange: (files: FileRef[]) => void;
	/** Saving before an upload ends would leave the file out. */
	onBusy?: (busy: boolean) => void;
	error?: string;
	disabled?: boolean;
}) {
	const { files: storage } = useApp();
	const input = useRef<HTMLInputElement>(null);
	const labelId = useId();
	const latest = useRef(value);
	latest.current = value;
	const gone = useRef(new AbortController());
	const [uploading, setUploading] = useState<string[]>([]);
	const [problems, setProblems] = useState<string[]>([]);
	const [over, setOver] = useState(false);
	const off = disabled || !storage.ready;

	useEffect(() => {
		const controller = new AbortController();
		gone.current = controller;
		return () => controller.abort();
	}, []);

	const add = async (list: File[]) => {
		if (off || !list.length || uploading.length) return;
		const { signal } = gone.current;
		const failed: string[] = [];
		const room = MAX_FILES - latest.current.length;
		if (list.length > room) failed.push(`A field holds at most ${MAX_FILES} files.`);
		const chosen = list.slice(0, room).filter((f) => {
			const problem = f.size === 0 ? "is empty" : f.size > storage.maxBytes ? `is larger than ${formatBytes(storage.maxBytes)}` : null;
			if (problem) failed.push(`${f.name} ${problem}.`);
			return !problem;
		});
		setProblems(failed);
		if (!chosen.length) return;
		setUploading(chosen.map((f) => f.name));
		onBusy?.(true);
		// One at a time, so a folder of photos does not fill the connection.
		for (const f of chosen) {
			try {
				const file = await api<FileRef>("/api/files", { method: "POST", query: { name: f.name }, file: f, signal });
				if (signal.aborted) break;
				latest.current = [...latest.current, file];
				onChange(latest.current);
			} catch (err) {
				if (signal.aborted) break;
				failed.push(`${f.name}: ${errorMessage(err)}`);
				setProblems([...failed]);
			}
			setUploading((names) => names.slice(1));
		}
		onBusy?.(false);
	};

	const drop = (e: DragEvent) => {
		e.preventDefault();
		setOver(false);
		void add([...e.dataTransfer.files]);
	};

	return (
		<div role="group" aria-labelledby={labelId} className="flex min-w-0 flex-col gap-2">
			<span id={labelId} className="text-base font-medium text-kumo-default">
				{field.label}
				{!field.required && <span className="font-normal text-kumo-subtle"> (optional)</span>}
			</span>
			{(value.length > 0 || uploading.length > 0) && (
				<ul className="flex flex-col divide-y divide-kumo-hairline rounded-lg ring-1 ring-kumo-line">
					{value.map((f) => (
						<li key={f.id} className="flex items-center gap-2 px-3 py-1.5 text-sm">
							<TypeIcon type={f.type} />
							<span className="min-w-0 flex-1 truncate text-kumo-default" title={f.name}>
								{f.name}
							</span>
							<span className="shrink-0 text-xs text-kumo-subtle">{formatBytes(f.size)}</span>
							<Button
								size="sm"
								variant="ghost"
								shape="square"
								icon={XIcon}
								aria-label={`Remove ${f.name}`}
								disabled={disabled}
								onClick={() => {
									latest.current = latest.current.filter((x) => x.id !== f.id);
									onChange(latest.current);
								}}
							/>
						</li>
					))}
					{uploading.map((name, i) => (
						<li key={`${name}-${i}`} className="flex items-center gap-2 px-3 py-2.5 text-sm text-kumo-subtle">
							<Loader size="sm" />
							<span className="min-w-0 flex-1 truncate">{name}</span>
							<span className="shrink-0 text-xs">{i === 0 ? "Uploading…" : "Waiting"}</span>
						</li>
					))}
				</ul>
			)}
			<div
				onDragOver={(e) => {
					e.preventDefault();
					if (!off) setOver(true);
				}}
				onDragLeave={() => setOver(false)}
				onDrop={drop}
				className={cn(
					"flex flex-wrap items-center gap-3 rounded-lg border border-dashed px-4 py-3 text-sm text-kumo-subtle",
					over ? "border-kumo-brand bg-kumo-recessed" : error ? "border-kumo-danger" : "border-kumo-line",
				)}
			>
				<Button size="sm" variant="secondary" icon={UploadSimpleIcon} disabled={off || uploading.length > 0} onClick={() => input.current?.click()}>
					Choose files
				</Button>
				<span>{storage.ready ? `or drop them here, up to ${formatBytes(storage.maxBytes)} each` : "This CRM has nowhere to keep files yet."}</span>
				<input
					ref={input}
					type="file"
					multiple
					hidden
					onChange={(e) => {
						const chosen = [...(e.target.files ?? [])];
						// Lets the same file be chosen again after removing it.
						e.target.value = "";
						void add(chosen);
					}}
				/>
			</div>
			{field.description && <p className="text-sm text-kumo-subtle">{field.description}</p>}
			{error && <p className="text-sm text-kumo-danger">{error}</p>}
			{problems.length > 0 && <Banner variant="error" icon={<WarningIcon />} description={problems.join(" ")} />}
		</div>
	);
}
