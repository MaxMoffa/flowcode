# Chat waits: progress and ETA for what a chat waits on

Mockup: `chat-waits-variants.html`. Chosen 2026-12-28: **variant A** on the desktop (third item of the status strip, card on
click); on the phone a chip in the activity row above the composer, and that row scrolls horizontally.
Flowcode never wakes the agent: the agent started the wait, so it resumes by itself.

## Contract: `_flowcode/waits`

An `Ext` event of the chat log. Params are `{ "waits": Wait[] }`, the whole list each time (like `_flowcode/background`).
It is sent **only when a fact changes** (start, job or step change, end), never as a clock tick: the views compute time.

```ts
interface Wait {
  id: string;                 // "cmd:<toolCallId>" or "ci:<runId>"
  kind: "command" | "ci";
  toolCallId: string | null;  // the call that shows the command, or that led to the run
  title: string;              // the command, or "<workflow> · <branch>"
  state: "running" | "ok" | "failed" | "cancelled";
  startedAt: number;          // ms since the epoch
  endedAt: number | null;
  estimate: { low: number; mid: number; high: number; runs: number } | null; // ms: p25, median, p75
  jobs: { name: string; state: "queued" | "running" | "ok" | "failed" | "skipped";
          startedAt: number | null; endedAt: number | null;
          stepsDone: number; stepsTotal: number; expectedMs: number | null }[] | null; // ci only
  url: string | null;         // ci only
}
```

- Ended waits stay in the list so a view can show the outcome; at most 20 waits, ended ones dropped first.
- `estimate` is null with fewer than 3 successful past runs.
- A command appears only once it has run for 10 s. A CI run appears as soon as it is known and not completed.

## Rules for the views

- Percentage: CI = the slowest unfinished job by time; command = `n/total` or `n%` from its latest output, else elapsed / mid.
- Time left: CI and commands with an estimate = range `low..high` minus elapsed; with a count = from its rate; else elapsed only.
- Past `high`: amber, "longer than usual". A time-based bar never reaches 100% before the end.

## Steps

1. Engine, history and interface for commands.
2. GitHub CI through the user's `gh`.
3. Later: MCP tool `track_wait` for waits Flowcode cannot recognise.
