// Copyright 2026 Fimbriata R&D Services, LLC
// SPDX-License-Identifier: Apache-2.0

// What a session leaves behind once its text is erased or can no longer be
// kept. Pinned here:
//
//  - a purge and a redact take the lists that stop an item being reported
//    twice, which hold item text;
//  - a model reply built from text that was erased while it was being written
//    is not stored, and after a redact the window is read again without it;
//  - a body that finishes arriving after the session ended or was deleted is
//    not stored;
//  - a redact also takes the questions put to assistants and any image not yet
//    collected;
//  - a redact blanks every promise, suggestion, answer and assistant line;
//  - a redact keeps only the lines that are surely the user's own;
//  - a line once redacted stays redacted when it is sent again;
//  - a filed note the owner deletes is gone, and only that one;
//  - a pull answer written across a redact reaches the asker empty;
//  - price-test samples go with the text, on a redact and on a purge;
//  - a relayed session that ends before its hello is answered still gets the
//    server's ceiling on how long it is kept, whatever a second socket knows,
//    and so does one whose end was cut off before its purge was set;
//  - a session deleted with its socket open stays deleted and stores nothing
//    more, without telling the device to stop.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionDO } from "../src/session-do.js";
import type { Env } from "../src/env.js";

const SESSION_ID = "sess_cleanup_1";
/** In every line and extraction below, so one search of storage shows what is left. */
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
  alarm: number | null = null;
  async setAlarm(at: number): Promise<void> {
    this.alarm = at;
  }
  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
  async transaction<T>(fn: (txn: FakeStorage) => Promise<T>): Promise<T> {
    return fn(this);
  }
  /** Keys whose value still holds the session's text. */
  holding(): string[] {
    return [...this.map]
      .filter(([, value]) => JSON.stringify(value).toLowerCase().includes(SECRET))
      .map(([key]) => key)
      .sort();
  }
}

class FakeSocket {
  attachment: unknown = { identity: { kind: "operator" } };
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

/** Answers with whichever tool was asked for, so the single-purpose passes read it too. */
function modelReply(init?: RequestInit): Response {
  const name = JSON.parse(String(init?.body)).tools?.[0]?.name ?? "extract_analysis";
  return Response.json({
    stop_reason: "tool_use",
    content: [
      {
        type: "tool_use",
        name,
        input: {
          commitments: [{ text: `I will send the ${SECRET} set`, owner: "USER", inferred_deadline: null, confidence: 0.9, source_seq: 1 }],
          asks: [{ text: `Can you send the ${SECRET} answers today?`, confidence: 0.9, source_seq: 2 }],
          subtext: [{ label: "hesitation", text: `Unsure about the ${SECRET} set`, confidence: 0.9, source_seq: 2 }],
          suggestions: [{ text: `Offer the ${SECRET} notes`, confidence: 0.9, source_seq: 3 }],
          decisions: [{ text: `The ${SECRET} set counts double`, status: "decided", source_seq: 3 }],
        },
      },
    ],
    usage: { input_tokens: 10, output_tokens: 10 },
  });
}

/** Every request body the model was sent. */
let asked: string[] = [];

function answeringModel(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      asked.push(String(init?.body));
      return modelReply(init);
    }),
  );
}

/** A model whose first answer waits until it is released. */
function heldModel() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => (reached = resolve));
  let calls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      asked.push(String(init?.body));
      if (calls++ === 0) {
        reached();
        await gate;
      }
      return modelReply(init);
    }),
  );
  return { waiting, release };
}

