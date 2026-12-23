import { Button } from "@cloudflare/kumo";
import { CompassIcon } from "@phosphor-icons/react";
import { useRouter } from "@tanstack/react-router";
import { EmptyState, Page } from "../components/Page";

export function NotFound({ what = "page" }: { what?: string }) {
	const router = useRouter();
	return (
		<Page width="narrow">
			<EmptyState
				icon={<CompassIcon size={28} />}
				title={`This ${what} doesn't exist`}
				description="It may have been removed, or the link is wrong."
				action={
					<Button variant="secondary" onClick={() => router.navigate({ href: "/" })}>
						Go to dashboard
					</Button>
				}
			/>
		</Page>
	);
}
