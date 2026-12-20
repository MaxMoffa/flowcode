import { z } from "zod";
import { baseStepFields, registerStepType } from "@flowkit-io/core";

/** The account form of the first-run flow: name, username (derived, editable) and password. Its answer is the display name
 * once the three fields are valid (blank otherwise, which keeps "Next" disabled); the fields themselves live in the
 * `SetupDraft` the view and the flow host share, because a flowkit answer is shown as text in the review. */
const accountStepSchema = z.object({ ...baseStepFields, type: z.literal("fcAccount") });
export type AccountStep = z.infer<typeof accountStepSchema>;

/** "Change the temporary password": the answer is "ok" while the current / new / repeat fields are valid. */
const passwordStepSchema = z.object({ ...baseStepFields, type: z.literal("fcPassword") });
export type PasswordStep = z.infer<typeof passwordStepSchema>;

declare module "@flowkit-io/core" {
  interface StepTypeMap {
    fcAccount: AccountStep;
    fcPassword: PasswordStep;
  }
}

const nonEmpty = (_step: unknown, value: unknown) => typeof value === "string" && value.length > 0;

registerStepType<AccountStep, string>({ type: "fcAccount", schema: accountStepSchema, validate: nonEmpty });
registerStepType<PasswordStep, string>({ type: "fcPassword", schema: passwordStepSchema, validate: nonEmpty, includeInSummary: false });
