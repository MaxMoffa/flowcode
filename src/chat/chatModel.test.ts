import { describe, expect, it } from "vitest";
import { applyEvent, applyEvents, imageRef, toolImages, applyLocalError, configModels, configModelValue, forceCancels, initialChat, liveModels, MODEL_EXT_METHOD, normalizeModels, isAgentBusy, isAgentExited, lineDiff, liveThought, mergeReplay, normalizeThought, THOUGHT_EXT_METHOD, GOAL_EXT_METHOD, RESUME_EXT_METHOD, CLEARED_EXT_METHOD, AUTONOMOUS_EXT_METHOD, BACKGROUND_EXT_METHOD, HIBERNATION_EXT_METHOD, settleChat, stopKind, type ChatModelState } from "./chatModel";
import type { ChatEvent, ChatToolCall } from "./chatTypes";
import { buildAskContent } from "./askQuestions";

let seq = 0;
const next = () => ++seq;
const update = (u: Record<string, unknown>, s = next()): ChatEvent => ({ kind: "update", seq: s, at: 0, update: { sessionUpdate: "x", ...u } });
const chunk = (sessionUpdate: string, text: string): ChatEvent => update({ sessionUpdate, content: { type: "text", text } });
const run = (events: ChatEvent[], from: ChatModelState = settleChat(initialChat())) => events.reduce(applyEvent, from);
const tool = (state: ChatModelState, id: string) => {
  const item = state.items.find((i) => i.type === "tool" && i.id === id);
  return item?.type === "tool" ? item.call : undefined;
};

