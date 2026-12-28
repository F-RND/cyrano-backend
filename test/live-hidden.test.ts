// Copyright 2026 Fimbriata R&D Services, LLC
// SPDX-License-Identifier: Apache-2.0

// Hiding the live session from connected assistants. Pinned here:
//
//  - `live_hidden` in the hello and the `session.live_visibility` frame both
//    set it, both ways, and only for the session they name;
//  - hello.ack repeats it only to a client that sent it (how a client tells a
//    server that knows the switch from one that doesn't);
//  - while hidden, the agent context read carries no transcript, state, notes
//    or matches, whatever it asks for and however long it was already waiting,
//    but still delivers what the user sent to an assistant on purpose;
//  - it outlives the end of the session, which can still be hidden after it
//    ended but not shown again, and nothing that writes the meta back
//    after waiting on something else undoes it;
//  - a client that never says anything about it sees no change at all.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveHiddenAfterFrame, SessionDO } from "../src/session-do.js";
import worker from "../src/index.js";
import type { Env } from "../src/env.js";

const SESSION_ID = "sess_hidden_1";
/** In every line, note and extraction below, so one search of a payload shows
 * whether anything leaked. */
const SECRET = "okafor";

class FakeStorage {
  readonly map = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return structuredClone(this.map.get(key)) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }
  async deleteAll(): Promise<void> {
    this.map.clear();
  }
  async list<T>(opts: { prefix?: string; start?: string; limit?: number; reverse?: boolean } = {}): Promise<Map<string, T>> {
    const keys = [...this.map.keys()]
      .filter((k) => !opts.prefix || k.startsWith(opts.prefix))
      .filter((k) => opts.start === undefined || k >= opts.start)
      .sort();
    if (opts.reverse) keys.reverse();
    return new Map(keys.slice(0, opts.limit).map((k) => [k, structuredClone(this.map.get(k)) as T]));
  }
  async setAlarm(): Promise<void> {}
  async deleteAlarm(): Promise<void> {}
  async transaction<T>(fn: (txn: FakeStorage) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

class FakeSocket {
  attachment: unknown = null;
  readonly sent: Array<{ type: string; [k: string]: unknown }> = [];
  serializeAttachment(v: unknown): void {
    this.attachment = structuredClone(v);
  }
  deserializeAttachment(): unknown {
    return this.attachment;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {}
}

type Identity = { kind: "operator" } | { kind: "user"; userId: string };

function makeSession(options: { identity?: Identity; registry?: (url: URL) => Promise<Response> } = {}) {
  const storage = new FakeStorage();
  const sockets: FakeSocket[] = [];
  const ctx = {
    storage,
    acceptWebSocket: (ws: FakeSocket) => sockets.push(ws),
    getWebSockets: () => sockets,
  } as unknown as DurableObjectState;
  const registry = {
    fetch: async (input: string) =>
      options.registry ? options.registry(new URL(input)) : Response.json({ ok: true }),
  };
  const env = {
    LLM_API_KEY: "sk-OURS",
    LLM_BASE_URL: "https://api.anthropic.com/v1",
    LLM_MODEL: "claude-haiku-4-5",
    AUTH_TOKEN: "op",
    REGISTRY_DO: { get: () => registry, idFromName: (n: string) => n },
  } as unknown as Env;
  const session = new SessionDO(ctx, env);

  function connect(): FakeSocket {
    const ws = new FakeSocket();
    ws.serializeAttachment({ identity: options.identity ?? { kind: "operator" } });
    sockets.push(ws);
    return ws;
  }
  async function frame(ws: FakeSocket, message: Record<string, unknown>): Promise<void> {
    await session.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(message));
  }
  async function hello(extra: Record<string, unknown> = {}, ws = connect()): Promise<FakeSocket> {
    await frame(ws, { type: "hello", session_id: SESSION_ID, retention: "24h", input_route: "built_in_mic", ...extra });
    return ws;
  }
  async function setHidden(ws: FakeSocket, hidden: unknown, session_id = SESSION_ID): Promise<void> {
    await frame(ws, { type: "session.live_visibility", session_id, hidden });
  }
  async function say(ws: FakeSocket, seq: number): Promise<void> {
    await frame(ws, {
      type: "transcript",
      segment: {
        session_id: SESSION_ID, seq, t_start: seq * 1000, t_end: seq * 1000 + 900,
        speaker: "OTHER", confidence: 1, text: `line ${seq} about ${SECRET}`, final: true,
      },
    });
  }
  async function request(path: string, init?: RequestInit): Promise<Response> {
    return session.fetch(new Request(`https://session${path}`, init));
  }
  async function contextText(query = ""): Promise<string> {
    const response = await request(`/agent/sessions/${SESSION_ID}/context${query}`);
    expect(response.status).toBe(200);
    return response.text();
  }
  async function context(query = ""): Promise<Record<string, any>> {
    return JSON.parse(await contextText(query));
  }
  /** Three lines of transcript, extracted state, and a filed note. */
  async function fill(ws: FakeSocket): Promise<void> {
    for (const seq of [1, 2, 3]) await say(ws, seq);
    const response = await request(`/agent/sessions/${SESSION_ID}/results`, {
      method: "POST",
      body: JSON.stringify({
        commitments: [{ text: `Finish the ${SECRET} set`, owner: "OTHER", inferred_deadline: null, confidence: 0.9, source_seq: 1 }],
        asks: [{ text: `Can you send the ${SECRET} answers today?`, confidence: 0.9, source_seq: 2 }],
        decisions: [{ text: `The ${SECRET} set counts double`, status: "decided", source_seq: 3 }],
        notes: [{ text: `Ask about ${SECRET}` }],
      }),
    });
    expect(response.status).toBe(200);
  }
  async function meta(): Promise<Record<string, unknown>> {
    return (await storage.get<Record<string, unknown>>("meta"))!;
  }
  return { session, storage, connect, hello, frame, setHidden, say, request, context, contextText, fill, meta };
}

const EMPTY_RANGE = {
  from: 0, to: 0, returned: 0, latest_seq: 0, earliest_seq: 0, total_stored: 0,
  has_more_before: false, has_more_after: false, truncated: false,
};

/** The whole payload of a hidden session, so an extra key fails too. */
function hiddenPayload(over: Record<string, unknown> = {}) {
  return {
    session_id: SESSION_ID,
    retention: "24h",
    ended: false,
    live_hidden: true,
    recent_segments: [],
    transcript_range: EMPTY_RANGE,
    transcript_notes: expect.any(String),
    hot_state: null,
    hot_state_lag_seq: null,
    open_asks_actionable: [],
    open_asks_filtered: [],
    session_notes: [],
    agent_messages: [],
    attachments: [],
    ...over,
  };
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  // The analysis has nothing to say in these tests, and must never reach a
  // real provider.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 400 })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("liveHiddenAfterFrame", () => {
  const shown = { session_id: "sess-a" };
  const hidden = { session_id: "sess-a", live_hidden: true };

  it("works both ways for a frame naming this session", () => {
    expect(liveHiddenAfterFrame(shown, { session_id: "sess-a", hidden: true })).toBe(true);
    expect(liveHiddenAfterFrame(hidden, { session_id: "sess-a", hidden: false })).toBe(false);
  });

  it("ignores a frame naming a different session", () => {
    expect(liveHiddenAfterFrame(shown, { session_id: "sess-b", hidden: true })).toBeNull();
    expect(liveHiddenAfterFrame(hidden, { session_id: "sess-b", hidden: false })).toBeNull();
  });

  it("ignores anything but a boolean, so a malformed frame can't show a hidden session", () => {
    for (const junk of [undefined, null, 0, 1, "", "false", "true", {}, []]) {
      expect(liveHiddenAfterFrame(hidden, { session_id: "sess-a", hidden: junk })).toBeNull();
      expect(liveHiddenAfterFrame(shown, { session_id: "sess-a", hidden: junk })).toBeNull();
    }
  });

  it("still hides an ended session, but never shows one again", () => {
    expect(liveHiddenAfterFrame({ ...shown, ended: true }, { session_id: "sess-a", hidden: true })).toBe(true);
    expect(liveHiddenAfterFrame({ ...shown, ended: true }, { session_id: "sess-b", hidden: true })).toBeNull();
    expect(liveHiddenAfterFrame({ ...hidden, ended: true }, { session_id: "sess-a", hidden: false })).toBeNull();
  });

  it("has nothing to write when nothing changes, including on a meta without the field", () => {
    expect(liveHiddenAfterFrame(shown, { session_id: "sess-a", hidden: false })).toBeNull();
    expect(liveHiddenAfterFrame(hidden, { session_id: "sess-a", hidden: true })).toBeNull();
  });
});

