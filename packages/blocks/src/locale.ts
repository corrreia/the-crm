import { createContext, useContext } from "react";

/** The workspace's locale, so plugin tables write numbers the way the rest of the app does. */
export const LocaleContext = createContext<string | undefined>(undefined);

export function useLocale(): string | undefined {
	return useContext(LocaleContext);
}