function makeSession(vars: Record<string, string> = {}) {
  const storage = new FakeStorage();
  const sockets: FakeSocket[] = [];
  const ctx = {
    storage,
    acceptWebSocket: (ws: FakeSocket) => sockets.push(ws),
    getWebSockets: () => sockets,
  } as unknown as DurableObjectState;
  const registry = { fetch: async (_input: string): Promise<Response> => Response.json({ ok: true }) };
  /** Makes the next registry call wait: with an owner on the session, that is the spend report. */
  function holdSpendReport() {
    (storage.map.get("meta") as { owner_user_id?: string }).owner_user_id = "user_1";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => (reached = resolve));
    let calls = 0;
    registry.fetch = async () => {
      if (calls++ === 0) {
        reached();
        await gate;
      }
      return Response.json({ ok: true });
    };
    return { waiting, release };
  }
  const env = {
    LLM_API_KEY: "sk-OURS",
    LLM_BASE_URL: "https://api.anthropic.com/v1",
    LLM_MODEL: "claude-haiku-4-5",
    AUTH_TOKEN: "op",
    REGISTRY_DO: { get: () => registry, idFromName: (n: string) => n },
    ...vars,
  } as unknown as Env;
  const session = new SessionDO(ctx, env);

  async function frame(ws: FakeSocket, message: Record<string, unknown>): Promise<void> {
    await session.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(message));
  }
  async function hello(
    retention: "ephemeral" | "24h" | "pinned",
    identity: { kind: "operator" } | { kind: "user"; userId: string } = { kind: "operator" },
  ): Promise<FakeSocket> {
    const ws = new FakeSocket();
    ws.attachment = { identity };
    sockets.push(ws);
    await frame(ws, { type: "hello", session_id: SESSION_ID, retention, input_route: "built_in_mic" });
    return ws;
  }
  async function say(ws: FakeSocket, ...seqs: number[]): Promise<void> {
    for (const seq of seqs) {
      await frame(ws, {
        type: "transcript",
        segment: {
          session_id: SESSION_ID, seq, t_start: seq * 1000, t_end: seq * 1000 + 900,
          speaker: "OTHER", confidence: 1, text: `line ${seq} about the ${SECRET} set`, final: true,
        },
      });
    }
  }
  async function end(ws: FakeSocket): Promise<void> {
    await frame(ws, { type: "session.end", session_id: SESSION_ID });
  }
  async function redact(): Promise<void> {
    const response = await session.fetch(new Request(`https://session/session/${SESSION_ID}/redact`, { method: "POST" }));
    expect(response.status).toBe(200);
  }
  async function contextText(): Promise<string> {
    const response = await session.fetch(new Request(`https://session/agent/sessions/${SESSION_ID}/context`));
    expect(response.status).toBe(200);
    return response.text();
  }
  async function reviewText(): Promise<string> {
    const response = await session.fetch(new Request(`https://session/session/${SESSION_ID}/review`));
    expect(response.status).toBe(200);
    return response.text();
  }
  async function push(body: unknown): Promise<void> {
    expect((await slowUpload("results", body, async () => {})).status).toBe(200);
  }
  async function remove(): Promise<void> {
    const response = await session.fetch(new Request(`https://session/session/${SESSION_ID}`, { method: "DELETE" }));
    expect(response.status).toBe(200);
  }
  /** A POST whose body is still arriving while `meanwhile` happens. */
  function slowUpload(path: "attach" | "results", body: unknown, meanwhile: () => Promise<void>): Promise<Response> {
    const route = path === "attach" ? `session/${SESSION_ID}/attach` : `agent/sessions/${SESSION_ID}/results`;
    return session.fetch({
      method: "POST",
      url: `https://session/${route}`,
      headers: new Headers(),
      json: async () => {
        await meanwhile();
        return body;
      },
    } as unknown as Request);
  }
  return { session, storage, registry, holdSpendReport, hello, frame, say, end, redact, contextText, reviewText, push, remove, slowUpload };
}

/** The stored candidates from one source. */
function candidates(storage: FakeStorage, source: string): string[] {
  return [...storage.map]
    .filter(([key, value]) => key.startsWith("candidate:") && (value as { candidate: { source: string } }).candidate.source === source)
    .map(([, value]) => (value as { candidate: { text: string } }).candidate.text);
}

/** Price testing with its samples kept, which takes content logging. */
const PRICE_TEST = {
  PRICE_TEST_ENABLED: "true",
  PRICE_TEST_TARGETS: JSON.stringify([
    { label: "shadow", provider: "anthropic", baseUrl: "https://shadow.example/v1", model: "claude-haiku-4-5", keyEnv: "SHADOW_KEY" },
  ]),
  SHADOW_KEY: "sk-shadow",
  TRANSCRIPT_CONTENT_LOGGING: "true",
};

const ATTACHMENT = { id: "a1", source: "clipboard", destination: "agent", text: `The ${SECRET} notes`, keep: true, at: 6 };
const RESULTS = {
  decisions: [{ text: `The ${SECRET} set counts double`, status: "decided", source_seq: 1 }],
  notes: [{ text: `Ask about ${SECRET}` }],
};

beforeEach(() => {
  asked = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  answeringModel();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the lists that stop repeats", () => {
  it("go when a keep-nothing session ends", async () => {
    const s = makeSession();
    const ws = await s.hello("ephemeral");
    await s.say(ws, 1, 2, 3, 4);
    expect(s.storage.holding()).toEqual(expect.arrayContaining(["decisions:seen", "subtext:noise"]));
    await s.end(ws);
    expect(s.storage.holding()).toEqual([]);
  });

  it("go when a timed purge runs", async () => {
    const s = makeSession();
    const ws = await s.hello("24h");
    await s.say(ws, 1, 2, 3, 4);
    await s.end(ws);
    expect(s.storage.holding()).toEqual(expect.arrayContaining(["decisions:seen", "subtext:noise"]));
    await s.session.alarm();
    expect(s.storage.holding()).toEqual([]);
  });

  it("go when the transcript is redacted", async () => {
    const s = makeSession();
    const ws = await s.hello("pinned");
    await s.say(ws, 1, 2, 3, 4);
    await s.end(ws);
    expect(s.storage.holding()).toEqual(expect.arrayContaining(["decisions:seen", "subtext:noise"]));
    await s.redact();
    expect(s.storage.map.has("decisions:seen")).toBe(false);
    expect(s.storage.map.has("subtext:noise")).toBe(false);
  });
});

