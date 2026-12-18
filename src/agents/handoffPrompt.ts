/** The first message of the chat that takes a stopped session over in another agent: where the old transcript is and what to do with it. `resume` is the auto-resume text (usage-limit handoffs only). */
export function handoffPrompt(fromName: string, atLimit: boolean, path: string, resume: string): string {
  const why = atLimit ? `ran with ${fromName} and stopped at a usage limit` : `ran with ${fromName}`;
  const tail = atLimit && resume.trim() ? `\n\n${resume.trim()}` : "";
  return `The previous session of this task ${why}. Its full transcript is at: ${path}\nRead what you need from it and continue the work from where it stopped.${tail}`;
}
