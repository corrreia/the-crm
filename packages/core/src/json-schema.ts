import type { Issue } from "./entries/codec.js";
import { isRecord } from "./util.js";

/**
 * The part of JSON Schema a tool's input and output may use. Keywords
 * outside it are refused when a plugin is installed, so a constraint an
 * author wrote is never silently ignored.
 */
export type JsonSchema = Record<string, unknown>;

const TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"];
const ANNOTATIONS = new Set(["title", "description", "default", "examples", "format"]);
const COUNTS = new Set(["minLength", "maxLength", "minItems", "maxItems"]);
const MAX_DEPTH = 8;

/** Why a schema cannot be used, or null when it can. */
export function schemaProblem(schema: unknown, at = "schema", depth = 0): string | null {
	if (!isRecord(schema)) return `${at} must be an object`;
	if (depth > MAX_DEPTH) return `${at} is nested too deeply`;
	for (const [key, value] of Object.entries(schema)) {
		if (ANNOTATIONS.has(key)) continue;
		if (key === "type") {
			const types = Array.isArray(value) ? value : [value];
			if (!types.length || types.some((t) => !TYPES.includes(t as string))) return `${at}.type is not a JSON type`;
		} else if (key === "enum") {
			if (!Array.isArray(value) || !value.length) return `${at}.enum must be a list`;
		} else if (key === "required") {
			if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) return `${at}.required must be a list of names`;
		} else if (key === "additionalProperties") {
			if (typeof value !== "boolean") return `${at}.additionalProperties must be true or false`;
		} else if (key === "minimum" || key === "maximum") {
			if (typeof value !== "number") return `${at}.${key} must be a number`;
		} else if (COUNTS.has(key)) {
			if (!Number.isInteger(value) || (value as number) < 0) return `${at}.${key} must be a whole number`;
		} else if (key === "items") {
			const problem = schemaProblem(value, `${at}.items`, depth + 1);
			if (problem) return problem;
		} else if (key === "properties") {
			if (!isRecord(value)) return `${at}.properties must be an object`;
			for (const [name, sub] of Object.entries(value)) {
				const problem = schemaProblem(sub, `${at}.properties.${name}`, depth + 1);
				if (problem) return problem;
			}
		} else return `${at} uses "${key}", which is not supported`;
	}
	return null;
}

function typeOf(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

/** Everything about `value` that does not fit the schema. */
export function schemaIssues(schema: JsonSchema, value: unknown, path = ""): Issue[] {
	const issue = (message: string): Issue[] => [{ path: path || "input", message }];
	if (schema.type !== undefined) {
		const types = (Array.isArray(schema.type) ? schema.type : [schema.type]) as string[];
		const actual = typeOf(value);
		if (!types.includes(actual) && !(types.includes("integer") && Number.isInteger(value))) return issue(`Must be ${types.join(" or ")}`);
	}
	if (Array.isArray(schema.enum) && !schema.enum.some((v) => JSON.stringify(v) === JSON.stringify(value))) {
		return issue(`Must be one of ${schema.enum.map(String).join(", ")}`);
	}
	if (typeof value === "number") {
		if (typeof schema.minimum === "number" && value < schema.minimum) return issue(`Must be at least ${schema.minimum}`);
		if (typeof schema.maximum === "number" && value > schema.maximum) return issue(`Must be at most ${schema.maximum}`);
	}
	if (typeof value === "string") {
		if (typeof schema.minLength === "number" && value.length < schema.minLength) return issue(`Must be at least ${schema.minLength} characters`);
		if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return issue(`Must be at most ${schema.maxLength} characters`);
	}
	const out: Issue[] = [];
	if (Array.isArray(value)) {
		if (typeof schema.minItems === "number" && value.length < schema.minItems) return issue(`Must have at least ${schema.minItems} items`);
		if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return issue(`Must have at most ${schema.maxItems} items`);
		if (isRecord(schema.items)) value.forEach((v, i) => out.push(...schemaIssues(schema.items as JsonSchema, v, `${path}[${i}]`)));
	} else if (isRecord(value)) {
		const properties = isRecord(schema.properties) ? schema.properties : {};
		const at = (name: string) => (path ? `${path}.${name}` : name);
		for (const name of (schema.required as string[] | undefined) ?? []) if (!Object.hasOwn(value, name)) out.push({ path: at(name), message: "Required" });
		for (const [name, v] of Object.entries(value)) {
			if (Object.hasOwn(properties, name)) out.push(...schemaIssues(properties[name] as JsonSchema, v, at(name)));
			else if (schema.additionalProperties === false) out.push({ path: at(name), message: "Unknown" });
		}
	}
	return out;
}
