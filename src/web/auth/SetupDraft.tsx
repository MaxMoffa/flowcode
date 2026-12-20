import { createContext, useContext, type ReactNode } from "react";

/** What the custom steps of the first-run / change-password flows type, held by the flow's host (flowkit keeps only the answer). */
export interface SetupDraft {
  display: string;
  username: string;
  /** The user edited the username by hand: it no longer follows the name. */
  userEdited: boolean;
  password: string;
  current: string;
  next: string;
  repeat: string;
}

export const EMPTY_DRAFT: SetupDraft = { display: "", username: "", userEdited: false, password: "", current: "", next: "", repeat: "" };

interface Value {
  draft: SetupDraft;
  patch: (p: Partial<SetupDraft>) => void;
}

const Ctx = createContext<Value | null>(null);

export function SetupDraftProvider({ draft, patch, children }: Value & { children: ReactNode }) {
  return <Ctx.Provider value={{ draft, patch }}>{children}</Ctx.Provider>;
}

export function useSetupDraft(): Value {
  const v = useContext(Ctx);
  if (!v) throw new Error("SetupDraftProvider missing");
  return v;
}
