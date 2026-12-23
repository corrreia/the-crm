/**
 * What plugin authors import: definePlugin, EmDash's Block Kit builders,
 * and types. A sandboxed bundle stays small.
 */
export { definePlugin } from "./plugins/define.js";
export { blocks, elements } from "@the-crm/blocks/server";
export type { Block, BlockInteraction, BlockResponse } from "@the-crm/blocks/server";
export type * from "./plugins/types.js";
export type { CollectionDef, FieldDef, FieldType } from "./schema/types.js";
export type { Entry, ListQuery } from "./entries/table.js";