describe("chat model", () => {
  it("starts in 'starting' and settles to idle", () => {
    expect(initialChat().status).toBe("starting");
    expect(settleChat(initialChat()).status).toBe("idle");
  });

  it("starts the conversation over at a cleared marker", () => {
    const before = run([chunk("agent_message_chunk", "ciao")]);
    expect(before.items).toHaveLength(1);
    const marker: ChatEvent = { kind: "ext", seq: before.lastSeq + 5, at: 0, method: CLEARED_EXT_METHOD, params: {} };
    const cleared = applyEvents(before, [marker]);
    expect(cleared.items).toEqual([]);
    expect(cleared.status).toBe("idle");
    expect(cleared.lastSeq).toBe(marker.seq);
    // An event older than the marker is skipped; a newer one lands in the empty chat.
    const late = applyEvents(cleared, [{ ...chunk("agent_message_chunk", "vecchio"), seq: marker.seq - 1 }]);
    expect(late.items).toEqual([]);
    const fresh = applyEvents(cleared, [{ ...chunk("agent_message_chunk", "nuovo"), seq: marker.seq + 1 }]);
    expect(fresh.items).toHaveLength(1);
  });

  it("merges consecutive text chunks and splits on other items", () => {
    const s = run([
      chunk("agent_message_chunk", "Ciao "),
      chunk("agent_message_chunk", "mondo"),
      chunk("agent_thought_chunk", "hm"),
      chunk("agent_thought_chunk", "m"),
      chunk("agent_message_chunk", "ok"),
    ]);
    expect(s.items.map((i) => [i.type, "text" in i ? i.text : ""])).toEqual([
      ["agent", "Ciao mondo"],
      ["thought", "hmm"],
      ["agent", "ok"],
    ]);
  });

  it("ignores non-text thought content", () => {
    const s = run([update({ sessionUpdate: "agent_thought_chunk", content: { type: "image", flowcodeImageId: "a" } })]);
    expect(s.items).toEqual([]);
  });

  it("shows an agent image, and the text after it as a new item", () => {
    const s = run([chunk("agent_message_chunk", "ecco"), update({ sessionUpdate: "agent_message_chunk", content: { type: "image", flowcodeImageId: "a", mimeType: "image/png" } }), chunk("agent_message_chunk", "fatto")]);
    expect(s.items).toHaveLength(2);
    expect(s.items[0]).toMatchObject({ type: "agent", text: "ecco", images: [{ id: "a", mimeType: "image/png" }] });
    expect(s.items[1]).toMatchObject({ type: "agent", text: "fatto" });
    expect(s.items[1]).not.toHaveProperty("images");
  });

  it("puts a subagent's image in its own stream", () => {
    const meta = { _meta: { claudeCode: { parentToolUseId: "t1" } } };
    const s = run([chunk("agent_message_chunk", "main"), update({ sessionUpdate: "agent_message_chunk", content: { type: "image", flowcodeImageId: "a" }, ...meta }), update({ sessionUpdate: "agent_message_chunk", content: { type: "image", flowcodeImageId: "b" } })]);
    expect(s.items).toHaveLength(2);
    expect(s.items[0]).toMatchObject({ text: "main", images: [{ id: "b" }] });
    expect(s.items[1]).toMatchObject({ text: "", parentToolUseId: "t1", images: [{ id: "a" }] });
  });

  it("lists replayed files as attachments and images as images of the user item", () => {
    const file = (content: Record<string, unknown>) => update({ sessionUpdate: "user_message_chunk", content });
    const s = run([chunk("user_message_chunk", "guarda"), file({ type: "resource_link", name: "a.pdf", uri: "file:///a.pdf" }), file({ type: "image", flowcodeImageId: "x", mimeType: "image/png" })]);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ type: "user", text: "guarda", attachments: ["a.pdf"], images: [{ id: "x", mimeType: "image/png" }] });
  });

  it("takes the images of a user event out of its attachments", () => {
    const ev: ChatEvent = { kind: "user", seq: next(), at: 0, text: "hi", attachments: ["a.png", "b.pdf", "a.png"], images: [{ name: "a.png", mimeType: "image/png", id: "i1" }] };
    const s = run([ev]);
    expect(s.items[0]).toMatchObject({ attachments: ["b.pdf", "a.png"], images: [{ id: "i1", name: "a.png", mimeType: "image/png" }] });
    const only = run([{ kind: "user", seq: next(), at: 0, text: "", attachments: ["a.png"], images: [{ name: "a.png", mimeType: "image/png", id: "i1" }] }]);
    expect(only.items[0]).not.toHaveProperty("attachments");
  });

  it("reads image refs from ACP blocks", () => {
    expect(imageRef({ type: "image", flowcodeImageId: "abc", mimeType: "image/jpeg", data: "zz" })).toEqual({ id: "abc", mimeType: "image/jpeg" });
    expect(imageRef({ type: "image", data: "QQ==" })).toEqual({ url: "data:image/png;base64,QQ==" });
    expect(imageRef({ type: "image", data: "QQ==", mimeType: "image/gif" })).toEqual({ url: "data:image/gif;base64,QQ==", mimeType: "image/gif" });
    expect(imageRef({ type: "image", uri: "https://x/y.png" })).toEqual({ url: "https://x/y.png" });
    expect(imageRef({ type: "image", uri: "file:///C:/a%20b/x.png" })).toEqual({ path: "C:/a b/x.png" });
    expect(imageRef({ type: "image", uri: "file:///home/x.png" })).toEqual({ path: "/home/x.png" });
    expect(imageRef({ type: "image" })).toBeNull();
    expect(imageRef({ type: "text", text: "x" })).toBeNull();
    expect(imageRef(null)).toBeNull();
  });

  it("lists the images of a tool call once", () => {
    const img = { type: "content" as const, content: { type: "image", flowcodeImageId: "a" } };
    const call: ChatToolCall = { toolCallId: "t", content: [img, img, { type: "content", content: { type: "text", text: "x" } }, { type: "content", content: { type: "image", uri: "https://x/i.png" } }] };
    expect(toolImages(call)).toEqual([{ id: "a" }, { url: "https://x/i.png" }]);
  });

  it("merges replayed user chunks into one item", () => {
    const s = run([chunk("user_message_chunk", "uno "), chunk("user_message_chunk", "due"), chunk("agent_message_chunk", "r")]);
    expect(s.items[0]).toMatchObject({ type: "user", text: "uno due" });
    expect(s.items).toHaveLength(2);
  });

  it("upserts a tool call by id, keeping its position", () => {
    const s = run([
      update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Read a.ts", kind: "read", status: "pending" }),
      chunk("agent_message_chunk", "intanto"),
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }),
    ]);
    expect(s.items.map((i) => i.type)).toEqual(["tool", "agent"]);
    expect(tool(s, "t1")).toMatchObject({ title: "Read a.ts", kind: "read", status: "completed" } satisfies Partial<ChatToolCall>);
  });

  it("never moves a tool call back to pending (late tool_call after its updates)", () => {
    const s = run([
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" }),
      update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit a.ts", kind: "edit", status: "pending" }),
    ]);
    expect(tool(s, "t1")).toMatchObject({ title: "Edit a.ts", kind: "edit", status: "in_progress" } satisfies Partial<ChatToolCall>);
  });

  it("keeps the plan, commands and mode from their updates", () => {
    const s = run([
      update({ sessionUpdate: "plan", entries: [{ content: "a", status: "pending" }] }),
      update({ sessionUpdate: "plan", entries: [{ content: "a", status: "completed" }] }),
      update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "init" }] }),
      update({ sessionUpdate: "current_mode_update", currentModeId: "plan" }),
    ]);
    expect(s.plan).toEqual([{ content: "a", status: "completed" }]);
    expect(s.commands).toEqual([{ name: "init" }]);
    expect(s.currentModeId).toBe("plan");
  });

  it("goes busy -> waiting -> busy -> idle around a permission", () => {
    let s = run([{ kind: "user", seq: next(), at: 0, text: "fai" }]);
    expect(s.status).toBe("busy");
    s = run([{ kind: "permission", seq: next(), at: 0, requestId: "r1", toolCall: { toolCallId: "t" }, options: [] }], s);
    expect(s.status).toBe("waiting");
    s = run([{ kind: "permissionResolved", seq: next(), at: 0, requestId: "r1", optionId: "allow" }], s);
    expect(s.status).toBe("busy");
    expect(s.items.find((i) => i.type === "permission")).toMatchObject({ resolved: "allow" });
    s = run([{ kind: "turnEnd", seq: next(), at: 0, stopReason: "end_turn" }], s);
    expect(s.status).toBe("idle");
  });

  it("goes waiting while a question is open, then records the answer", () => {
    const schema = { properties: { question_0: { type: "string", oneOf: [{ const: "A", title: "A" }] } } };
    let s = run([{ kind: "user", seq: next(), at: 0, text: "fai" }]);
    s = run([{ kind: "ask", seq: next(), at: 0, requestId: "q1", message: "Quale?", schema }], s);
    expect(s.status).toBe("waiting");
    expect(s.items.find((i) => i.type === "ask")).toMatchObject({ id: "ask-q1", questions: [{ key: "question_0", text: "Quale?" }] });
    s = run([{ kind: "askResolved", seq: next(), at: 0, requestId: "q1", action: "accept", content: { question_0: "A" } }], s);
    expect(s.status).toBe("busy");
    expect(s.items.find((i) => i.type === "ask")).toMatchObject({ resolved: { action: "accept", content: { question_0: "A" } } });
  });

  it("round-trips an OpenCode question with its original answer key and value", () => {
    const schema = { properties: {
      q0: { type: "string", title: "Direction", description: "How should we proceed?", oneOf: [{ const: "continue (Recommended)", title: "Continue (Recommended)" }] },
      q0_custom: { type: "string" },
    } };
    let s = run([
      { kind: "user", seq: next(), at: 0, text: "Proceed" },
      { kind: "ask", seq: next(), at: 0, requestId: "opencode-q", message: "Questions", schema },
    ]);
    const ask = s.items.find((i) => i.type === "ask");
    if (!ask || ask.type !== "ask") throw new Error("missing question");
    expect(ask.questions).toMatchObject([{ key: "q0", text: "How should we proceed?", options: [{ label: "Continue" }] }]);
    const content = buildAskContent(ask.questions, [{ picked: [0], custom: "" }]);
    expect(content).toEqual({ q0: "continue (Recommended)" });
    s = run([{ kind: "askResolved", seq: next(), at: 0, requestId: "opencode-q", action: "accept", content }], s);
    expect(s.status).toBe("busy");
    expect(s.items.find((i) => i.type === "ask")).toMatchObject({ resolved: { action: "accept", content } });
  });

  it("marks a question still open at exit as cancelled", () => {
    const s = run([
      { kind: "ask", seq: next(), at: 0, requestId: "q", message: "?", schema: {} },
      { kind: "exit", seq: next(), at: 0, code: null },
    ]);
    expect(s.items.find((i) => i.type === "ask")).toMatchObject({ resolved: { action: "cancel" } });
  });

  it("exits for good", () => {
    const s = run([{ kind: "exit", seq: next(), at: 0, code: 1 }, chunk("agent_message_chunk", "late")]);
    expect(s.status).toBe("exited");
  });

  it("marks permission requests still open at exit as cancelled, and keeps answered ones", () => {
    const s = run([
      { kind: "user", seq: next(), at: 0, text: "fai" },
      { kind: "permission", seq: next(), at: 0, requestId: "a", toolCall: { toolCallId: "t" }, options: [] },
      { kind: "permissionResolved", seq: next(), at: 0, requestId: "a", optionId: "allow" },
      { kind: "permission", seq: next(), at: 0, requestId: "b", toolCall: { toolCallId: "t" }, options: [] },
      { kind: "exit", seq: next(), at: 0, code: null },
    ]);
    const perms = s.items.filter((i) => i.type === "permission");
    expect(perms.map((p) => (p.type === "permission" ? p.resolved : "x"))).toEqual(["allow", null]);
    expect(s.status).toBe("exited");
    expect(s.turnActive).toBe(false);
  });

  it("says why a turn stopped when it did not just finish or get cancelled", () => {
    const end = (stopReason: string): ChatEvent => ({ kind: "turnEnd", seq: next(), at: 0, stopReason });
    const s = run([end("end_turn"), end("cancelled"), end(""), end("max_tokens"), end("max_turn_requests"), end("refusal"), end("something_new")]);
    expect(s.items.map((i) => (i.type === "stop" ? i.reason : i.type))).toEqual(["max_tokens", "max_turn_requests", "refusal", "something_new"]);
    expect(new Set(s.items.map((i) => i.id)).size).toBe(4);
    expect(s.status).toBe("idle");
    expect(["max_tokens", "max_turn_requests", "refusal", "something_new"].map(stopKind)).toEqual(["maxTokens", "maxTurnRequests", "refusal", "other"]);
  });

  it("shows the backend's skipped-message warning as a notice in the conversation", () => {
    const s = run([{ kind: "ext", seq: next(), at: 0, method: "_flowcode/warning", params: { message: "x" } }]);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ type: "stop", reason: "message_skipped" });
    expect(stopKind("message_skipped")).toBe("skipped");
  });

  describe("compaction", () => {
    const comp = (u: Record<string, unknown>, at = 0): ChatEvent => ({ kind: "update", seq: next(), at, update: { sessionUpdate: "compaction_update", compactionId: "c1", ...u } });
    const summaryChunk = (text: string): ChatEvent => update({ sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text } });
    const item = (s: ChatModelState) => s.items.find((i) => i.type === "compaction");

    it("creates the item on the first update and finishes it on the next", () => {
      const s1 = run([comp({ status: "in_progress" }, 5)]);
      expect(item(s1)).toMatchObject({ id: "compaction:c1", status: "in_progress", summary: "", at: 5, manual: false });
      const s2 = run([comp({ status: "completed", summary: [{ type: "text", text: "Done " }, { type: "text", text: "well" }] })], s1);
      expect(s2.items).toHaveLength(1);
      expect(item(s2)).toMatchObject({ status: "completed", summary: "Done well", at: 5 });
    });

    it("streams the summary through chunks, creating the item if needed", () => {
      const s = run([summaryChunk("Hel"), summaryChunk("lo")]);
      expect(item(s)).toMatchObject({ status: "in_progress", summary: "Hello" });
    });

    it("keeps the settled status on a duplicate terminal or a late in_progress", () => {
      const s = run([comp({ status: "completed" }), comp({ status: "in_progress" }), comp({ status: "completed" })]);
      expect(s.items).toHaveLength(1);
      expect(item(s)).toMatchObject({ status: "completed" });
    });

    it("keeps the streamed summary when the terminal update carries none", () => {
      const s = run([summaryChunk("kept"), comp({ status: "completed" })]);
      expect(item(s)).toMatchObject({ status: "completed", summary: "kept" });
    });

    it("is manual when the last user message is /compact", () => {
      const user = (text: string): ChatEvent => ({ kind: "user", seq: next(), at: 0, text });
      expect(item(run([user("hi"), comp({ status: "in_progress" })]))).toMatchObject({ manual: false });
      expect(item(run([user("hi"), user("  /compact keep this"), comp({ status: "in_progress" })]))).toMatchObject({ manual: true });
    });

    it("records the error of a failed compaction", () => {
      const s = run([comp({ status: "in_progress" }), comp({ status: "failed", error: "prompt too long" })]);
      expect(item(s)).toMatchObject({ status: "failed", error: "prompt too long" });
    });

    it("keeps unchanged items by reference", () => {
      const s1 = run([chunk("agent_message_chunk", "a"), comp({ status: "in_progress" })]);
      const s2 = run([comp({ status: "completed" })], s1);
      expect(s2.items[0]).toBe(s1.items[0]);
    });

    it("clears the retry notice", () => {
      const base = { ...settleChat(initialChat()), notice: { kind: "retrying" as const, category: "x", detail: "" } };
      expect(run([comp({ status: "in_progress" })], base).notice).toBeNull();
    });
  });

  it("times the turn from the event, counts streamed characters, and clears it at turnEnd", () => {
    const at = (ev: ChatEvent, t: number): ChatEvent => ({ ...ev, at: t });
    let s = run([at({ kind: "user", seq: next(), at: 0, text: "a" }, 5000)]);
    expect(s.turn).toEqual({ startedAt: 5000, outChars: 0 });
    s = run([at(chunk("agent_thought_chunk", "abc"), 5100), at(chunk("agent_message_chunk", "de"), 5200)], s);
    expect(s.turn).toEqual({ startedAt: 5000, outChars: 5 });
    s = run([{ kind: "turnEnd", seq: next(), at: 6000, stopReason: "end_turn" } as ChatEvent], s);
    expect(s.turn).toBeNull();
  });

  it("starts the turn at the first update when joined mid-way", () => {
    // Joining a running turn (a phone opening a busy chat) marks the model busy without a turn start; the next update times it.
    const joined: ChatModelState = { ...settleChat(initialChat()), turnActive: true, status: "busy" };
    const s = run([{ ...chunk("agent_message_chunk", "hello"), at: 7000 }], joined);
    expect(s.turn).toEqual({ startedAt: 7000, outChars: 5 });
    expect(settleChat(s).turn).toBeNull();
  });

  // The replay of a resumed session's history arrives while "starting": it must never leave the chat busy.
  it("does not start a turn from replayed history", () => {
    const replayed = run([
      chunk("user_message_chunk", "ciao"),
      chunk("agent_message_chunk", "risposta"),
      update({ sessionUpdate: "tool_call", toolCallId: "h1", title: "Read", status: "completed" }),
      update({ sessionUpdate: "plan", entries: [{ content: "a", status: "pending" }] }),
    ], initialChat());
    const s = settleChat(replayed);
    expect(s.turnActive).toBe(false);
    expect(s.status).toBe("idle");
    expect(s.turn).toBeNull();
    expect(s.items.map((i) => i.type)).toEqual(["user", "agent", "tool"]);
  });

  it("starts a turn when the backend says the agent began one by itself, ended by turnEnd", () => {
    const autonomous = (at: number): ChatEvent => ({ kind: "ext", seq: next(), at, method: AUTONOMOUS_EXT_METHOD, params: {} });
    let s = run([chunk("agent_message_chunk", "ping"), autonomous(40)]);
    expect(s.status).toBe("busy");
    expect(s.turnActive).toBe(true);
    expect(s.turn?.startedAt).toBe(40);
    s = run([update({ sessionUpdate: "tool_call", toolCallId: "a1", status: "in_progress" })], s);
    expect(s.status).toBe("busy");
    s = run([{ kind: "turnEnd", seq: next(), at: 0, stopReason: "end_turn" }], s);
    expect(s.status).toBe("idle");
    expect(s.turn).toBeNull();
    // Agent output alone opens nothing: only the backend, which also closes it, decides.
    expect(run([chunk("agent_message_chunk", "stray")]).status).toBe("idle");
    expect(applyEvents(settleChat(initialChat()), [chunk("agent_message_chunk", "ping"), autonomous(1)]).status).toBe("busy");
  });

  it("does not start a turn from housekeeping updates or a subagent's output", () => {
    const meta = { _meta: { claudeCode: { parentToolUseId: "toolu_1" } } };
    for (const s of [
      run([update({ sessionUpdate: "usage_update", used: 1, size: 2 })]),
      run([update({ sessionUpdate: "available_commands_update", availableCommands: [] })]),
      run([update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sub" }, ...meta })]),
      run([update({ sessionUpdate: "tool_call", toolCallId: "s1", status: "pending", ...meta })]),
      applyEvents(settleChat(initialChat()), [update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sub" }, ...meta })]),
    ]) {
      expect(s.status).toBe("idle");
      expect(s.turnActive).toBe(false);
    }
  });

  it("stays busy through a turn started here until its turnEnd", () => {
    let s = run([{ kind: "user", seq: next(), at: 10, text: "vai" }, chunk("agent_message_chunk", "ok"), update({ sessionUpdate: "tool_call", toolCallId: "t9", status: "in_progress" })]);
    expect(s.status).toBe("busy");
    expect(s.turn?.startedAt).toBe(10);
    s = run([{ kind: "turnEnd", seq: next(), at: 0, stopReason: "end_turn" }], s);
    expect(s.status).toBe("idle");
    // A late update after the turn ended doesn't bring "busy" back.
    s = run([chunk("agent_message_chunk", " tardi")], s);
    expect(s.status).toBe("idle");
  });

  it("replaces only the item that changed, so unchanged items keep their identity", () => {
    const a = run([chunk("agent_message_chunk", "uno"), update({ sessionUpdate: "tool_call", toolCallId: "k", status: "pending" }), chunk("agent_message_chunk", "due")]);
    const b = run([chunk("agent_message_chunk", " tre")], a);
    expect(b.items[0]).toBe(a.items[0]);
    expect(b.items[1]).toBe(a.items[1]);
    expect(b.items[2]).not.toBe(a.items[2]);
    const c = run([update({ sessionUpdate: "tool_call_update", toolCallId: "k", status: "completed" })], b);
    expect(c.items[0]).toBe(b.items[0]);
    expect(c.items[2]).toBe(b.items[2]);
  });

  it("skips events at or below lastSeq", () => {
    const a = chunk("agent_message_chunk", "x");
    const once = run([a]);
    const twice = run([a, a], once);
    expect(twice.items).toEqual(once.items);
    expect(twice.lastSeq).toBe(a.seq);
  });

  it("shows a retrying notice until the agent makes progress again", () => {
    const user: ChatEvent = { kind: "user", seq: next(), at: 0, text: "a" };
    const retrying: ChatEvent = {
      kind: "ext",
      seq: next(),
      at: 0,
      method: "_session/retrying",
      params: { sessionId: "s", category: "rate_limited", detail: "HTTP 429" },
    };
    let s = run([user, retrying]);
    expect(s.notice).toEqual({ kind: "retrying", category: "rate_limited", detail: "HTTP 429" });
    expect(s.status).toBe("busy");
    s = run([chunk("agent_message_chunk", "ok")], s);
    expect(s.notice).toBeNull();
  });

  it("ignores a retry reported after the turn ended", () => {
    const s = run([
      { kind: "user", seq: next(), at: 0, text: "a" },
      { kind: "turnEnd", seq: next(), at: 0, stopReason: "cancelled" },
      { kind: "ext", seq: next(), at: 0, method: "_session/retrying", params: { category: "rate_limited" } },
    ]);
    expect(s.notice).toBeNull();
  });

  it("clears the retrying notice on turnEnd", () => {
    const s = run([
      { kind: "ext", seq: next(), at: 0, method: "_session/retrying", params: { category: "rate_limited" } },
      { kind: "turnEnd", seq: next(), at: 0, stopReason: "end_turn" },
    ]);
    expect(s.notice).toBeNull();
  });

  it("ignores other extension notifications", () => {
    const s = run([{ kind: "ext", seq: next(), at: 0, method: "_other", params: {} }]);
    expect(s.notice).toBeNull();
    expect(s.status).toBe("idle");
  });

  it("turns an error into a notice and stops the turn", () => {
    const s = run([{ kind: "user", seq: next(), at: 0, text: "a" }, { kind: "error", seq: next(), at: 0, message: "boom" }]);
    expect(s.items[1]).toMatchObject({ type: "error", message: "boom" });
    expect(s.status).toBe("idle");
  });
});

describe("local errors", () => {
  it("appends an error with a unique id and leaves lastSeq alone", () => {
    const base = run([{ kind: "user", seq: 500, at: 0, text: "a" }]);
    let s = applyLocalError(base, "uno");
    s = applyLocalError(s, "due");
    s = applyLocalError(s, "tre");
    expect(s.lastSeq).toBe(500);
    const errors = s.items.filter((i) => i.type === "error");
    expect(errors.map((e) => (e.type === "error" ? e.message : ""))).toEqual(["uno", "due", "tre"]);
    expect(new Set(errors.map((e) => e.id)).size).toBe(3);
    // The backend's next event still applies: a fractional local seq used to be able to swallow it.
    s = applyEvent(s, { kind: "update", seq: 501, at: 0, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "dopo" } } });
    expect(s.items[s.items.length - 1]).toMatchObject({ type: "agent", text: "dopo" });
  });

  it("does not change the turn", () => {
    const busy = run([{ kind: "user", seq: next(), at: 0, text: "a" }]);
    expect(applyLocalError(busy, "x").status).toBe("busy");
    expect(applyLocalError(settleChat(initialChat()), "x").status).toBe("idle");
  });

  it("shows the same failure once, whichever side reports it first", () => {
    const sent = run([{ kind: "user", seq: next(), at: 0, text: "a" }]);
    // The refused call first, then the backend's error event.
    let s = applyLocalError(sent, "boom");
    s = applyEvent(s, { kind: "error", seq: next(), at: 0, message: "boom" });
    expect(s.items.filter((i) => i.type === "error")).toHaveLength(1);
    expect(s.status).toBe("idle");
    // The event first, then the refused call.
    let t = applyEvent(sent, { kind: "error", seq: next(), at: 0, message: "boom" });
    t = applyLocalError(t, "boom");
    expect(t.items.filter((i) => i.type === "error")).toHaveLength(1);
    // A different message is a different error.
    expect(applyLocalError(t, "other").items.filter((i) => i.type === "error")).toHaveLength(2);
  });

  it("recognizes the backend's refusals by their prefix", () => {
    expect(isAgentBusy("agent_busy: the agent is working")).toBe(true);
    expect(isAgentBusy("boom agent_busy")).toBe(false);
    expect(isAgentExited("agent_exited")).toBe(true);
    expect(isAgentExited("agent_busy")).toBe(false);
  });
});

