import { useEffect, useState } from "react";

export function useDebounced<T>(value: T, ms = 250): T {
	const [debounced, setDebounced] = useState(value);
	useEffect(() => {
		const t = setTimeout(() => setDebounced(value), ms);
		return () => clearTimeout(t);
	}, [value, ms]);
	return debounced;
}

/** Runs `handler` on Cmd/Ctrl + key. */
export function useHotkey(key: string, handler: (e: KeyboardEvent) => void, enabled = true) {
	useEffect(() => {
		if (!enabled) return;
		const onKey = (e: KeyboardEvent) => {
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === key) {
				e.preventDefault();
				handler(e);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [key, handler, enabled]);
}