describe("hello and hello.ack", () => {
  it("echoes the value to a hello that carries it", async () => {
    for (const live_hidden of [true, false]) {
      const s = makeSession();
      const ws = await s.hello({ live_hidden });
      expect(ws.sent).toEqual([{ type: "hello.ack", session_id: SESSION_ID, server_seq_cursor: 0, live_hidden }]);
      expect((await s.meta()).live_hidden).toBe(live_hidden);
    }
  });

  it("answers a hello without it exactly as before, and stores nothing", async () => {
    const s = makeSession();
    const ws = await s.hello();
    expect(ws.sent).toEqual([{ type: "hello.ack", session_id: SESSION_ID, server_seq_cursor: 0 }]);
    expect(await s.meta()).not.toHaveProperty("live_hidden");
  });

  it("treats a value that isn't a boolean as absent", async () => {
    for (const junk of [null, "true", 1, {}]) {
      const s = makeSession();
      const ws = await s.hello({ live_hidden: junk });
      expect(ws.sent[0]).not.toHaveProperty("live_hidden");
      expect(await s.meta()).not.toHaveProperty("live_hidden");
    }
  });

  it("a reconnect hello changes it only when it carries the field", async () => {
    const s = makeSession();
    await s.hello({ live_hidden: true });
    const silent = await s.hello();
    expect(silent.sent[0]).not.toHaveProperty("live_hidden");
    expect((await s.meta()).live_hidden).toBe(true);

    const shown = await s.hello({ live_hidden: false });
    expect(shown.sent[0]).toMatchObject({ live_hidden: false });
    expect((await s.meta()).live_hidden).toBe(false);
  });

  it("hides a session that was already running when the reconnect hello says so", async () => {
    const s = makeSession();
    await s.fill(await s.hello());
    const ws = await s.hello({ live_hidden: true });
    expect(ws.sent[0]).toMatchObject({ server_seq_cursor: 3, live_hidden: true });
    expect(await s.context()).toEqual(hiddenPayload());
  });

  it("a hello naming another session doesn't change it, and the ack says what is in force", async () => {
    const s = makeSession();
    await s.hello({ live_hidden: true });
    const ws = await s.hello({ session_id: "sess_someone_else", live_hidden: false });
    expect(ws.sent[0]).toMatchObject({ type: "hello.ack", live_hidden: true });
    expect((await s.meta()).live_hidden).toBe(true);
  });

  it("keeps a frame that arrives while the first hello is still asking the registry", async () => {
    let release = () => {};
    const asked = new Promise<void>((reached) => {
      release = reached;
    });
    let answer = (_: Response) => {};
    const s = makeSession({
      identity: { kind: "user", userId: "u-1" },
      registry: async (url) => {
        if (url.pathname !== "/_entitlement") return Response.json({ ok: true });
        release();
        return new Promise<Response>((resolve) => {
          answer = resolve;
        });
      },
    });
    const ws = s.connect();
    const greeting = s.hello({ live_hidden: false }, ws);
    await asked;
    await s.setHidden(ws, true);
    answer(Response.json({ entitled: false, plan: "pro-relay" }));
    await greeting;

    // The relay flag was written after the frame, and didn't take it back.
    expect(await s.meta()).toMatchObject({ hosted_relay: true, live_hidden: true });
    expect(ws.sent[0]).toMatchObject({ type: "hello.ack", live_hidden: true });
  });
});