describe("mergeReplay", () => {
  const ev = (s: number, text = `e${s}`): ChatEvent => ({ kind: "update", seq: s, at: 0, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });

  it("sorts by seq and keeps each event once", () => {
    const merged = mergeReplay([ev(1), ev(2), ev(3)], [ev(3), ev(5), ev(4)]);
    expect(merged.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(mergeReplay([], [])).toEqual([]);
  });

  it("keeps the resumed history that live events arriving first would have hidden", () => {
    const past = [
      { kind: "update", seq: 1, at: 0, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "domanda" } } },
      ev(2, "risposta"),
    ] as ChatEvent[];
    const live = [ev(3, " e altro")];
    // The old order: live applied first raised lastSeq to 3 and the replay was skipped.
    const lost = [...live, ...past].reduce(applyEvent, initialChat());
    expect(lost.items).toHaveLength(1);
    const kept = settleChat(mergeReplay(past, live).reduce(applyEvent, initialChat()));
    expect(kept.items.map((i) => ("text" in i ? i.text : ""))).toEqual(["domanda", "risposta e altro"]);
    expect(kept.status).toBe("idle");
  });
});

describe("lineDiff", () => {
  it("lists all lines as added for a new file", () => {
    expect(lineDiff(null, "a\nb\n")).toEqual([
      { type: "add", text: "a" },
      { type: "add", text: "b" },
    ]);
  });

  it("marks changed lines and keeps the common ones", () => {
    expect(lineDiff("a\nb\nc", "a\nB\nc")).toEqual([
      { type: "ctx", text: "a" },
      { type: "del", text: "b" },
      { type: "add", text: "B" },
      { type: "ctx", text: "c" },
    ]);
  });

  it("handles an emptied file", () => {
    expect(lineDiff("a", "")).toEqual([{ type: "del", text: "a" }]);
  });

  it("falls back to the first 200 additions on big inputs", () => {
    const big = Array.from({ length: 500 }, (_, i) => `l${i}`).join("\n");
    const rows = lineDiff("x", big);
    expect(rows).toHaveLength(200);
    expect(rows.every((r) => r.type === "add")).toBe(true);
  });
});

