#!/usr/bin/env node
// Loads the TypeScript CLI through tsx, which also resolves the workspace's
// `.js` → `.ts` imports.
import { register } from "tsx/esm/api";
register();
await import("../src/cli.ts");
