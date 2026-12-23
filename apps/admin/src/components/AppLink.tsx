import type { LinkComponentProps } from "@cloudflare/kumo";
import { useRouter } from "@tanstack/react-router";
import { forwardRef, type MouseEvent } from "react";

function isPlainClick(e: MouseEvent<HTMLAnchorElement>): boolean {
	return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

/**
 * A real anchor that navigates in-app on a plain click, so new-tab and copy-link
 * still work. Kumo's Link and Sidebar use it through LinkProvider.
 */
export const AppLink = forwardRef<HTMLAnchorElement, LinkComponentProps>(function AppLink({ href: hrefProp, onClick, target, to, ...rest }, ref) {
	const router = useRouter();
	// Some Kumo components (Breadcrumbs) pass the destination as `to`.
	const href = hrefProp ?? (typeof to === "string" ? to : undefined);
	return (
		<a
			ref={ref}
			href={href}
			target={target}
			onClick={(e) => {
				onClick?.(e);
				if (e.defaultPrevented || !href || target === "_blank" || !href.startsWith("/") || !isPlainClick(e)) return;
				e.preventDefault();
				void router.navigate({ href });
			}}
			{...rest}
		/>
	);
});