describe("forward compatibility", () => {
  it("ignores an event kind it does not know", () => {
    const state = applyEvent(initialChat(), { seq: 1, at: 0, kind: "fromTheFuture" } as unknown as ChatEvent);
    expect(state.items).toEqual([]);
    expect(state.lastSeq).toBe(1);
  });
});

describe("prompt echo", () => {
  it("drops user chunks echoing a prompt sent from this app", () => {
    let n = 1000;
    const s = [
      { kind: "user", seq: ++n, at: 0, text: "Rispondi solo OK" },
      { kind: "update", seq: ++n, at: 0, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Rispondi solo OK" } } },
      { kind: "update", seq: ++n, at: 0, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } } },
    ].reduce((st, ev) => applyEvent(st, ev as ChatEvent), settleChat(initialChat()));
    expect(s.items.map((i) => ("text" in i ? i.text : ""))).toEqual(["Rispondi solo OK", "OK"]);
  });

  it("still rebuilds replayed history from user chunks", () => {
    const s = applyEvent(initialChat(), { kind: "update", seq: 1, at: 0, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "ciao" } } } as ChatEvent);
    expect(s.items).toMatchObject([{ type: "user", text: "ciao" }]);
  });

  it("follows the model from the backend's event and from config option updates", () => {
    expect(initialChat().currentModelId).toBeNull();
    let s = run([{ kind: "ext", seq: next(), at: 0, method: MODEL_EXT_METHOD, params: { currentModelId: "opus", availableModels: [] } }]);
    expect(s.currentModelId).toBe("opus");
    // Junk leaves it alone.
    s = run([{ kind: "ext", seq: next(), at: 0, method: MODEL_EXT_METHOD, params: { currentModelId: 3 } }], s);
    expect(s.currentModelId).toBe("opus");
    s = run([update({ sessionUpdate: "config_option_update", configOptions: [{ id: "llm", category: "model", type: "select", currentValue: "haiku", options: [] }] })], s);
    expect(s.currentModelId).toBe("haiku");
    s = run([update({ sessionUpdate: "config_option_update", configOptions: [{ id: "mode", category: "mode", currentValue: "plan" }] })], s);
    expect(s.currentModelId).toBe("haiku");
    // Not an event of a turn: the status doesn't move.
    expect(s.status).toBe("idle");
  });

  it("finds the model among config options", () => {
    expect(configModelValue([{ id: "mode", category: "mode", currentValue: "a" }, { id: "x", category: "model", currentValue: "m1" }])).toBe("m1");
    expect(configModelValue([{ id: "model", currentValue: "m2" }])).toBe("m2");
    expect(configModelValue([{ id: "model", category: "mode", currentValue: "m2" }, { id: "y", category: "model", currentValue: "m3" }])).toBe("m3");
    expect(configModelValue([{ id: "model", currentValue: 4 }])).toBeNull();
    expect(configModelValue([null, "x"])).toBeNull();
    expect(configModelValue({ id: "model" })).toBeNull();
    expect(configModelValue(undefined)).toBeNull();
  });

  it("offers a model choice only between two or more, the live model first", () => {
    const models = { currentModelId: "a", availableModels: [{ modelId: "a", name: "A" }, { modelId: "b", name: "B" }] };
    expect(liveModels(models, null)).toBe(models);
    expect(liveModels(models, "a")).toBe(models);
    expect(liveModels(models, "b")?.currentModelId).toBe("b");
    expect(liveModels({ currentModelId: "a", availableModels: [{ modelId: "a", name: "A" }] }, null)).toBeNull();
    expect(liveModels(null, "b")).toBeNull();
  });
});