describe("session.live_visibility", () => {
  it("hides and shows the running session, with no reply frame", async () => {
    const s = makeSession();
    const ws = await s.hello();
    await s.fill(ws);
    const before = await s.contextText();
    expect(before).toContain(SECRET);

    const sent = ws.sent.length;
    await s.setHidden(ws, true);
    expect(ws.sent).toHaveLength(sent);
    expect(await s.context()).toEqual(hiddenPayload());

    // Shown again: all of it, the part said while hidden included.
    await s.say(ws, 4);
    const sentLater = ws.sent.length;
    await s.setHidden(ws, false);
    expect(ws.sent).toHaveLength(sentLater);
    const after = await s.context();
    expect(after.recent_segments.map((line: { seq: number }) => line.seq)).toEqual([1, 2, 3, 4]);
    expect(after.session_notes).toHaveLength(1);
    expect(after).not.toHaveProperty("live_hidden");
  });

  it("ignores a frame naming another session, and a malformed one", async () => {
    const s = makeSession();
    const ws = await s.hello({ live_hidden: true });
    await s.setHidden(ws, false, "sess_someone_else");
    await s.frame(ws, { type: "session.live_visibility", hidden: false });
    await s.frame(ws, { type: "session.live_visibility", session_id: SESSION_ID });
    await s.setHidden(ws, "false");
    expect((await s.meta()).live_hidden).toBe(true);
    expect(ws.sent.map((m) => m.type)).toEqual(["hello.ack"]);
  });
});

