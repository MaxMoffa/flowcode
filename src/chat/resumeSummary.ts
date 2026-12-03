/** A user message that is really the summary an agent got when its chat continued after running out of context
 * (Claude: "This session is being continued from a previous conversation that ran out of context…").
 * Shown as an origin card instead of a user bubble, on desktop and phone. */
export interface ResumeSummary {
  /** The summary itself: no preamble, no system reminders, no closing instructions to the agent. */
  summary: string;
  /** The previous conversation's transcript, when the text names it. */
  transcript?: string;
}

const PREAMBLE = /^\s*This session is being continued from a previous conversation that ran out of context\.[^\n]*\n?/;
/** The closing instructions to the agent: everything from the first of these on is not summary. */
const TAIL = /\n\s*(?:If you need specific details from before compaction|Please continue the conversation from where|Continue the conversation from where it left off)/;
const TRANSCRIPT = /read the full transcript at:\s*(\S+\.jsonl)/;

/** The summary in `text`, or null when `text` is an ordinary user message. */
export function parseResumeSummary(text: string): ResumeSummary | null {
  if (!PREAMBLE.test(text)) return null;
  let body = text.replace(PREAMBLE, "");
  const tail = TAIL.exec(body);
  const transcript = TRANSCRIPT.exec(tail ? body.slice(tail.index) : body)?.[1];
  if (tail) body = body.slice(0, tail.index);
  body = body
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<analysis>[\s\S]*?<\/analysis>/g, "")
    .replace(/<\/?summary>/g, "")
    .replace(/^\s*Summary:\s*\n/, "")
    .trim();
  return transcript ? { summary: body, transcript } : { summary: body };
}

/** The first words of the summary as plain text, for a two-line preview. */
export function summaryPeek(summary: string, max = 240): string {
  const plain = summary
    .split("\n")
    .map((l) => l.replace(/^\s*(?:#+|\d+\.|[-*])\s*/, "").replace(/[*_`]/g, "").trim())
    .filter((l) => l && !/^[^.]{0,60}:$/.test(l)) // drop bare headings like "Primary Request and Intent:"
    .join(" ")
    .replace(/\s+/g, " ");
  return plain.length > max ? plain.slice(0, max).replace(/\s+\S*$/, "") + "…" : plain;
}