describe("merged replay chunks", () => {
  const text = (s: number, t: string): ChatEvent => ({ kind: "update", seq: s, at: 0, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } } });

  it("keeps only live events newer than the replay: a merged entry already holds the older chunks", () => {
    // The log merged chunks 10..12 into one entry with the last chunk's seq; the listener caught 10, 11 and 13 live.
    const past = [{ kind: "user", seq: 9, at: 0, text: "q" } as ChatEvent, text(12, "abc")];
    const live = [text(10, "a"), text(11, "b"), text(13, "d")];
    const merged = mergeReplay(past, live);
    expect(merged.map((e) => e.seq)).toEqual([9, 12, 13]);
    const s = merged.reduce(applyEvent, initialChat());
    expect(s.items.map((i) => ("text" in i ? i.text : ""))).toEqual(["q", "abcd"]);
  });

  it("takes every live event when the replay is empty", () => {
    expect(mergeReplay([], [text(2, "b"), text(1, "a")]).map((e) => e.seq)).toEqual([1, 2]);
  });
});

describe("the thinking levels from events", () => {
  const ext = (params: unknown): ChatEvent => ({ kind: "ext", seq: next(), at: 0, method: THOUGHT_EXT_METHOD, params });
  const levels = { currentId: "high", available: [{ id: "low", name: "Low" }, { id: "high", name: "High", description: "Thinks a lot" }] };

  it("is unknown until an event says, then follows `_flowcode/thought`", () => {
    expect(initialChat().thought).toBeUndefined();
    let s = run([ext(levels)]);
    expect(s.thought).toEqual(levels);
    // The levels change with the model.
    s = run([ext({ currentId: "max", available: [...levels.available, { id: "max", name: "Max" }] })], s);
    expect(s.thought?.available).toHaveLength(3);
    expect(s.thought?.currentId).toBe("max");
    // Not offered any more.
    s = run([ext({ currentId: null, available: [] })], s);
    expect(s.thought).toBeNull();
  });

  it("ignores junk and keeps the announced one holding until an event says", () => {
    const s = run([ext("x"), ext({ currentId: "low" })]);
    expect(s.thought).toBeUndefined();
    expect(liveThought(s.thought !== undefined ? s.thought : levels)).toBe(levels);
  });

  it("offers a choice only with two levels or more, and normalizes defensively", () => {
    expect(liveThought(levels)).toBe(levels);
    expect(liveThought({ currentId: "a", available: [{ id: "a", name: "A" }] })).toBeNull();
    expect(liveThought(null)).toBeNull();
    expect(normalizeThought({ available: [{ id: "a", name: "A" }, { name: "no id" }, null] })).toEqual({ currentId: "a", available: [{ id: "a", name: "A" }] });
    expect(normalizeThought({ currentId: "a", available: [] })).toBeNull();
    expect(normalizeThought(5)).toBeNull();
  });
});

describe("the model list from events", () => {
  const ext = (params: unknown): ChatEvent => ({ kind: "ext", seq: next(), at: 0, method: MODEL_EXT_METHOD, params });
  const two = { currentModelId: "a", availableModels: [{ modelId: "a", name: "A" }, { modelId: "b", name: "B" }] };

  it("is unknown until an event says, then follows `_flowcode/model`", () => {
    expect(initialChat().models).toBeUndefined();
    let s = run([ext(two)]);
    expect(s.models).toEqual(two);
    expect(s.currentModelId).toBe("a");
    s = run([ext({ currentModelId: "b", availableModels: [...two.availableModels, { modelId: "c", name: "C" }] })], s);
    expect(s.models?.availableModels).toHaveLength(3);
    expect(s.currentModelId).toBe("b");
    // No model to choose any more.
    s = run([ext({ currentModelId: null, availableModels: [] })], s);
    expect(s.models).toBeNull();
    expect(s.currentModelId).toBe("b");
  });

  it("reads the list from a config option update when it carries one", () => {
    const s = run([
      update({
        sessionUpdate: "config_option_update",
        configOptions: [
          { id: "llm", category: "model", type: "select", currentValue: "y", options: [{ value: "x", name: "X" }, { group: "g", name: "Group", options: [{ value: "y", name: "Y", description: "fast" }] }] },
        ],
      }),
    ]);
    expect(s.currentModelId).toBe("y");
    expect(s.models).toEqual({ currentModelId: "y", availableModels: [{ modelId: "x", name: "X" }, { modelId: "y", name: "Y", description: "fast", group: "Group" }] });
    expect(liveModels(s.models, s.currentModelId)?.currentModelId).toBe("y");
  });

  it("drops Claude's Default row in favour of the model it names", () => {
    const options = (current: string, named: string) => [
      { id: "model", category: "model", type: "select", currentValue: current, options: [{ value: "default", name: "Default (recommended)", description: named }, { value: "opus", name: "Opus 5.6" }, { value: "sonnet", name: "Sonnet 5.6" }] },
    ];
    const s = run([update({ sessionUpdate: "config_option_update", configOptions: options("default", "Opus 5.6") })]);
    expect(s.currentModelId).toBe("opus");
    expect(s.models?.availableModels.map((m) => m.modelId)).toEqual(["opus", "sonnet"]);
    expect(configModels(options("sonnet", "Opus 5.6"))?.currentModelId).toBe("sonnet");
    // Nobody else stands for it: the row stays.
    expect(configModels(options("default", "claude-something-new"))).toMatchObject({ currentModelId: "default", availableModels: { length: 3 } });
  });

  it("normalizes the backend's models and config options defensively", () => {
    expect(normalizeModels({ availableModels: [{ modelId: "a", name: "A" }, { name: "no id" }, null] })).toEqual({ currentModelId: "a", availableModels: [{ modelId: "a", name: "A" }] });
    expect(normalizeModels({ currentModelId: "a", availableModels: [] })).toBeNull();
    expect(normalizeModels("x")).toBeNull();
    expect(configModels([{ id: "model", type: "toggle", currentValue: "a", options: [{ value: "a" }] }])).toBeNull();
    expect(configModels([{ id: "model", currentValue: "a", options: [{ value: "a" }] }])).toEqual({ currentModelId: "a", availableModels: [{ modelId: "a", name: "a" }] });
    expect(configModels([{ id: "model", currentValue: "a" }])).toBeNull();
    expect(configModels(undefined)).toBeNull();
  });
});

