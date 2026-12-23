import { Button, Dialog } from "@cloudflare/kumo";
import { XIcon } from "@phosphor-icons/react";
import { type FormEvent, type ReactNode, useState } from "react";

export function ModalFrame({
	open,
	onOpenChange,
	title,
	description,
	children,
	footer,
	size = "lg",
	onSubmit,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: ReactNode;
	description?: ReactNode;
	children?: ReactNode;
	footer?: ReactNode;
	size?: "sm" | "base" | "lg" | "xl";
	/** Renders the body as a form, so Enter submits. */
	onSubmit?: () => void;
}) {
	const body = (
		<>
			<div className="flex items-start justify-between gap-4 px-6 pt-5">
				<div className="min-w-0">
					<Dialog.Title className="text-lg font-semibold text-kumo-default">{title}</Dialog.Title>
					{description && <Dialog.Description className="mt-1 text-sm text-kumo-subtle">{description}</Dialog.Description>}
				</div>
				<Dialog.Close
					render={(props) => <Button {...props} variant="ghost" size="sm" shape="square" icon={<XIcon />} aria-label="Close" />}
				/>
			</div>
			{children && <div className="flex max-h-[65vh] flex-col gap-4 overflow-y-auto px-6 py-5">{children}</div>}
			{footer && <div className="flex justify-end gap-2 border-t border-kumo-hairline px-6 py-4">{footer}</div>}
		</>
	);
	return (
		<Dialog.Root open={open} onOpenChange={onOpenChange}>
			<Dialog size={size} className="p-0">
				{onSubmit ? (
					<form
						onSubmit={(e: FormEvent) => {
							e.preventDefault();
							onSubmit();
						}}
					>
						{body}
					</form>
				) : (
					body
				)}
			</Dialog>
		</Dialog.Root>
	);
}

export function ConfirmDialog({
	open,
	onOpenChange,
	title,
	description,
	confirmLabel,
	destructive = true,
	onConfirm,
	children,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description?: ReactNode;
	confirmLabel: string;
	destructive?: boolean;
	onConfirm: () => Promise<unknown> | void;
	children?: ReactNode;
}) {
	const [busy, setBusy] = useState(false);
	return (
		<ModalFrame
			open={open}
			onOpenChange={(o) => !busy && onOpenChange(o)}
			title={title}
			description={description}
			size="base"
			footer={
				<>
					<Button variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant={destructive ? "destructive" : "primary"}
						loading={busy}
						onClick={async () => {
							setBusy(true);
							try {
								await onConfirm();
								onOpenChange(false);
							} catch {
								// The caller reports the error; keep the dialog open.
							} finally {
								setBusy(false);
							}
						}}
					>
						{confirmLabel}
					</Button>
				</>
			}
		>
			{children}
		</ModalFrame>
	);
}