describe("the agent context of a hidden session", () => {
  it("holds no transcript, state, notes or matches, whichever way it is asked", async () => {
    const s = makeSession();
    const ws = await s.hello({ occasion: "lecture.listening" });
    await s.fill(ws);
    const open = await s.context(`?search=${SECRET}`);
    expect(open.matched_spans).toHaveLength(1);
    expect(open.hot_state.decisions).toHaveLength(1);
    expect(open.open_asks_actionable).toHaveLength(1);
    expect(open.session_notes).toHaveLength(1);

    await s.setHidden(ws, true);
    for (const query of ["", `?search=${SECRET}`, "?around_seq=2", "?around_seq=1,3", "?since_seq=0&limit=300", "?until_seq=2"]) {
      const text = await s.contextText(query);
      expect(text).not.toContain(SECRET);
      expect(JSON.parse(text)).toEqual(hiddenPayload());
    }
  });

  it("still delivers a question and an attachment sent to an assistant, and takes the reply", async () => {
    const s = makeSession();
    const ws = await s.hello({ live_hidden: true });
    await s.fill(ws);
    await s.frame(ws, { type: "agent.message", id: "q1", text: "What is the capital of Peru?", at: 5 });
    for (const [id, destination, text] of [["a1", "agent", "the page I mean"], ["a2", "analysis", `about ${SECRET}`]]) {
      const attached = await s.request(`/session/${SESSION_ID}/attach`, {
        method: "POST",
        body: JSON.stringify({ id, source: "clipboard", destination, text, keep: true, at: 6 }),
      });
      expect(attached.status).toBe(200);
    }

    const body = await s.context();
    expect(body).toEqual(hiddenPayload({
      agent_messages: [expect.objectContaining({ id: "q1", text: "What is the capital of Peru?", answered: false })],
      attachments: [expect.objectContaining({ id: "a1", text: "the page I mean" })],
    }));

    const reply = await s.request(`/agent/sessions/${SESSION_ID}/results`, {
      method: "POST",
      body: JSON.stringify({ replies: [{ reply_to: "q1", text: "Lima." }] }),
    });
    expect(await reply.json()).toMatchObject({ accepted: true, replies_delivered: 1 });
    expect(ws.sent.at(-1)).toMatchObject({ type: "agent.reply", reply_to: "q1" });
  });

  it("lists only questions asked since it was hidden and not yet answered", async () => {
    const s = makeSession();
    const ws = await s.hello();
    await s.fill(ws);
    const ask = (id: string, text: string) => s.frame(ws, { type: "agent.message", id, text, at: 5 });
    const answer = (reply_to: string) => s.request(`/agent/sessions/${SESSION_ID}/results`, {
      method: "POST",
      body: JSON.stringify({ replies: [{ reply_to, text: "Done." }] }),
    });
    const listed = async () => (await s.context()).agent_messages.map((m: { id: string }) => m.id).sort();
    await ask("done", `CONTEXT: ${SECRET}`);
    await ask("open", `CONTEXT: ${SECRET}`);
    await answer("done");

    await s.setHidden(ws, true);
    const text = await s.contextText();
    expect(text).not.toContain(SECRET);
    expect(JSON.parse(text)).toEqual(hiddenPayload());

    await ask("later", "Asked while hidden");
    expect(await listed()).toEqual(["later"]);
    // A reconnect that says "still hidden" hides nothing more.
    await s.hello({ live_hidden: true });
    expect(await listed()).toEqual(["later"]);
    await answer("later");
    expect(await listed()).toEqual([]);

    await s.setHidden(ws, false);
    expect(await listed()).toEqual(["done", "later", "open"]);
  });

  it("answers a parked long-poll by what is true when it wakes", async () => {
    const s = makeSession();
    const ws = await s.hello();
    await s.frame(ws, { type: "agent.message", id: "q1", text: `CONTEXT: ${SECRET}`, at: 5 });
    await s.request(`/agent/sessions/${SESSION_ID}/results`, {
      method: "POST",
      body: JSON.stringify({ replies: [{ reply_to: "q1", text: "Done." }] }),
    });
    const poll = s.context("?wait_ms=20000");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await s.setHidden(ws, true);
    const attached = await s.request(`/session/${SESSION_ID}/attach`, {
      method: "POST",
      body: JSON.stringify({ id: "a1", source: "clipboard", destination: "agent", text: "this page", keep: true, at: 6 }),
    });
    expect(attached.status).toBe(200);
    expect(await poll).toEqual(hiddenPayload({
      attachments: [expect.objectContaining({ id: "a1" })],
    }));
  });

  it("keeps a long-poll waiting when the only open question was asked before hiding", async () => {
    const s = makeSession();
    const ws = await s.hello();
    await s.frame(ws, { type: "agent.message", id: "before", text: "Asked first", at: 5 });
    await s.hello({ live_hidden: true });
    let answeredEarly = false;
    const poll = s.context("?wait_ms=20000").then((body) => {
      answeredEarly = true;
      return body;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answeredEarly).toBe(false);
    await s.frame(ws, { type: "agent.message", id: "after", text: "Asked second", at: 6 });
    expect((await poll).agent_messages).toEqual([expect.objectContaining({ id: "after" })]);
  });

  it("covers a long-poll that was waiting when the user hid the session", async () => {
    const s = makeSession();
    const ws = await s.hello();
    await s.fill(ws);
    const poll = s.context("?wait_ms=20000");
    // Let the poll read the meta and park before anything changes.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await s.setHidden(ws, true);
    await s.frame(ws, { type: "agent.message", id: "q1", text: "Still there?", at: 5 });
    expect(await poll).toEqual(hiddenPayload({
      agent_messages: [expect.objectContaining({ id: "q1" })],
    }));
  });

  it("stays hidden after the end", async () => {
    const s = makeSession();
    const ws = await s.hello();
    await s.fill(ws);
    await s.setHidden(ws, true);
    await s.frame(ws, { type: "session.end", session_id: SESSION_ID });
    expect(await s.context(`?search=${SECRET}`)).toEqual(hiddenPayload({ ended: true }));
    // The copy itself is still there: hidden, not deleted.
    expect((await s.storage.list({ prefix: "seg:" })).size).toBe(3);
  });

  it("lists no question once it has ended, since none can be answered", async () => {
    const s = makeSession();
    const ws = await s.hello({ live_hidden: true });
    await s.frame(ws, { type: "agent.message", id: "q1", text: `CONTEXT: ${SECRET}`, at: 5 });
    expect((await s.context()).agent_messages).toHaveLength(1);
    await s.frame(ws, { type: "session.end", session_id: SESSION_ID });
    expect(await s.context()).toEqual(hiddenPayload({ ended: true }));
  });

  const SESSION_ENDED = { type: "error", code: "session_ended", message: "Session has ended; start a new session." };

  it("is hidden by a reconnect hello after the duration cap ended it", async () => {
    const s = makeSession();
    await s.fill(await s.hello({ live_hidden: false, retention: "pinned" }));
    await s.session.alarm();
    expect(await s.meta()).toMatchObject({ ended: true, live_hidden: false });
    expect(await s.contextText(`?search=${SECRET}`)).toContain(SECRET);

    // The user switched it off while the app was offline.
    const ws = await s.hello({ live_hidden: true, retention: "pinned" });
    expect(ws.sent).toEqual([SESSION_ENDED]);
    expect(await s.context(`?search=${SECRET}`)).toEqual(hiddenPayload({ ended: true, retention: "pinned" }));

    // No later hello shows it again, whether it carries the field or not.
    expect((await s.hello({ live_hidden: false })).sent).toEqual([SESSION_ENDED]);
    expect((await s.hello()).sent).toEqual([SESSION_ENDED]);
    expect(await s.context()).toEqual(hiddenPayload({ ended: true, retention: "pinned" }));
  });

  it("is hidden by a frame after the end, and not shown again by one", async () => {
    const s = makeSession();
    const ws = await s.hello();
    await s.fill(ws);
    await s.frame(ws, { type: "session.end", session_id: SESSION_ID });
    const sent = ws.sent.length;
    await s.setHidden(ws, true);
    await s.setHidden(ws, false);
    expect(ws.sent).toHaveLength(sent);
    expect(await s.context(`?search=${SECRET}`)).toEqual(hiddenPayload({ ended: true }));
  });

  it("changes nothing on an ended session for a hello that doesn't carry it", async () => {
    const s = makeSession();
    const ws = await s.hello();
    await s.fill(ws);
    await s.frame(ws, { type: "session.end", session_id: SESSION_ID });
    const before = await s.meta();
    expect((await s.hello()).sent).toEqual([SESSION_ENDED]);
    expect(await s.meta()).toEqual(before);
    // Every other frame is still refused.
    await s.say(ws, 9);
    expect(ws.sent.at(-1)).toEqual(SESSION_ENDED);
  });

  it("adds nothing to the storage of a session whose copy is already gone", async () => {
    const s = makeSession();
    const ws = await s.hello({ retention: "ephemeral" });
    await s.frame(ws, { type: "session.end", session_id: SESSION_ID });
    const before = [...s.storage.map.keys()];
    await s.setHidden(ws, true);
    expect([...s.storage.map.keys()]).toEqual(before);
  });

  it("stays hidden when the user hides it during the closing analysis", async () => {
    const s = makeSession();
    const ws = await s.hello();
    await s.fill(ws);
    const model = vi.fn(async () => {
      await s.setHidden(ws, true);
      return new Response("{}", { status: 400 });
    });
    vi.stubGlobal("fetch", model);
    await s.frame(ws, { type: "session.end", session_id: SESSION_ID });
    expect(model).toHaveBeenCalled();
    expect(await s.meta()).toMatchObject({ ended: true, live_hidden: true });
    expect(await s.context()).toEqual(hiddenPayload({ ended: true }));
  });

  it("stays hidden when the user hides it while an attachment is still uploading", async () => {
    const s = makeSession();
    const ws = await s.hello();
    const upload = {
      method: "POST",
      url: `https://session/session/${SESSION_ID}/attach`,
      headers: new Headers(),
      json: async () => {
        await s.setHidden(ws, true);
        return { id: "a1", source: "clipboard", destination: "agent", text: "x", keep: true, at: 6 };
      },
    } as unknown as Request;
    expect((await s.session.fetch(upload)).status).toBe(200);
    expect((await s.meta()).live_hidden).toBe(true);
  });

  it("is hidden on both agent key routes", async () => {
    const s = makeSession();
    await s.fill(await s.hello({ live_hidden: true }));
    const env = {
      AUTH_TOKEN: "op",
      REGISTRY_DO: {
        idFromName: (n: string) => n,
        get: () => ({
          fetch: async (input: string | URL) =>
            new URL(String(input)).pathname === "/_latest"
              ? Response.json({ session_id: SESSION_ID })
              : Response.json({ valid: true, label: "claw" }),
        }),
      },
      SESSION_DO: { idFromName: (n: string) => n, get: () => s.session },
    } as unknown as Env;
    for (const path of ["/agent/latest", "/agent/latest/context", `/agent/sessions/${SESSION_ID}/context`]) {
      const response = await worker.fetch(
        new Request(`https://worker.example${path}?search=${SECRET}`, { headers: { authorization: "Bearer key" } }),
        env,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(hiddenPayload());
    }
  });
});

describe("a session whose client never mentions it", () => {
  it("has the context payload it always had, and so does one shown explicitly", async () => {
    const silent = makeSession();
    await silent.say(await silent.hello(), 1);
    const text = await silent.contextText(`?search=${SECRET}`);
    expect(Object.keys(JSON.parse(text))).toEqual([
      "session_id",
      "retention",
      "ended",
      "recent_segments",
      "transcript_range",
      "matched_spans",
      "transcript_notes",
      "hot_state",
      "hot_state_lag_seq",
      "open_asks_actionable",
      "open_asks_filtered",
      "session_notes",
      "agent_messages",
      "attachments",
    ]);

    const shown = makeSession();
    await shown.say(await shown.hello({ live_hidden: false }), 1);
    expect(await shown.contextText(`?search=${SECRET}`)).toBe(text);
  });
});

describe("the app's own review", () => {
  it("still has the whole session while it is hidden", async () => {
    const s = makeSession();
    await s.fill(await s.hello({ live_hidden: true }));
    const review = await (await s.request(`/session/${SESSION_ID}/review`)).json() as Record<string, any>;
    expect(review.segments).toHaveLength(3);
    expect(review.session.live_hidden).toBe(true);
  });
});
