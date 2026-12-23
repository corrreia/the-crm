import "@fontsource-variable/noto-sans";
import "./styles.css";
import { Toasty, TooltipProvider } from "@cloudflare/kumo";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ApiError } from "./lib/api";
import { router } from "./router";

const queryClient = new QueryClient({
	defaultOptions: {
		queries: {
			staleTime: 15_000,
			refetchOnWindowFocus: false,
			// A 4xx answer won't change on retry.
			retry: (count, err) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && count < 2,
		},
	},
});

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<Toasty>
					<RouterProvider router={router} />
				</Toasty>
			</TooltipProvider>
		</QueryClientProvider>
	</StrictMode>,
);
