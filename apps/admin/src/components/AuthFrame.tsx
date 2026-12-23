import { Banner, LayerCard, Loader } from "@cloudflare/kumo";
import { WarningCircleIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Logo } from "./Logo";

/** The page around signing in, setting up and approving an assistant. */
export function Frame({ title, subtitle, children }: { title: string; subtitle: ReactNode; children: ReactNode }) {
	return (
		<div className="flex min-h-screen flex-col items-center justify-center bg-kumo-canvas px-4 py-10">
			<div className="w-full max-w-sm">
				<div className="mb-8 flex justify-center">
					<Logo />
				</div>
				<LayerCard className="p-0">
					<div className="flex flex-col gap-5 p-6 sm:p-7">
						<div>
							<h1 className="text-xl font-semibold tracking-tight text-kumo-default">{title}</h1>
							<p className="mt-1 text-sm text-kumo-subtle">{subtitle}</p>
						</div>
						{children}
					</div>
				</LayerCard>
			</div>
		</div>
	);
}

export function Failure({ children }: { children: string | null }) {
	return children && <Banner variant="error" icon={<WarningCircleIcon />} description={children} />;
}

export function Waiting({ title, subtitle = "One moment…" }: { title: string; subtitle?: string }) {
	return (
		<Frame title={title} subtitle={subtitle}>
			<div className="flex justify-center py-4">
				<Loader />
			</div>
		</Frame>
	);
}
