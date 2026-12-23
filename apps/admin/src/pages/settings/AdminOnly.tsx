import type { ReactNode } from "react";
import { useCan } from "../../lib/app";
import { NotFound } from "../NotFound";

/** The server refuses these calls for non-admins anyway; this just avoids showing a page of errors. */
export function AdminOnly({ children }: { children: ReactNode }) {
	return useCan("admin") ? children : <NotFound />;
}
