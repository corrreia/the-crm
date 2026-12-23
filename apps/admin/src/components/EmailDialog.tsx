import { Banner, Button, Input, InputArea, Select } from "@cloudflare/kumo";
import { WarningIcon } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError, api } from "../lib/api";
import { useApp } from "../lib/app";
import type { Entry } from "../lib/types";
import { ModalFrame } from "./Dialogs";
import { useToast } from "./toast";

/** Write to a customer. What is sent stays on their timeline. */
export function EmailDialog({ customer, to: known, onClose }: { customer: Entry; to: string; onClose: () => void }) {
	const { email } = useApp();
	const queryClient = useQueryClient();
	const toast = useToast();
	const [to, setTo] = useState(known);
	const [sender, setSender] = useState(email.senders[0]?.id ?? "");
	const [subject, setSubject] = useState("");
	const [text, setText] = useState("");
	const send = useMutation({
		mutationFn: () => api("/api/email/messages", { method: "POST", body: { customerId: customer.id, to: to.trim(), subject: subject.trim(), text, ...(sender && { sender }) } }),
		onSuccess: () => {
			toast.success(`Sent to ${to.trim()}`);
			void queryClient.invalidateQueries({ queryKey: ["timeline"] });
			void queryClient.invalidateQueries({ queryKey: ["entry", customer.collection, customer.id] });
			onClose();
		},
	});
	const errors = send.error instanceof ApiError ? send.error.fieldErrors : {};
	return (
		<ModalFrame
			open
			onOpenChange={(o) => !o && !send.isPending && onClose()}
			title={`Email ${customer.title}`}
			description="It stays on their timeline."
			onSubmit={() => send.mutate()}
			footer={
				<>
					<Button variant="secondary" onClick={onClose} disabled={send.isPending}>
						Cancel
					</Button>
					<Button type="submit" variant="primary" loading={send.isPending} disabled={!to.trim() || !subject.trim() || !text.trim()}>
						Send
					</Button>
				</>
			}
		>
			{email.senders.length > 1 && (
				<Select
					label="From"
					hideLabel={false}
					className="w-full"
					value={sender}
					onValueChange={(v) => v && setSender(String(v))}
					items={email.senders.map((s) => ({ value: s.id, label: s.name ? `${s.name} · ${s.email}` : s.email }))}
				/>
			)}
			<Input label="To" type="email" value={to} onChange={(e) => setTo(e.target.value)} error={errors.to} autoFocus={!known} />
			<Input label="Subject" value={subject} onChange={(e) => setSubject(e.target.value)} error={errors.subject} autoFocus={!!known} />
			<InputArea label="Message" value={text} onChange={(e) => setText(e.target.value)} rows={8} error={errors.text} />
			{send.error && !Object.keys(errors).length && <Banner variant="error" icon={<WarningIcon />} description={send.error.message} />}
		</ModalFrame>
	);
}