describe("a redact", () => {
  it("removes questions put to assistants, which carry transcript", async () => {
    const s = makeSession();
    const ws = await s.hello("pinned");
    await s.frame(ws, { type: "agent.message", id: "q1", text: `CONTEXT:\nThem: the ${SECRET} set\nQUESTION:\nWhen?`, at: 1 });
    expect(s.storage.holding()).toEqual(["agentmsg:q1"]);
    await s.redact();
    expect(s.storage.map.has("agentmsg:q1")).toBe(false);
    expect(await s.contextText()).not.toContain(SECRET);
  });

  it("removes an image no assistant has collected yet", async () => {
    const s = makeSession();
    await s.hello("pinned");
    const image = { ...ATTACHMENT, source: "window", image_base64: "aGVsbG8=" };
    expect((await s.slowUpload("attach", image, async () => {})).status).toBe(200);
    expect(s.storage.map.has("attachimg:a1")).toBe(true);
    await s.redact();
    expect(s.storage.map.has("attachimg:a1")).toBe(false);
    expect(await s.contextText()).not.toContain("aGVsbG8=");
  });
});

describe("a redact keeps only the lines that are surely the user's own", () => {
  const line = (seq: number, speaker: string, text: string) => ({
    type: "transcript",
    segment: { session_id: SESSION_ID, seq, t_start: seq * 1000, t_end: seq * 1000 + 900, speaker, confidence: 1, text, final: true },
  });

  it("keeps a redacted line blanked when the app sends the original again", async () => {
    const s = makeSession();
    const ws = await s.hello("pinned");
    await s.frame(ws, line(1, "OTHER", `their line about ${SECRET}`));
    await s.redact();
    await s.frame(ws, line(1, "OTHER", `their line about ${SECRET}`));
    await s.frame(ws, line(1, "USER", `their line about ${SECRET}`));
    await s.frame(ws, line(2, "OTHER", "said after the redact"));
    const stored = [...s.storage.map]
      .filter(([key]) => key.startsWith("seg:"))
      .map(([, value]) => (value as { text: string }).text);
    expect(stored).toEqual(["[redacted]", "said after the redact"]);
  });

  it("removes a line nobody could be found for, with the other person's and captured audio", async () => {
    const s = makeSession();
    const ws = await s.hello("pinned");
    await s.frame(ws, line(1, "USER", "my own line"));
    await s.frame(ws, line(2, "OTHER", `their line about ${SECRET}`));
    await s.frame(ws, line(3, "UNKNOWN", `an unplaced line about ${SECRET}`));
    await s.frame(ws, line(4, "SYSTEM", `a meeting line about ${SECRET}`));
    await s.redact();
    const stored = [1, 2, 3, 4].map((seq) => [...s.storage.map].find(([key, value]) => key.startsWith("seg:") && (value as { seq: number }).seq === seq)![1] as { text: string });
    expect(stored.map((segment) => segment.text)).toEqual(["my own line", "[redacted]", "[redacted]", "[redacted]"]);
    const context = await s.contextText();
    expect(context).toContain("my own line");
    expect(context).not.toContain("an unplaced line");
    expect(await s.reviewText()).not.toContain("an unplaced line");
  });
});

