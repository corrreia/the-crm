import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The Worker serves the built app as static assets from apps/server/public.
export default defineConfig({
	plugins: [react(), tailwindcss()],
	build: { outDir: "../server/public", emptyOutDir: true, chunkSizeWarningLimit: 1500 },
	server: { proxy: { "/api/": "http://127.0.0.1:8787" } },
});
