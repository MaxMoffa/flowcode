/** Chat handoff to another agent: the texts that travel between agents and how the timeline recognises them, shared by desktop and phone.
 *
 * Two messages are involved:
 * - the BRIEF REQUEST, sent to the agent being left (mode "summary"): it writes a handoff brief. That turn is hidden from the timeline.
 * - the HANDOFF PROMPT, the first message of the new agent: shown as a "context passed" card, never as a user bubble. */

/** First line of the brief request; also how the timeline recognises it. */
export const BRIEF_REQUEST_TAG = "[Flowcode handoff request]";
/** First line of the handoff prompt is `[Flowcode handoff from <agent name>]`. */
const PROMPT_TAG = /^\s*\[Flowcode handoff from ([^\]\n]{1,80})\]\s*\n?/;
const BRIEF_HEAD = "## Handoff brief";
/** The handoff prompt written before this module (src/agents/handoffPrompt.ts): still recognised so old chats keep their card. */
const LEGACY = /^\s*The previous session of this task ran with (.+?)(?: and stopped at a usage limit)?\. Its full transcript is at: (\S+)\n/;

export type HandoffMode = "summary" | "transcript";

/** The message asking the agent being left to write the brief its successor gets. */
export function briefRequest(toName: string): string {
  return `${BRIEF_REQUEST_TAG}
This conversation is being handed over to another coding agent (${toName}) that has not seen any of it. Write a handoff brief for it, in the language of this conversation, with these sections:
**Goal** what the user wants.
**Done** what was changed so far (files, commits or not).
**Decisions** choices made and why, constraints the user gave.
**Open** what is left, problems found, the next concrete step.
**Files** the files that matter.
Reply with the brief only, no preamble. Do not run tools and do not change anything.`;
}

/** The first message of the new agent: who it takes over from, the brief (if any) and where the full transcript is (if known). */
export function handoffPrompt(o: { fromName: string; atLimit: boolean; transcript?: string | null; brief?: string | null; resume?: string }): string {
  const lines = [`[Flowcode handoff from ${o.fromName}]`];
  lines.push(
    o.atLimit
      ? `This task ran with ${o.fromName} until it stopped at a usage limit. You continue it in the same project.`
      : `This task ran with ${o.fromName} until now. The user handed it over to you: continue it in the same project.`,
  );
  if (o.transcript) lines.push(`The full transcript of that session is at: ${o.transcript}\nRead from it only what the brief below does not cover.`);
  if (o.brief?.trim()) lines.push("", BRIEF_HEAD, o.brief.trim());
  lines.push("", "Start by saying in one or two sentences what you understood and what you will do next, then wait for the user unless the next step is obvious.");
  const tail = o.atLimit && o.resume?.trim() ? `\n\n${o.resume.trim()}` : "";
  return lines.join("\n") + tail;
}

export interface ParsedHandoff {
  /** The agent the chat came from (its display name). */
  from: string;
  /** The brief its predecessor wrote; absent in transcript mode. */
  brief?: string;
  /** The predecessor's transcript file, when named. */
  transcript?: string;
}

/** The handoff in a user message, or null when it is an ordinary one. */
export function parseHandoffPrompt(text: string): ParsedHandoff | null {
  const tagged = PROMPT_TAG.exec(text);
  if (tagged) {
    const transcript = /full transcript of that session is at:\s*(\S+)/.exec(text)?.[1];
    const at = text.indexOf(BRIEF_HEAD);
    let brief: string | undefined;
    if (at >= 0) {
      brief = text.slice(at + BRIEF_HEAD.length);
      const end = brief.indexOf("\n\nStart by saying in one or two sentences");
      if (end >= 0) brief = brief.slice(0, end);
      brief = brief.trim() || undefined;
    }
    return { from: tagged[1].trim(), ...(brief ? { brief } : {}), ...(transcript ? { transcript } : {}) };
  }
  const legacy = LEGACY.exec(text);
  if (legacy) return { from: legacy[1], transcript: legacy[2] };
  return null;
}

/** A user message that is a brief request (hidden, with the agent's reply to it). */
export const isBriefRequest = (text: string): boolean => text.trimStart().startsWith(BRIEF_REQUEST_TAG);

/** The items of a timeline without brief-request turns: the request and everything after it up to the next user message.
 * Works on any item list whose user items carry `type: "user"` and `text`. */
export function withoutBriefTurns<T extends { type: string }>(items: T[]): T[] {
  const out: T[] = [];
  let hiding = false;
  for (const item of items) {
    if (item.type === "user") hiding = isBriefRequest((item as unknown as { text?: string }).text ?? "");
    if (!hiding) out.push(item);
  }
  return out;
}

/** The brief an agent wrote: the text of its replies after the last brief request (null while there is none). */
export function briefReply<T extends { type: string }>(items: T[]): string | null {
  let at = -1;
  items.forEach((item, i) => {
    if (item.type === "user" && isBriefRequest((item as unknown as { text?: string }).text ?? "")) at = i;
  });
  if (at < 0) return null;
  const text = items
    .slice(at + 1)
    .filter((i) => i.type === "agent" && !(i as unknown as { parentToolUseId?: string }).parentToolUseId)
    .map((i) => (i as unknown as { text: string }).text)
    .join("\n\n")
    .trim();
  return text || null;
}

/** The first words of a brief as plain text, for the collapsed card. */
export function briefPeek(brief: string, max = 220): string {
  const plain = brief
    .split("\n")
    .map((l) => l.replace(/^\s*(?:#+|\d+\.|[-*])\s*/, "").replace(/[*_`]/g, "").trim())
    .filter(Boolean)
    .join(" ");
  return plain.length > max ? `${plain.slice(0, max).trimEnd()}…` : plain;
}