describe("a redact blanks what was made from the conversation", () => {
  /** After the redact: the source's candidates are still there, blanked, and
   * the word only the other party said is nowhere. */
  async function redactedOf(s: ReturnType<typeof makeSession>, source: string): Promise<void> {
    const before = candidates(s.storage, source);
    expect(before.join(" ")).toContain(SECRET);
    await s.redact();
    expect(candidates(s.storage, source)).toEqual(before.map(() => "[redacted]"));
    expect(s.storage.holding()).toEqual([]);
    expect(await s.reviewText()).not.toContain(SECRET);
    expect(await s.contextText()).not.toContain(SECRET);
  }

  for (const [name, source] of [["promises", "commitments"], ["suggestions", "suggestions"]] as const) {
    it(`covers ${name}`, async () => {
      const s = makeSession();
      const ws = await s.hello("pinned");
      await s.say(ws, 1, 2, 3, 4);
      await redactedOf(s, source);
    });
  }

  it("covers an answer the user pulled", async () => {
    const s = makeSession();
    const ws = await s.hello("pinned");
    await s.say(ws, 1, 2, 3, 4);
    await s.frame(ws, { type: "whisper.request", session_id: SESSION_ID, ask: "next_move" });
    await redactedOf(s, "pull");
  });

  it("covers a line an assistant pushed", async () => {
    const s = makeSession();
    await s.hello("pinned");
    await s.push({ whisper_candidates: [{ text: `Mention the ${SECRET} set`, tier: "ambient" }] });
    await redactedOf(s, "agent");
  });

  it("covers an assistant's reply", async () => {
    const s = makeSession();
    const ws = await s.hello("pinned");
    await s.frame(ws, { type: "agent.message", id: "q1", text: "What did they say?", at: 1 });
    await s.push({ replies: [{ reply_to: "q1", text: `They meant the ${SECRET} set` }] });
    await redactedOf(s, "agent");
  });

  it("clears a suggestion that is the only thing derived", async () => {
    const s = makeSession();
    await s.hello("pinned");
    await s.push({ suggestions: [{ text: `Offer the ${SECRET} notes`, outcome: "shared", dismissible: true, source_seq: 1 }] });
    await s.redact();
    expect(s.storage.map.get("hotstate")).toMatchObject({ latest_suggestion: null });
    expect(s.storage.holding()).toEqual([]);
    expect(await s.reviewText()).not.toContain(SECRET);
    expect(await s.contextText()).not.toContain(SECRET);
  });

  it("covers the price-test samples", async () => {
    const s = makeSession(PRICE_TEST);
    const ws = await s.hello("pinned");
    await s.say(ws, 1, 2, 3, 4);
    await s.end(ws);
    expect(s.storage.holding()).toEqual(expect.arrayContaining(["pricetest:agg", "pricetest:report"]));
    await s.redact();
    expect(s.storage.holding()).toEqual([]);
    expect(s.storage.map.get("pricetest:report")).toMatchObject({ targets: [{ label: "shadow", calls: 1 }] });
  });

  it("keeps no price-test sample from a run it interrupted", async () => {
    const s = makeSession(PRICE_TEST);
    const ws = await s.hello("pinned");
    await s.say(ws, 1, 2, 3);
    let redacted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: RequestInit) => {
        if (String(url).includes("shadow.example") && !redacted) {
          redacted = true;
          await s.redact();
        }
        return modelReply(init);
      }),
    );
    await s.say(ws, 4);
    expect(redacted).toBe(true);
    expect(s.storage.map.get("pricetest:agg")).toMatchObject({ shadow: { calls: 1 } });
    expect(s.storage.holding()).toEqual([]);
  });
});

describe("a purge with price testing on", () => {
  it("takes the price-test samples with the text, keeping the figures", async () => {
    const s = makeSession(PRICE_TEST);
    const ws = await s.hello("ephemeral");
    await s.say(ws, 1, 2, 3, 4);
    await s.end(ws);
    expect(s.storage.holding()).toEqual([]);
    expect(s.storage.map.get("pricetest:report")).toMatchObject({ targets: [{ label: "shadow", calls: 1 }] });
  });
});

describe("a relayed session that ends before its hello is answered", () => {
  for (const retention of ["pinned", "24h"] as const) {
    it(`is still purged within the hour when the device keeps it ${retention}`, async () => {
      const s = makeSession();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let reached!: () => void;
      const waiting = new Promise<void>((resolve) => (reached = resolve));
      s.registry.fetch = async (url: string) => {
        if (!url.includes("/_entitlement")) return Response.json({ ok: true });
        reached();
        await gate;
        return Response.json({ entitled: false, plan: "pro-relay" });
      };
      const ws = new FakeSocket();
      ws.attachment = { identity: { kind: "user", userId: "user_1" } };
      const greeting = s.frame(ws, {
        type: "hello", session_id: SESSION_ID, retention, input_route: "built_in_mic", relay_only: true,
      });
      await waiting;
      await s.say(ws, 1);
      await s.end(ws);
      expect(s.storage.holding()).not.toEqual([]);
      release();
      await greeting;
      expect(s.storage.map.get("alarm:purpose")).toBe("relay_ttl");
      expect(s.storage.alarm).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000);
      await s.session.alarm();
      expect(s.storage.holding()).toEqual([]);
    });
  }
});

