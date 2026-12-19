// The tail of what each terminal of the host printed, kept as plain text so Flow's agent can read it (the screen of a
// terminal is a canvas: it cannot be read off the DOM). Fed by the host's `output` messages, which come for the
// terminals the page has open; a terminal never shown has no tail yet.
import type { ServerMsg } from "../../../shared/remote-types";
import { onHostMessages } from "../../remoteHosts/remoteHosts";

/** Characters kept per terminal. */
const MAX_CHARS = 24_000;
// CSI sequences, OSC strings (title, links) and two-character escapes.
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?<=>]*[ -\/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

const tails = new Map<string, string>();

/** Text of the terminal's output: escapes gone, a lone carriage return read as "back to the line start". */
export function plain(data: string): string {
  return data
    .replace(ANSI, "")
    .replace(/\r\n/g, "\n")
    .replace(/[^\n]*\r(?!\n)/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

export function feedTerminal(ptyId: string, data: string) {
  const next = (tails.get(ptyId) ?? "") + plain(data);
  tails.set(ptyId, next.length > MAX_CHARS ? next.slice(next.length - MAX_CHARS) : next);
}

/** The last `lines` lines of the terminal, or null when nothing of it was seen. */
export function terminalTail(ptyId: string, lines: number): string | null {
  const text = tails.get(ptyId);
  if (text === undefined) return null;
  const all = text.split("\n");
  while (all.length && all[all.length - 1] === "") all.pop();
  return all.slice(-Math.max(1, lines)).join("\n");
}

export const forgetTerminal = (ptyId: string) => void tails.delete(ptyId);

/** Starts listening to a host; returns the stop. */
export function followTerminals(hostId: string): () => void {
  return onHostMessages(hostId, (msgs: ServerMsg[]) => {
    for (const m of msgs) if (m.t === "output") feedTerminal(m.ptyId, m.data);
  });
}