describe("forceCancels", () => {
  it("interrupts a running turn or a prompt still on its way, nothing else", () => {
    expect(forceCancels("busy", false)).toBe(true);
    expect(forceCancels("waiting", false)).toBe(true);
    expect(forceCancels("idle", true)).toBe(true);
    expect(forceCancels("idle", false)).toBe(false);
    expect(forceCancels("exited", false)).toBe(false);
  });
});

describe("local error ids", () => {
  it("stay unique even when the oldest items were dropped", () => {
    const a = applyLocalError(settleChat(initialChat()), "one");
    const b = applyLocalError({ ...a, items: [] }, "two");
    expect(a.items[0].id).not.toBe(b.items[0].id);
  });
});

describe("subagent tool calls", () => {
  it("records the parent launch and the tool name from _meta, keeping them through later updates", () => {
    const state = run([
      update({ sessionUpdate: "tool_call", toolCallId: "l", title: "Explore", rawInput: { subagent_type: "Explore" }, _meta: { claudeCode: { toolName: "Agent" } } }),
      update({ sessionUpdate: "tool_call", toolCallId: "c", title: "Read x", _meta: { claudeCode: { parentToolUseId: "l", toolName: "Read" } } }),
      update({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed", _meta: { claudeCode: { toolName: "Read" } } }),
    ]);
    expect(tool(state, "c")).toMatchObject({ parentToolUseId: "l", status: "completed" });
    expect(tool(state, "l")).toMatchObject({ toolName: "Agent" });
  });

  it("times a subagent launch and leaves other calls alone", () => {
    const at = (u: Record<string, unknown>, t: number): ChatEvent => ({ kind: "update", seq: next(), at: t, update: { sessionUpdate: "x", ...u } });
    const state = run([
      at({ sessionUpdate: "tool_call", toolCallId: "l", _meta: { claudeCode: { toolName: "Task" } } }, 100),
      at({ sessionUpdate: "tool_call_update", toolCallId: "l", status: "completed" }, 5100),
      at({ sessionUpdate: "tool_call", toolCallId: "r", status: "pending" }, 200),
      at({ sessionUpdate: "tool_call_update", toolCallId: "r", status: "completed" }, 300),
    ]);
    expect(tool(state, "l")).toMatchObject({ startedAt: 100, endedAt: 5100 });
    expect(tool(state, "r")?.startedAt).toBeUndefined();
  });
});


describe("native subagents (ACP subagent_update)", () => {
  const at = (u: Record<string, unknown>, t: number): ChatEvent => ({ kind: "update", seq: next(), at: t, update: { sessionUpdate: "x", ...u } });
  const started = (): ChatModelState =>
    run([
      at({ sessionUpdate: "subagent_update", sessionId: "kid", title: "general-purpose", description: "Reply hello", state: { state: "running" } }, 100),
      at({ sessionUpdate: "session_message", messageId: "L", senderSessionId: "main", recipientSessionId: "kid", content: [{ type: "text", text: "say hello" }] }, 110),
    ]);

  it("builds the launch from subagent_update + the session_message that names its id", () => {
    const state = started();
    expect(tool(state, "L")).toMatchObject({
      toolName: "Agent", status: "in_progress", title: "Reply hello", startedAt: 110, subagentSessionId: "kid",
      rawInput: { subagent_type: "general-purpose", prompt: "say hello" },
    });
    expect(state.nativeSubagents).toEqual({});
  });

  it("shows nothing before the launch id is known, and ignores the child's copy of the message", () => {
    const pending = run([at({ sessionUpdate: "subagent_update", sessionId: "kid", title: "t", state: { state: "running" } }, 1)]);
    expect(pending.items).toEqual([]);
    const first = started();
    const state = run([at({ sessionUpdate: "session_message", messageId: "L", senderSessionId: "main", recipientSessionId: "kid", content: [] }, 2)], first);
    expect(state.items.filter((i) => i.type === "tool")).toHaveLength(1);
  });

  it("completes on idle, re-opens when woken and takes the reply as the report", () => {
    let state = started();
    state = run([at({ sessionUpdate: "subagent_update", sessionId: "kid", state: { state: "idle", stopReason: "end_turn" } }, 500)], state);
    expect(tool(state, "L")).toMatchObject({ status: "completed", endedAt: 500 });
    state = run([at({ sessionUpdate: "subagent_update", sessionId: "kid", state: { state: "running" } }, 600)], state);
    expect(tool(state, "L")?.status).toBe("in_progress");
    expect(tool(state, "L")?.endedAt).toBeUndefined();
    state = run(
      [
        at({ sessionUpdate: "session_message", messageId: "L:reply", senderSessionId: "kid", recipientSessionId: "main", content: [{ type: "text", text: "hello" }] }, 700),
        at({ sessionUpdate: "subagent_update", sessionId: "kid", state: { state: "failed" } }, 800),
      ],
      state,
    );
    expect(tool(state, "L")).toMatchObject({ status: "failed", content: [{ content: { text: "hello" } }] });
  });

  it("keeps working through requires_action, fails on an error idle and closes on exit (v2)", () => {
    let state = started();
    state = run([at({ sessionUpdate: "subagent_update", sessionId: "kid", state: { state: "requires_action" } }, 200)], state);
    expect(tool(state, "L")?.status).toBe("in_progress");
    state = run([at({ sessionUpdate: "subagent_update", sessionId: "kid", state: { state: "idle", stopReason: "error" } }, 300)], state);
    expect(tool(state, "L")).toMatchObject({ status: "failed", endedAt: 300 });
    state = run([at({ sessionUpdate: "subagent_update", sessionId: "kid", state: { state: "running" } }, 400)], state);
    state = run([{ kind: "exit", seq: next(), at: 900 } as ChatEvent], state);
    expect(tool(state, "L")).toMatchObject({ status: "failed", endedAt: 900 });
  });
});

describe("delegation events", () => {
  const ext = (method: string, params: unknown, s = next()): ChatEvent => ({ kind: "ext", seq: s, at: 0, method, params });
  const delegate = (taskId: string, extra: Record<string, unknown> = {}) =>
    ext("_flowcode/delegate", { taskId, childChatId: `c-${taskId}`, agent: "codex", title: `Task ${taskId}`, prompt: "do it", status: "running", startedAt: 1000, steps: 0, ...extra });
  const delegates = (state: ChatModelState) => state.items.filter((i) => i.type === "delegate");

  it("keeps the latest state per task, in the place the task first appeared", () => {
    const s = run([delegate("a"), chunk("agent_message_chunk", "intanto"), delegate("b"), delegate("a", { status: "done", steps: 4, result: "fatto\nbene", endedAt: 5000 })]);
    expect(s.items.map((i) => i.id)).toEqual(["delegate-a", "agent-" + (s.items[1] as { id: string }).id.split("-")[1], "delegate-b"]);
    const a = s.items[0];
    expect(a).toMatchObject({ type: "delegate", delegate: { taskId: "a", status: "done", steps: 4, result: "fatto\nbene", endedAt: 5000, childChatId: "c-a" } });
    expect(delegates(s)).toHaveLength(2);
  });

  it("keeps the child's session id when the event has one", () => {
    const s = run([delegate("a"), delegate("a", { childSessionId: "sess-1" })]);
    expect(s.items.find((i) => i.type === "delegate")).toMatchObject({ delegate: { childSessionId: "sess-1" } });
    expect(JSON.stringify(run([delegate("b")]).items[0])).not.toContain("childSessionId");
  });

  it("ignores a delegate event that names no task or child", () => {
    expect(delegates(run([ext("_flowcode/delegate", { title: "x" })]))).toHaveLength(0);
  });

  it("does not make the chat wait or start a turn", () => {
    const s = run([delegate("a", { status: "waiting_for_user" })]);
    expect(s.status).toBe("idle");
    expect(s.turnActive).toBe(false);
  });

  it("queues a child's requests and drops them once resolved", () => {
    const permission = ext("_flowcode/delegate_request", { taskId: "a", childChatId: "c-a", agent: "codex", title: "T", kind: "permission", requestId: 7, toolCall: { toolCallId: "t", title: "rm -rf" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] });
    const ask = ext("_flowcode/delegate_request", {
      taskId: "b", childChatId: "c-b", agent: "gemini", title: "U", kind: "ask", requestId: "r2", message: "Which?",
      schema: { type: "object", properties: { question_0: { type: "string", oneOf: [{ const: "A" }, { const: "B" }] } } },
    });
    let s = run([permission, ask, permission]);
    expect(s.delegateRequests.map((r) => [r.kind, r.requestId, r.childChatId])).toEqual([["permission", 7, "c-a"], ["ask", "r2", "c-b"]]);
    expect(s.delegateRequests[1].questions?.[0].options.map((o) => o.label)).toEqual(["A", "B"]);
    s = run([ext("_flowcode/delegate_request_resolved", { taskId: "a", childChatId: "c-a", requestId: 7 })], s);
    expect(s.delegateRequests.map((r) => r.requestId)).toEqual(["r2"]);
  });

  it("tells apart requests of two children that share a request id", () => {
    const request = (child: string) => ext("_flowcode/delegate_request", { taskId: child, childChatId: child, kind: "permission", requestId: 1, options: [] });
    let s = run([request("c-a"), request("c-b")]);
    expect(s.delegateRequests.map((r) => r.childChatId)).toEqual(["c-a", "c-b"]);
    s = run([ext("_flowcode/delegate_request_resolved", { taskId: "c-a", childChatId: "c-a", requestId: 1 })], s);
    expect(s.delegateRequests.map((r) => r.childChatId)).toEqual(["c-b"]);
  });

  it("drops the requests of a task that ended, and of an exited chat", () => {
    const request = (taskId: string, requestId: string) => ext("_flowcode/delegate_request", { taskId, childChatId: `c-${taskId}`, kind: "permission", requestId, options: [] });
    let s = run([request("a", "1"), request("b", "2"), delegate("a", { status: "cancelled" })]);
    expect(s.delegateRequests.map((r) => r.requestId)).toEqual(["2"]);
    s = run([{ kind: "exit", seq: next(), at: 0, code: 0 }], s);
    expect(s.delegateRequests).toEqual([]);
  });

  it("does not revive a cancelled task or its requests when a stale reader event arrives", () => {
    const s = run([
      delegate("a", { status: "cancelled" }),
      delegate("a", { status: "running" }),
      ext("_flowcode/delegate_request", { taskId: "a", childChatId: "c-a", kind: "permission", requestId: 1, options: [] }),
    ]);
    const item = s.items.find((i) => i.type === "delegate");
    expect(item?.type === "delegate" && item.delegate.status).toBe("cancelled");
    expect(s.delegateRequests).toEqual([]);
  });

  it("reads the task a child chat was given", () => {
    const s = run([ext("_flowcode/task", { taskId: "a", parentChatId: "p", parentAgent: "claude", parentTitle: null, prompt: "Fai X" })]);
    expect(s.task).toEqual({ taskId: "a", parentChatId: "p", parentAgent: "claude", parentTitle: null, prompt: "Fai X" });
    expect(initialChat().task).toBeNull();
  });
});

describe("chat scheduled resume", () => {
  const resumeEv = (params: Record<string, unknown>): ChatEvent => ({ kind: "ext", seq: next(), at: 5, method: RESUME_EXT_METHOD, params });
  const armed = { state: "armed", at: 1000, text: "continua", limitId: "L1" };

  it("starts without one", () => {
    expect(initialChat().resume).toBeNull();
    expect(initialChat().resumeLimitId).toBeNull();
  });

  it("holds an armed resume and remembers its limit", () => {
    const s = run([resumeEv(armed)]);
    expect(s.resume).toEqual({ at: 1000, text: "continua", limitId: "L1" });
    expect(s.resumeLimitId).toBe("L1");
  });

  it("clears it when cancelled or sent, keeping the limit", () => {
    for (const state of ["cancelled", "sent"]) {
      const s = run([resumeEv(armed), resumeEv({ ...armed, state })]);
      expect(s.resume).toBeNull();
      expect(s.resumeLimitId).toBe("L1");
    }
  });

  it("ignores malformed params", () => {
    const s = run([resumeEv({ state: "armed", at: "x", text: "a", limitId: "L1" }), resumeEv({ state: "nope", limitId: "L1" })]);
    expect(s.resume).toBeNull();
    expect(s.resumeLimitId).toBeNull();
  });

  it("drops it when the agent exits", () => {
    const s = run([resumeEv(armed), { kind: "exit", seq: next(), at: 0, code: 0 }]);
    expect(s.resume).toBeNull();
  });
});

describe("chat goal", () => {
  const goalEv = (goal: Record<string, unknown> | null, actions: string[] = ["clear"]): ChatEvent => ({ kind: "ext", seq: next(), at: 5, method: GOAL_EXT_METHOD, params: { goal, actions } });
  const g = (status: string, extra: Record<string, unknown> = {}) => ({ objective: "tests pass", status, setAt: 1, ...extra });

  it("keeps the goal and its controls", () => {
    const s = run([goalEv(g("active", { iterations: 2 }), ["pause", "resume", "clear", "bogus"])]);
    expect(s.goal).toMatchObject({ objective: "tests pass", status: "active", iterations: 2, durationMs: null });
    expect(s.goalActions).toEqual(["pause", "resume", "clear"]);
    expect(s.items).toEqual([]);
  });

  it("drops a malformed goal", () => {
    expect(run([goalEv(g("active")), goalEv({ objective: "", status: "active" })]).goal).toBeNull();
    expect(run([goalEv(g("weird"))]).goal).toBeNull();
  });

  it("marks the point where the goal was reached, once", () => {
    const s = run([goalEv(g("active")), chunk("agent_message_chunk", "done"), goalEv(g("complete", { durationMs: 60000, iterations: 3 })), goalEv(g("complete", { durationMs: 61000 }))]);
    expect(s.items.map((i) => i.type)).toEqual(["agent", "goal"]);
    expect(s.items[1]).toMatchObject({ type: "goal", status: "complete", objective: "tests pass", durationMs: 60000, iterations: 3, at: 5 });
    expect(s.goal?.status).toBe("complete");
  });

  it("marks a goal given up as impossible, and no marker when it is cleared", () => {
    expect(run([goalEv(g("active")), goalEv(g("failed", { reason: "no network" }))]).items).toMatchObject([{ type: "goal", status: "failed", reason: "no network" }]);
    const cleared = run([goalEv(g("active")), goalEv(null)]);
    expect(cleared.goal).toBeNull();
    expect(cleared.items).toEqual([]);
  });
});

describe("applyEvents (batch reducer)", () => {
  const ev = (s: number, u: Record<string, unknown>, at = 1000 + s): ChatEvent => ({ kind: "update", seq: s, at, update: { sessionUpdate: "x", ...u } });
  const text = (s: number, kind: string, t: string, parent?: string) => ev(s, { sessionUpdate: kind, content: { type: "text", text: t }, ...(parent ? { _meta: { claudeCode: { parentToolUseId: parent } } } : {}) });
  const call = (s: number, id: string, extra: Record<string, unknown> = {}) => ev(s, { sessionUpdate: "tool_call", toolCallId: id, title: id, kind: "read", status: "pending", ...extra });
  const upd = (s: number, id: string, extra: Record<string, unknown> = {}) => ev(s, { sessionUpdate: "tool_call_update", toolCallId: id, ...extra });
  const user = (s: number, t: string): ChatEvent => ({ kind: "user", seq: s, at: 1000 + s, text: t });
  const turnEnd = (s: number): ChatEvent => ({ kind: "turnEnd", seq: s, at: 1000 + s, stopReason: "end_turn" });
  const same = (events: ChatEvent[], from: ChatModelState = initialChat()) => {
    expect(applyEvents(from, events)).toEqual(events.reduce(applyEvent, from));
    // The input state is never touched.
    const frozen = structuredClone(from);
    applyEvents(from, events);
    expect(from).toEqual(frozen);
  };

  it("matches the reduce path on a plain conversation", () => {
    same([
      user(1, "hi"),
      text(2, "agent_thought_chunk", "hm"),
      text(3, "agent_thought_chunk", "m"),
      text(4, "agent_message_chunk", "Ciao "),
      text(5, "agent_message_chunk", "mondo"),
      call(6, "a"),
      upd(7, "a", { status: "in_progress" }),
      upd(8, "a", { status: "completed", rawOutput: "ok" }),
      text(9, "agent_message_chunk", "done"),
      turnEnd(10),
    ]);
  });

  it("matches with subagent streams and parallel tool calls interleaved", () => {
    same([
      user(1, "go"),
      call(2, "launch", { kind: "think", title: "Agent", _meta: { claudeCode: { toolName: "Agent" } } }),
      text(3, "agent_message_chunk", "main "),
      text(4, "agent_message_chunk", "sub ", "launch"),
      call(5, "child", { _meta: { claudeCode: { parentToolUseId: "launch" } } }),
      text(6, "agent_message_chunk", "more", "launch"),
      text(7, "agent_message_chunk", "main2"),
      upd(8, "child", { status: "completed" }),
      text(9, "agent_thought_chunk", "t", "launch"),
      upd(10, "launch", { status: "completed" }),
      turnEnd(11),
    ]);
  });

  it("matches out-of-order tool updates (update before its call, a call after its updates)", () => {
    same([
      user(1, "x"),
      upd(2, "late", { status: "in_progress", title: "Late" }),
      call(3, "late"),
      upd(4, "late", { status: "completed" }),
      call(5, "late", { status: "pending" }),
      upd(6, "exec", { kind: "execute", status: "in_progress" }),
      upd(7, "exec", { status: "completed" }),
    ]);
  });

  it("matches around events that take the slow path (permissions, images, ext, exit, user chunks, codex calls)", () => {
    same([
      user(1, "x"),
      text(2, "agent_message_chunk", "a"),
      { kind: "permission", seq: 3, at: 1, requestId: "r", toolCall: { toolCallId: "p" } as unknown as ChatToolCall, options: [] },
      text(4, "agent_message_chunk", "b"),
      ev(5, { sessionUpdate: "agent_message_chunk", content: { type: "image", flowcodeImageId: "i" } }),
      text(6, "agent_message_chunk", "c"),
      { kind: "permissionResolved", seq: 7, at: 1, requestId: "r", optionId: "o" },
      ev(8, { sessionUpdate: "plan", entries: [] }),
      call(9, "spawn", { title: "spawnAgent", rawInput: { senderThreadId: "m", receiverThreadIds: ["c1"] } }),
      call(10, "act", { rawInput: { activityKind: "started", agentThreadId: "c1", receiverThreadIds: ["c1"] } }),
      upd(11, "spawn", { status: "completed" }),
      text(12, "user_message_chunk", "echo"),
      text(13, "agent_thought_chunk", "z"),
      { kind: "exit", seq: 14, at: 1, code: 0 },
    ]);
  });

  it("matches on a replayed history (user chunks, no turn) and when events are already seen", () => {
    const history = [text(1, "user_message_chunk", "q"), text(2, "agent_message_chunk", "a"), call(3, "t"), upd(4, "t", { status: "completed" }), text(5, "user_message_chunk", "q2"), text(6, "agent_message_chunk", "b")];
    same(history);
    const part = history.slice(0, 3).reduce(applyEvent, initialChat());
    same(history, part);
    expect(applyEvents(part, history.slice(0, 3))).toBe(part);
  });

  it("matches while a turn runs (status, notice, turn stats)", () => {
    const base = [user(1, "x"), { kind: "ext", seq: 2, at: 1, method: "_session/retrying", params: { category: "rate", detail: "d" } } as ChatEvent];
    same([...base, text(3, "agent_message_chunk", "abc"), call(4, "t"), text(5, "agent_message_chunk", "de")]);
    // A joined mid-turn state: no `turn` yet, turn active.
    const joined = { ...initialChat(), status: "busy" as const, turnActive: true };
    same([text(1, "agent_message_chunk", "abc"), call(2, "t")], joined);
  });

  it("does not go quadratic: many chunks and tool calls fold quickly", () => {
    const events: ChatEvent[] = [user(1, "x")];
    for (let i = 0; i < 3000; i++) {
      events.push(call(2 + i * 3, `t${i}`), upd(3 + i * 3, `t${i}`, { status: "completed" }), text(4 + i * 3, "agent_message_chunk", "w"));
    }
    const start = performance.now();
    const model = applyEvents(initialChat(), events);
    expect(performance.now() - start).toBeLessThan(1500);
    expect(model.items.length).toBe(1 + 3000 * 2);
  });
});

describe("_flowcode/background", () => {
  const ext = (params: unknown): ChatEvent => ({ kind: "ext", seq: next(), at: 5, method: BACKGROUND_EXT_METHOD, params }) as ChatEvent;
  it("keeps the latest list whole, ignores a malformed one, and is null for chats that never got one", () => {
    expect(initialChat().background).toBeNull();
    const one = { toolCallId: "t1", terminalId: "t1", running: true, cancellable: true };
    const s1 = applyEvent(initialChat(), ext({ terminals: [one] }));
    expect(s1.background).toEqual([{ toolCallId: "t1", terminalId: "t1", running: true, exitCode: null, cancellable: true }]);
    const s2 = applyEvent(s1, ext({ terminals: [{ ...one, running: false, exitCode: 1, cancellable: false }, { nope: 1 }] }));
    expect(s2.background).toEqual([{ toolCallId: "t1", terminalId: "t1", running: false, exitCode: 1, cancellable: false }]);
    expect(applyEvent(s2, ext("junk")).background).toBe(s2.background);
  });
});

describe("agent notices", () => {
  it("shows a notice once per text, without opening a turn", () => {
    const warn = update({ sessionUpdate: "notice", severity: "warning", title: "[features].multi_agent is deprecated." });
    const s = run([warn, chunk("agent_message_chunk", "ciao"), warn, update({ sessionUpdate: "notice", severity: "info", title: "Model rerouted", description: "Switched from a to b." })]);
    const notices = s.items.filter((i) => i.type === "notice");
    expect(notices).toEqual([
      { type: "notice", id: expect.any(String), severity: "warning", title: "[features].multi_agent is deprecated." },
      { type: "notice", id: expect.any(String), severity: "info", title: "Model rerouted", description: "Switched from a to b." },
    ]);
    expect(run([warn]).status).toBe("idle");
    expect(run([update({ sessionUpdate: "notice", title: "  " })]).items).toEqual([]);
  });
  it("shows the agent's sleep until it is awake again, and ignores states it does not know", () => {
    const sleep = (state: unknown): ChatEvent => ({ kind: "ext", seq: next(), at: 0, method: HIBERNATION_EXT_METHOD, params: { state } });
    const asleep = run([sleep("hibernated")]);
    expect(asleep.hibernation).toBe("hibernated");
    expect(asleep.status).toBe("idle");
    expect(run([sleep("waking")], asleep).hibernation).toBe("waking");
    expect("hibernation" in run([sleep("awake")], asleep)).toBe(false);
    expect(run([sleep("future-state")], asleep).hibernation).toBe("hibernated");
    expect(run([{ kind: "ext", seq: next(), at: 0, method: HIBERNATION_EXT_METHOD, params: null }], asleep).hibernation).toBe("hibernated");
  });
});