describe("a relayed session with a second socket that never heard it was relayed", () => {
  function held() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => (reached = resolve));
    return { waiting, release, hold: () => (reached(), gate) };
  }

  for (const retention of ["pinned", "24h"] as const) {
    it(`keeps the hour's limit on a session the device keeps ${retention}`, async () => {
      const s = makeSession();
      const relayPlan = held();
      const costReport = held();
      let lookups = 0;
      s.registry.fetch = async (url: string) => {
        if (url.includes("/_entitlement")) {
          // The first socket's lookup fails, so it never learns of the relay.
          if (lookups++ === 0) throw new Error("registry unavailable");
          await relayPlan.hold();
          return Response.json({ entitled: false, plan: "pro-relay" });
        }
        if (url.includes("/_session_cost")) await costReport.hold();
        return Response.json({ ok: true });
      };
      const socket = () => {
        const ws = new FakeSocket();
        ws.attachment = { identity: { kind: "user", userId: "user_1" } };
        return ws;
      };
      const greeting = { type: "hello", session_id: SESSION_ID, retention, input_route: "built_in_mic" };
      const first = socket();
      await s.frame(first, greeting);
      const second = socket();
      const relayed = s.frame(second, { ...greeting, relay_only: true });
      await relayPlan.waiting;
      const ending = s.end(first);
      await costReport.waiting;
      relayPlan.release();
      await relayed;
      // A frame from the first socket puts what it knows back on the instance,
      // where it never heard of the relay. Without this line the test passes
      // without the fix.
      await s.frame(first, { type: "vad.state", state: "silence" });
      costReport.release();
      await ending;
      expect(s.storage.map.get("alarm:purpose")).toBe("relay_ttl");
      expect(s.storage.alarm).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000);
    });
  }

  it("looks up the plan when the other socket has its own model key", async () => {
    const { lookups, second, s } = await crossed({ llm_api_key: "sk-THEIRS" }, { relay_only: true });
    expect(lookups()).toBe(1);
    // Nor is the other socket's key kept for this one.
    expect(keptKey(second)).toBeNull();
    await s.end(second);
    expect(s.storage.map.get("alarm:purpose")).toBe("relay_ttl");
  });

  it("keeps a socket's own key when the other socket has none", async () => {
    const { second } = await crossed({}, { llm_api_key: "sk-THEIRS" });
    expect(keptKey(second)).toBe("sk-THEIRS");
  });

  it("does not refuse an own-key socket for the other socket's lapsed plan", async () => {
    const lapsed = { entitled: false, plan: "pro-plus" };
    const { second } = await crossed({}, { llm_api_key: "sk-THEIRS" }, lapsed);
    expect(kept(second)).toMatchObject({ userEntitled: true, relayOnly: false });
  });

  it("keeps an own-key socket relay-only when the other socket is not", async () => {
    const paid = { entitled: true, plan: "pro-plus" };
    const { second } = await crossed({}, { llm_api_key: "sk-THEIRS", relay_only: true }, paid);
    expect(kept(second)).toMatchObject({ userEntitled: false, relayOnly: true });
  });

  /** Two sockets on one session, with a frame from the first delivered while
   * the second's hello is still waiting on the registry. */
  async function crossed(
    firstHello: Record<string, unknown>,
    secondHello: Record<string, unknown>,
    plan: { entitled: boolean; plan: string } = { entitled: false, plan: "pro-relay" },
  ) {
    const s = makeSession();
    const active = held();
    let count = 0;
    let holdActive = false;
    s.registry.fetch = async (url: string) => {
      if (url.includes("/_active") && holdActive) await active.hold();
      if (url.includes("/_entitlement")) {
        count++;
        return Response.json(plan);
      }
      return Response.json({ ok: true });
    };
    const socket = () => {
      const ws = new FakeSocket();
      ws.attachment = { identity: { kind: "user", userId: "user_1" } };
      return ws;
    };
    const greeting = { type: "hello", session_id: SESSION_ID, retention: "pinned", input_route: "built_in_mic" };
    const first = socket();
    await s.frame(first, { ...greeting, ...firstHello });
    count = 0;
    holdActive = true;
    const second = socket();
    const hello = s.frame(second, { ...greeting, ...secondHello });
    await active.waiting;
    // Puts what the first socket knows back on the instance.
    await s.frame(first, { type: "vad.state", state: "silence" });
    active.release();
    await hello;
    return { s, second, lookups: () => count };
  }

  function kept(ws: FakeSocket) {
    return (ws.attachment as { runtime: { clientLlmApiKey: string | null; userEntitled: boolean; relayOnly: boolean } })
      .runtime;
  }
  function keptKey(ws: FakeSocket): string | null {
    return kept(ws).clientLlmApiKey;
  }
});

describe("a relayed session whose end never finishes", () => {
  /** Ends a session with the spend report never returning, as when the object
   * is reset under it. */
  async function cutOff(plan: string, retention: "ephemeral" | "pinned" = "pinned") {
    const s = makeSession();
    s.registry.fetch = async (url: string) =>
      url.includes("/_entitlement") ? Response.json({ entitled: false, plan }) : Response.json({ ok: true });
    const ws = new FakeSocket();
    ws.attachment = { identity: { kind: "user", userId: "user_1" } };
    await s.frame(ws, {
      type: "hello", session_id: SESSION_ID, retention, input_route: "built_in_mic",
      max_duration_ms: 4 * 60 * 60 * 1000,
    });
    await s.say(ws, 1, 2);
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => (reached = resolve));
    s.registry.fetch = () => (reached(), new Promise<Response>(() => {}));
    void s.end(ws);
    await waiting;
    return s;
  }

  it("has its hour running from the end, not from the duration cap", async () => {
    const s = await cutOff("pro-relay");
    expect(s.storage.map.get("alarm:purpose")).toBe("relay_ttl");
    expect(s.storage.alarm).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000);
    await s.session.alarm();
    expect(s.storage.holding()).toEqual([]);
  });

  it("is due within a minute when the device keeps nothing", async () => {
    const s = await cutOff("pro-relay", "ephemeral");
    expect(s.storage.alarm).toBeLessThanOrEqual(Date.now() + 60 * 1000);
    await s.session.alarm();
    expect(s.storage.holding()).toEqual([]);
  });

  it("is purged by a duration alarm an older version left on it, pinned or not", async () => {
    const s = await cutOff("pro-relay");
    s.storage.map.set("alarm:purpose", "max_duration");
    await s.session.alarm();
    expect(s.storage.holding()).toEqual([]);
  });

  it("leaves a pinned session that was not relayed", async () => {
    const s = await cutOff("pro-plus");
    expect(s.storage.map.get("alarm:purpose")).toBe("max_duration");
    await s.session.alarm();
    expect(s.storage.holding()).not.toEqual([]);
  });
});

