#!/usr/bin/env node
import { buildPlugin, publishPlugin } from "./build.ts";

const [command, ...args] = process.argv.slice(2);
const flag = (name: string) => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 ? args[i + 1] : undefined;
};
const dir = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? ".";

try {
	if (command === "build") {
		const { manifest, code, outDir } = await buildPlugin(dir);
		console.log(`Built ${manifest.id}@${manifest.version} (${(code.length / 1024).toFixed(1)} KiB) → ${outDir}`);
	} else if (command === "publish") {
		const url = flag("url") ?? process.env.CRM_URL;
		const token = flag("token") ?? process.env.CRM_TOKEN;
		if (!url || !token) throw new Error("publish needs --url and --token (or CRM_URL / CRM_TOKEN)");
		await buildPlugin(dir);
		const result = (await publishPlugin(dir, { url, token, accept: flag("accept")?.split(",") })) as { id: string; version: string };
		console.log(`Installed ${result.id}@${result.version}`);
	} else {
		console.log("Usage: crm-plugin build [dir]\n       crm-plugin publish [dir] --url https://<workspace>.crm.example.com --token crm_... [--accept entries:write,host:api.example.com]");
		process.exit(command ? 1 : 0);
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
}
