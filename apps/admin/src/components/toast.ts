import { useKumoToastManager } from "@cloudflare/kumo";
import { useCallback } from "react";
import { errorMessage } from "../lib/api";

export function useToast() {
	const manager = useKumoToastManager();
	const success = useCallback((title: string, description?: string) => manager.add({ title, description, variant: "success" }), [manager]);
	const error = useCallback(
		(err: unknown, title = "Something went wrong") => manager.add({ title, description: errorMessage(err), variant: "error" }),
		[manager],
	);
	const info = useCallback((title: string, description?: string) => manager.add({ title, description, variant: "info" }), [manager]);
	return { success, error, info };
}