describe("a person's own model key with price testing on", () => {
  it("keeps their text off the test providers when another socket speaks mid-pass", async () => {
    const s = makeSession(PRICE_TEST);
    const own = new FakeSocket();
    await s.frame(own, {
      type: "hello", session_id: SESSION_ID, retention: "24h", input_route: "built_in_mic", llm_api_key: "sk-THEIRS",
    });
    const other = await s.hello("24h");
    await s.say(own, 1, 2, 3);
    const urls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => (reached = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: RequestInit) => {
        urls.push(String(url));
        if (urls.length === 1) {
          reached();
          await gate;
        }
        return modelReply(init);
      }),
    );
    const tick = s.say(own, 4);
    await waiting;
    await s.frame(other, { type: "vad.state", state: "speech" });
    release();
    await tick;
    expect(urls.filter((url) => url.includes("shadow.example"))).toEqual([]);
  });
});

describe("a frame delivered while a relay-only hello is asking the registry", () => {
  for (const [during, lookupFails] of [["/_active", false], ["/_entitlement", true]] as const) {
    it(`leaves the session relay-only when it lands during ${during}`, async () => {
      const s = makeSession();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let reached!: () => void;
      const waiting = new Promise<void>((resolve) => (reached = resolve));
      s.registry.fetch = async (url: string) => {
        if (url.includes(during)) {
          reached();
          await gate;
        }
        if (url.includes("/_entitlement")) {
          if (lookupFails) throw new Error("registry unavailable");
          return Response.json({ entitled: false, plan: "pro-relay" });
        }
        return Response.json({ ok: true });
      };
      const ws = new FakeSocket();
      ws.attachment = { identity: { kind: "user", userId: "user_1" } };
      const greeting = s.frame(ws, {
        type: "hello", session_id: SESSION_ID, retention: "pinned", input_route: "built_in_mic", relay_only: true,
      });
      await waiting;
      for (const seq of [1, 2, 3, 4]) await s.say(ws, seq);
      expect(asked).toEqual([]);
      release();
      await greeting;
      await s.end(ws);
      expect(asked).toEqual([]);
      expect(s.storage.map.get("alarm:purpose")).toBe("relay_ttl");
    });
  }
});

describe("a model reply that arrives after its text was erased", () => {
  it("is not stored once the duration cap has ended a keep-nothing session", async () => {
    const s = makeSession();
    const ws = await s.hello("ephemeral");
    await s.say(ws, 1, 2, 3);
    const model = heldModel();
    const tick = s.say(ws, 4);
    await model.waiting;
    expect(s.storage.map.get("alarm:purpose")).toBe("max_duration");
    await s.session.alarm();
    model.release();
    await tick;
    expect(s.storage.holding()).toEqual([]);
  });

  it("is not stored once the session is deleted", async () => {
    const s = makeSession();
    const ws = await s.hello("24h");
    await s.say(ws, 1, 2, 3);
    const model = heldModel();
    const tick = s.say(ws, 4);
    await model.waiting;
    await s.remove();
    model.release();
    await tick;
    expect(s.storage.holding()).toEqual([]);
  });

  it("is not stored once the transcript is redacted, and the window is read again without it", async () => {
    const s = makeSession();
    const ws = await s.hello("24h");
    await s.say(ws, 1, 2, 3);
    const model = heldModel();
    const tick = s.say(ws, 4);
    await model.waiting;
    await s.redact();
    model.release();
    await tick;
    expect(s.storage.holding()).toEqual([]);

    await s.frame(ws, { type: "vad.state", state: "silence" });
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain("[redacted]");
    expect(asked[1]).not.toContain(SECRET);
  });

  it("is read again at once when the pass was the closing one", async () => {
    const s = makeSession();
    const ws = await s.hello("24h");
    await s.say(ws, 1, 2, 3);
    const model = heldModel();
    const ending = s.end(ws);
    await model.waiting;
    await s.redact();
    model.release();
    await ending;
    expect(asked).toHaveLength(2);
    expect(asked[1]).not.toContain(SECRET);
    expect(s.storage.map.has("hotstate")).toBe(true);
  });

  for (const [name, lines] of [
    ["an answer from stored state", [1, 2, 3, 4]],
    ["an answer from a fresh pass", [1, 2, 3]],
  ] as const) {
    it(`sends ${name} to the asker but does not store it`, async () => {
      const s = makeSession();
      const ws = await s.hello("24h");
      await s.say(ws, ...lines);
      const model = heldModel();
      const request = s.frame(ws, { type: "whisper.request", session_id: SESSION_ID, ask: "open_ask" });
      await model.waiting;
      await s.remove();
      model.release();
      await request;
      expect(ws.sent.some((m) => m.type === "whisper.answer" && m.candidate)).toBe(true);
      expect([...s.storage.map.keys()].filter((k) => k.startsWith("candidate:"))).toEqual([]);
    });

    it(`sends the asker nothing from ${name} once a redact lands`, async () => {
      const s = makeSession();
      const ws = await s.hello("24h");
      await s.say(ws, ...lines);
      const callsBefore = asked.length;
      const model = heldModel();
      const request = s.frame(ws, { type: "whisper.request", session_id: SESSION_ID, ask: "open_ask" });
      await model.waiting;
      await s.redact();
      model.release();
      await request;
      const answers = ws.sent.filter((m) => m.type === "whisper.answer");
      expect(answers.length).toBeGreaterThan(0);
      expect(answers.map((m) => m.candidate)).toEqual(answers.map(() => null));
      // The line the first pass found is not sent to the model a second time.
      expect(asked.length - callsBefore).toBe(1);
    });
  }

  it("sends the asker nothing when the session is deleted and then redacted", async () => {
    const s = makeSession();
    const ws = await s.hello("24h");
    await s.say(ws, 1, 2, 3, 4);
    const model = heldModel();
    const request = s.frame(ws, { type: "whisper.request", session_id: SESSION_ID, ask: "open_ask" });
    await model.waiting;
    await s.remove();
    const response = await s.session.fetch(new Request(`https://session/session/${SESSION_ID}/redact`, { method: "POST" }));
    expect(response.status).toBe(404);
    model.release();
    await request;
    const answers = ws.sent.filter((m) => m.type === "whisper.answer");
    expect(answers.length).toBeGreaterThan(0);
    expect(answers.every((m) => !m.candidate)).toBe(true);
  });

  it("sends nothing when the redact lands during the second call of a fresh pass", async () => {
    const s = makeSession();
    const ws = await s.hello("24h");
    await s.say(ws, 1, 2, 3);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => (reached = resolve));
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (++calls === 2) {
          reached();
          await gate;
        }
        return modelReply(init);
      }),
    );
    const request = s.frame(ws, { type: "whisper.request", session_id: SESSION_ID, ask: "open_ask" });
    await waiting;
    await s.redact();
    release();
    await request;
    expect(ws.sent.filter((m) => m.type === "whisper.answer" && m.candidate)).toEqual([]);
  });
});

describe("text erased while the spend is being reported", () => {
  // Reporting spend waits on the registry, between the model's reply and the
  // store, so the check has to come after it.
  it("is not stored by the analysis pass", async () => {
    const s = makeSession();
    const ws = await s.hello("24h");
    await s.say(ws, 1, 2, 3);
    const report = s.holdSpendReport();
    const tick = s.say(ws, 4);
    await report.waiting;
    await s.remove();
    report.release();
    await tick;
    expect(s.storage.holding()).toEqual([]);
  });

  for (const [name, lines] of [
    ["from stored state", [1, 2, 3, 4]],
    ["from a fresh pass", [1, 2, 3]],
  ] as const) {
    it(`is not stored by a pull answered ${name}`, async () => {
      const s = makeSession();
      const ws = await s.hello("24h");
      await s.say(ws, ...lines);
      const report = s.holdSpendReport();
      const request = s.frame(ws, { type: "whisper.request", session_id: SESSION_ID, ask: "open_ask" });
      await report.waiting;
      await s.remove();
      report.release();
      await request;
      expect([...s.storage.map.keys()].filter((k) => k.startsWith("candidate:"))).toEqual([]);
    });
  }
});

describe("a body that finishes arriving too late", () => {
  for (const [path, body] of [["attach", ATTACHMENT], ["results", RESULTS]] as const) {
    it(`is refused by /${path} once the session has ended`, async () => {
      const s = makeSession();
      const ws = await s.hello("ephemeral");
      await s.say(ws, 1);
      const response = await s.slowUpload(path, body, () => s.end(ws));
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "session_ended" });
      expect(s.storage.holding()).toEqual([]);
    });

    it(`is refused by /${path} once the session is deleted`, async () => {
      const s = makeSession();
      await s.hello("24h");
      const response = await s.slowUpload(path, body, () => s.remove());
      expect(response.status).toBe(404);
      expect(s.storage.holding()).toEqual([]);
    });

    it(`is not read by /${path} for a session that doesn't exist yet`, async () => {
      // Otherwise the body could be held open until someone else created the
      // session, past the ownership check made when the request arrived.
      const s = makeSession();
      let read = false;
      const response = await s.slowUpload(path, body, async () => {
        read = true;
      });
      expect(response.status).toBe(404);
      expect(read).toBe(false);
    });
  }
});

describe("a session deleted while its socket is open", () => {
  it("is not written back by the closing analysis", async () => {
    const s = makeSession();
    const ws = await s.hello("24h");
    await s.say(ws, 1, 2, 3);
    const model = heldModel();
    const ending = s.end(ws);
    await model.waiting;
    await s.remove();
    model.release();
    await ending;
    expect(s.storage.map.has("meta")).toBe(false);
    expect(s.storage.holding()).toEqual([]);
  });

  it("stores nothing more, without telling a recording device to stop", async () => {
    const s = makeSession();
    const ws = await s.hello("24h");
    await s.remove();
    const sent = ws.sent.length;
    await s.say(ws, 1);
    await s.frame(ws, { type: "agent.message", id: "q1", text: `About the ${SECRET} set`, at: 1 });
    expect(ws.sent.length).toBe(sent);
    expect(s.storage.holding()).toEqual([]);
  });

  it("is not written back by a hello still waiting on the registry", async () => {
    const s = makeSession();
    s.registry.fetch = async (input: string) => {
      if (input.includes("/_entitlement")) return Response.json({ entitled: false, plan: "pro-relay" });
      await s.remove();
      return Response.json({ ok: true });
    };
    await s.hello("24h", { kind: "user", userId: "user_1" });
    expect(s.storage.map.has("meta")).toBe(false);
  });
});

describe("a filed note the owner deletes", () => {
  const forget = (s: ReturnType<typeof makeSession>, body: unknown) =>
    s.session.fetch(
      new Request(`https://session/session/${SESSION_ID}/notes/delete`, { method: "POST", body: JSON.stringify(body) }),
    );
  const notes = async (s: ReturnType<typeof makeSession>) =>
    (JSON.parse(await s.contextText()) as { session_notes: { id: string; text: string }[] }).session_notes;

  it("is gone, and the session and its other notes stay", async () => {
    const s = makeSession();
    const ws = await s.hello("pinned");
    await s.say(ws, 1);
    await s.push({ notes: [{ text: `call back about the ${SECRET} set` }, { text: "bring the charger" }] });
    // By text: two notes filed in the same millisecond list in either order.
    const doomed = (await notes(s)).find((note) => note.text.includes(SECRET))!;
    const response = await forget(s, { ids: [doomed.id, "no-such-note"] });
    expect(await response.json()).toEqual({ deleted: 1 });
    expect((await notes(s)).map((note) => note.text)).toEqual(["bring the charger"]);
    expect([...s.storage.map.keys()].filter((key) => key.startsWith("agentnote:"))).toHaveLength(1);
    expect(s.storage.map.get("agentnotes:count")).toBe(1);
    expect(s.storage.map.has("meta")).toBe(true);
  });

  it.each([
    ["no owner recorded, another signed-in account", {}, "user:user_2", 403],
    ["no owner recorded, the server's own token", {}, "operator", 200],
    ["its own account", { owner_user_id: "user_1" }, "user:user_1", 200],
    ["another account's", { owner_user_id: "user_1" }, "user:user_2", 403],
    ["the operator's own, an account", { operator_owned: true }, "user:user_2", 403],
  ])("may be taken off a session (%s)", async (_case, owner, identity, status) => {
    const s = makeSession();
    const ws = await s.hello("pinned");
    await s.say(ws, 1);
    await s.push({ notes: [{ text: "bring the charger" }] });
    const [note] = await notes(s);
    const { operator_owned: _o, owner_user_id: _u, ...meta } = s.storage.map.get("meta") as Record<string, unknown>;
    s.storage.map.set("meta", { ...meta, ...owner });
    const response = await s.session.fetch(
      new Request(`https://session/session/${SESSION_ID}/notes/delete?_identity=${identity}`, {
        method: "POST",
        body: JSON.stringify({ ids: [note!.id] }),
      }),
    );
    expect(response.status).toBe(status);
    expect(s.storage.map.has(`agentnote:${note!.id}`)).toBe(status !== 200);
  });

  it("answers an account 200 for a session that is no longer there", async () => {
    const s = makeSession();
    const response = await s.session.fetch(
      new Request(`https://session/session/${SESSION_ID}/notes/delete?_identity=user:user_1`, {
        method: "POST",
        body: JSON.stringify({ ids: ["gone"] }),
      }),
    );
    expect(response.status).toBe(200);
  });

  it("answers 200 for a session that is not there, and refuses a request naming nothing", async () => {
    const s = makeSession();
    expect((await forget(s, { ids: ["gone"] })).status).toBe(200);
    expect((await forget(s, { ids: [] })).status).toBe(400);
    expect((await forget(s, {})).status).toBe(400);
  });
});
