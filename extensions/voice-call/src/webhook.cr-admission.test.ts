import crypto from "node:crypto";
import { once } from "node:events";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import type {
  RealtimeTranscriptionProviderPlugin,
  RealtimeTranscriptionSessionCreateRequest,
} from "openclaw/plugin-sdk/realtime-transcription";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import { describe, expect, it, vi } from "vitest";
import { normalizeVoiceCallConfig } from "./config.js";
import type { CallManager } from "./manager.js";
import { TwilioProvider } from "./providers/twilio.js";
import type { generateVoiceResponse } from "./response-generator.js";
import { CallRecordSchema, type NormalizedEvent } from "./types.js";
import { VoiceCallWebhookServer } from "./webhook.js";

const mocks = vi.hoisted(() => ({
  generateVoiceResponse: vi.fn<typeof generateVoiceResponse>(),
  createTranscription: vi.fn<(request: RealtimeTranscriptionSessionCreateRequest) => void>(),
  sendAudio: vi.fn<(audio: Buffer) => void>(),
}));
vi.mock("./response-generator.js", () => ({ generateVoiceResponse: mocks.generateVoiceResponse }));

vi.mock("./realtime-transcription.runtime.js", () => ({
  getRealtimeTranscriptionProvider: () => undefined,
  listRealtimeTranscriptionProviders: () => [
    {
      id: "fixture",
      label: "Fixture",
      isConfigured: () => true,
      createSession: (request) => {
        mocks.createTranscription(request);
        return {
          connect: async () => {},
          sendAudio: mocks.sendAudio,
          close: () => {},
          isConnected: () => true,
        };
      },
    } satisfies RealtimeTranscriptionProviderPlugin,
  ],
}));

function xmlUrl(xml: string, element: string, attribute: string): URL {
  const value = new RegExp(`<${element}[^>]* ${attribute}="([^"]+)"`).exec(xml)?.[1];
  if (!value) {
    throw new Error("Missing expected TwiML URL");
  }
  return new URL(value.replaceAll("&amp;", "&"));
}

async function fixture(crVoice?: string) {
  const auth = "synthetic-admission-token";
  const publicUrl = "https://relay.example.test/voice/webhook";
  const scheduler = createTestPluginServiceScheduler();
  const config = normalizeVoiceCallConfig({
    provider: "twilio",
    inboundPolicy: "open",
    serve: { port: 1, bind: "127.0.0.1", path: "/voice/webhook" },
    staleCallReaperSeconds: 0,
    streaming: { enabled: true, hybridMode: true },
  });
  config.serve.port = 0;
  const calls = new Map<string, ReturnType<typeof CallRecordSchema.parse>>();
  const addCall = (sid: string) => {
    const call = CallRecordSchema.parse({
      callId: crypto.randomUUID(),
      agentId: "main",
      providerCallId: sid,
      provider: "twilio",
      direction: "inbound",
      state: "listening",
      from: "+15550000001",
      to: "+15550000002",
      startedAt: Date.now(),
      transcript: [],
      processedEventIds: [],
    });
    calls.set(sid, call);
    return call;
  };
  let currentReply: symbol | undefined;
  const invalidateAutoResponse = vi.fn(() => {
    currentReply = undefined;
  });
  const speak = vi.fn();
  const processEvent = vi.fn<CallManager["processEvent"]>(async (event: NormalizedEvent) => {
    if (event.providerCallId && !calls.has(event.providerCallId)) {
      addCall(event.providerCallId);
    }
    const call = event.providerCallId && calls.get(event.providerCallId);
    if (event.type === "call.speech" && call) {
      return { kind: "final-speech", call, transcript: event.transcript, waiterResolved: false };
    }
    return { kind: "ignored" };
  });
  const manager = {
    getCallByProviderCallId: (sid: string) => calls.get(sid),
    getCall: (id: string) => [...calls.values()].find((call) => call.callId === id),
    processEvent,
    invalidateAutoResponse,
    speak,
    speakInitialMessage: vi.fn(async () => {}),
    updateCallMetadata: vi.fn(async () => {}),
    createAutoResponseGuard: () => {
      const reply = Symbol("reply");
      currentReply = reply;
      return {
        isCurrent: () => currentReply === reply,
        release: () => {
          if (currentReply === reply) {
            currentReply = undefined;
          }
        },
      };
    },
  } as unknown as CallManager;
  let current = true;
  const provider = new TwilioProvider(
    { accountSid: "AC-fixture", authToken: auth },
    {
      publicUrl,
      hybridMode: true,
      streamPath: "/voice/stream",
      crPath: "/voice/cr",
      crVoice,
    },
  );
  provider.setLifecycleGuard(() => current);
  const server = new VoiceCallWebhookServer(scheduler, config, manager, provider, {}, {} as never);
  const local = new URL(await server.start());
  const sockets = new Set<WebSocket>();
  const signature = (url: URL, body = "") => {
    let input = url.toString();
    const params = new URLSearchParams(body);
    for (const key of [...new Set(params.keys())].toSorted()) {
      for (const value of params.getAll(key).toSorted()) {
        input += key + value;
      }
    }
    return crypto.createHmac("sha1", auth).update(input).digest("base64");
  };
  const wire = (url: URL) => {
    const requestUrl = new URL(url);
    requestUrl.protocol = "http:";
    requestUrl.host = local.host;
    return requestUrl;
  };
  const socket = (url: URL, signedUrl = url) => {
    const requestUrl = wire(url);
    requestUrl.protocol = "ws:";
    const ws = new WebSocket(requestUrl, {
      headers: { "x-twilio-signature": signature(signedUrl) },
    });
    sockets.add(ws);
    ws.on("error", () => {});
    return ws;
  };
  const tryUpgrade = async (url: URL, signedUrl = url) => {
    const ws = socket(url, signedUrl);
    const status = await new Promise<number>((resolve) => {
      ws.once("open", () => resolve(101));
      ws.once("unexpected-response", (_request, response) => {
        response.resume();
        ws.terminate();
        resolve(response.statusCode ?? 0);
      });
    });
    return { status, ws };
  };
  const connect = async (url: URL, sid: string) => {
    const ws = socket(url);
    await once(ws, "open");
    ws.send(JSON.stringify({ type: "setup", callSid: sid }));
    return ws;
  };
  const rejected = async (url: URL) => {
    const ws = socket(url);
    return await new Promise<number>((resolve) => {
      ws.once("unexpected-response", (_request, response) => {
        response.resume();
        ws.terminate();
        resolve(response.statusCode ?? 0);
      });
    });
  };
  const post = async (url: URL, body: string) => {
    const result = await fetch(wire(url), {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": signature(url, body),
      },
      body,
    });
    return { status: result.status, body: await result.text() };
  };
  const issue = (sid: string) => {
    const result = provider.hybridCr.issue(publicUrl, "/voice/cr", sid);
    if (!result?.actionUrl) {
      throw new Error("Missing call-scoped grant");
    }
    return { ws: new URL(result.wsUrl), action: new URL(result.actionUrl) };
  };
  return {
    calls,
    addCall,
    manager,
    speakInitialMessage: manager.speakInitialMessage,
    processEvent,
    provider,
    speak,
    socket,
    connect,
    tryUpgrade,
    rejected,
    post,
    issue,
    publicUrl,
    invalidateAutoResponse,
    retire: () => {
      current = false;
    },
    stop: async () => {
      for (const ws of sockets) {
        ws.terminate();
      }
      await server.stop();
      await scheduler.stop();
    },
  };
}

describe("signed CR upgrade and reconnect boundary", () => {
  it("keeps greeting audio out of inbound transcription until the signed playback callback", async () => {
    const f = await fixture("fixturevoice00000000-v3-1_0.4");
    const sid = `CA-${crypto.randomUUID()}`;
    const body = new URLSearchParams({
      CallSid: sid,
      CallStatus: "in-progress",
      Direction: "inbound",
      From: "+15550000001",
      To: "+15550000002",
    }).toString();
    try {
      mocks.createTranscription.mockClear();
      mocks.sendAudio.mockClear();
      const response = await f.post(new URL(f.publicUrl), body);
      expect(response.body).toContain('echoPromptFiltering="true"');
      const call = f.calls.get(sid);
      if (!call) {
        throw new Error("Missing admitted inbound call");
      }
      const media = f.socket(xmlUrl(response.body, "Stream", "url"));
      await once(media, "open");
      const streamSid = "MZ-greeting";
      const token = response.body.match(/<Parameter name="token" value="([^"]+)"/)?.[1];
      media.send(
        JSON.stringify({
          event: "start",
          streamSid,
          start: { callSid: sid, customParameters: { token } },
        }),
      );
      await vi.waitFor(() => expect(f.speakInitialMessage).toHaveBeenCalledWith(sid));
      const stt = mocks.createTranscription.mock.calls[0]?.[0];
      if (!stt) {
        throw new Error("Missing inbound transcription session");
      }
      const update = vi.spyOn(f.provider, "updateCallTwiml").mockResolvedValue(undefined);
      await f.provider.playTts({
        callId: call.callId,
        providerCallId: sid,
        audioUrl: "https://relay.example.test/audio/greeting.mp3",
        text: "这是开场白。",
        initialGreeting: true,
      });
      const sendAudio = async (track: "inbound" | "outbound") => {
        const pong = once(media, "pong");
        media.send(
          JSON.stringify({ event: "media", streamSid, media: { track, payload: "////" } }),
        );
        media.ping();
        await pong;
      };
      await sendAudio("inbound");
      stt.onSpeechStart?.();
      stt.onTranscript("a stray opening transcript");
      expect(mocks.sendAudio).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledOnce();
      expect(f.processEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "call.speech" }),
      );

      const redirect = update.mock.calls[0]?.[1]?.match(/<Redirect[^>]*>([^<]+)/)?.[1];
      if (!redirect) {
        throw new Error("Missing signed playback callback route");
      }
      const done = await f.post(new URL(redirect.replaceAll("&amp;", "&")), body);
      expect(done.body).toContain("<ConversationRelay");
      await sendAudio("inbound");
      expect(mocks.sendAudio).not.toHaveBeenCalled();
      await vi.waitFor(() =>
        expect(f.provider.getHybridQueue()?.shouldBlockGreetingInput(sid)).toBe(false),
      );
      await sendAudio("outbound");
      expect(mocks.sendAudio).not.toHaveBeenCalled();
      await sendAudio("inbound");
      expect(mocks.sendAudio).toHaveBeenCalledOnce();
    } finally {
      await f.stop();
    }
  });

  it("speaks text before the model finishes and drops the rest of an interrupted turn", async () => {
    const voice = "fixturevoice00000000-v4_turbo";
    const f = await fixture(voice);
    const sid = "CA-" + crypto.randomUUID();
    const body = new URLSearchParams({
      CallSid: sid,
      CallStatus: "in-progress",
      Direction: "inbound",
      From: "+15550000001",
      To: "+15550000002",
    }).toString();
    const continueFirst = createDeferred<void>();
    try {
      mocks.createTranscription.mockClear();
      mocks.generateVoiceResponse.mockReset();
      mocks.generateVoiceResponse
        .mockImplementationOnce(async ({ onPartialSpokenText }) => {
          onPartialSpokenText?.("[warmly] 开头先播");
          await continueFirst.promise;
          onPartialSpokenText?.("[warmly] 开头先播，旧话不要再播。");
          return { text: "[warmly] 开头先播，旧话不要再播。", deliveredEarly: false };
        })
        .mockImplementationOnce(async ({ interruptedSpeech, onPartialSpokenText }) => {
          expect(interruptedSpeech).toBe("开头");
          onPartialSpokenText?.("接着说，");
          onPartialSpokenText?.("接着说， [laughs] 这句");
          return { text: "接着说， [laughs] 这句真有趣。", deliveredEarly: false };
        });
      const response = await f.post(new URL(f.publicUrl), body);
      expect(response.body).toContain('ttsProvider="ElevenLabs" voice="' + voice + '"');
      const relay = await f.connect(xmlUrl(response.body, "ConversationRelay", "url"), sid);
      const media = f.socket(xmlUrl(response.body, "Stream", "url"));
      await once(media, "open");
      const token = response.body.match(/<Parameter name="token" value="([^"]+)"/)?.[1];
      expect(token).toBeDefined();
      media.send(
        JSON.stringify({
          event: "start",
          streamSid: "MZ-test",
          start: { callSid: sid, customParameters: { token } },
        }),
      );
      await vi.waitFor(() => expect(f.speakInitialMessage).toHaveBeenCalledWith(sid));
      expect(mocks.createTranscription).toHaveBeenCalledOnce();
      const stt = mocks.createTranscription.mock.calls[0]?.[0];
      if (!stt) {
        throw new Error("Missing inbound transcription session");
      }
      const frames: unknown[] = [];
      relay.on("message", (data) => frames.push(JSON.parse(data.toString())));
      stt.onTranscript("第一句话");
      await vi.waitFor(() =>
        expect(frames).toEqual([
          { type: "text", token: "[warmly] 开头先播", last: false, interruptible: true },
        ]),
      );
      relay.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "开头" }));
      await vi.waitFor(() => expect(f.invalidateAutoResponse).toHaveBeenCalledTimes(3));
      continueFirst.resolve();
      stt.onTranscript("插话以后的新问题");
      await vi.waitFor(() =>
        expect(frames).toEqual([
          { type: "text", token: "[warmly] 开头先播", last: false, interruptible: true },
          { type: "text", token: "接着说，", last: false, interruptible: true },
          { type: "text", token: " [laughs] 这句", last: false, interruptible: true },
          { type: "text", token: "真有趣。", last: true, interruptible: true },
        ]),
      );
      expect(f.speak).not.toHaveBeenCalled();
      expect(f.processEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "call.assistant-speech",
          transcript: "接着说， [laughs] 这句真有趣。",
        }),
      );
    } finally {
      continueFirst.resolve();
      await f.stop();
    }
  });

  it("rejects signatures for a different scheme or query without consuming the WSS grant", async () => {
    const f = await fixture();
    const sid = `CA-${crypto.randomUUID()}`;
    f.addCall(sid);
    try {
      const issued = f.issue(sid);
      const https = new URL(issued.ws);
      https.protocol = "https:";
      const insecure = new URL(issued.ws);
      insecure.protocol = "ws:";
      const noQuery = new URL(issued.ws);
      noQuery.search = "";
      const changedQuery = new URL(issued.ws);
      changedQuery.searchParams.set("crCallSid", "CA-other");
      for (const signedUrl of [https, insecure, noQuery, changedQuery]) {
        expect((await f.tryUpgrade(issued.ws, signedUrl)).status).toBe(401);
      }
      const active = await f.connect(issued.ws, sid);
      active.send(JSON.stringify({ type: "interrupt" }));
      await vi.waitFor(() => expect(f.invalidateAutoResponse).toHaveBeenCalledTimes(1));
      expect(await f.rejected(issued.ws)).toBe(401);
    } finally {
      await f.stop();
    }
  });

  it("rejects legacy static CR URL replay at the real signed upgrade boundary", async () => {
    const f = await fixture();
    const sid = `CA-${crypto.randomUUID()}`;
    f.addCall(sid);
    try {
      // No admission-owner helper: this probe also runs against the pre-fix implementation.
      const legacy = new URL("/voice/cr", f.publicUrl);
      legacy.protocol = "wss:";
      const first = await f.tryUpgrade(legacy);
      if (first.status === 401) {
        // Current positive-grant tests separately prove authenticated CR remains usable.
        expect(first.status).toBe(401);
        return;
      }
      expect(first.status).toBe(101);
      first.ws.send(JSON.stringify({ type: "setup", callSid: sid }));
      first.ws.send(JSON.stringify({ type: "interrupt" }));
      await vi.waitFor(() => expect(f.invalidateAutoResponse).toHaveBeenCalledTimes(1));
      const replay = await f.tryUpgrade(legacy);
      expect(replay.status).toBe(401);
    } finally {
      await f.stop();
    }
  });

  it("rejects a captured consumed GET and mismatched setup without replacing the live socket", async () => {
    const f = await fixture();
    const sid = `CA-${crypto.randomUUID()}`;
    f.addCall(sid);
    try {
      const first = f.issue(sid);
      const active = await f.connect(first.ws, sid);
      active.send(JSON.stringify({ type: "interrupt" }));
      await vi.waitFor(() => expect(f.invalidateAutoResponse).toHaveBeenCalledTimes(1));
      expect(await f.rejected(first.ws)).toBe(401);
      const fresh = f.issue(sid);
      const wrong = await f.connect(fresh.ws, "CA-another-call");
      await once(wrong, "close");
      expect(active.readyState).toBe(WebSocket.OPEN);
      active.send(JSON.stringify({ type: "interrupt" }));
      await vi.waitFor(() => expect(f.invalidateAutoResponse).toHaveBeenCalledTimes(2));
      expect(await f.rejected(fresh.ws)).toBe(401);
    } finally {
      await f.stop();
    }
  });

  it("returns a fresh signed action reconnect URL once; captured old POST never rotates it again", async () => {
    const f = await fixture();
    const sid = `CA-${crypto.randomUUID()}`;
    f.addCall(sid);
    try {
      const first = f.issue(sid);
      const initial = await f.connect(first.ws, sid);
      initial.send(JSON.stringify({ type: "interrupt" }));
      await vi.waitFor(() => expect(f.invalidateAutoResponse).toHaveBeenCalledTimes(1));
      expect((await f.post(first.action, "CallSid=CA-other")).status).toBe(410);
      const body = new URLSearchParams({ CallSid: sid }).toString();
      const issue = vi.spyOn(f.provider.hybridCr, "issue");
      const next = await f.post(first.action, body);
      expect(next.status).toBe(200);
      const nextUrl = xmlUrl(next.body, "ConversationRelay", "url");
      expect(nextUrl.toString()).not.toBe(first.ws.toString());
      // A lost action HTTP response can be retried, without issuing or rotating its grant.
      const replay = await f.post(first.action, body);
      expect(replay).toEqual(next);
      expect(xmlUrl(replay.body, "ConversationRelay", "url").toString()).toBe(nextUrl.toString());
      expect(issue).toHaveBeenCalledTimes(1);
      expect(initial.readyState).toBe(WebSocket.OPEN);
      initial.send(JSON.stringify({ type: "interrupt" }));
      await vi.waitFor(() => expect(f.invalidateAutoResponse).toHaveBeenCalledTimes(2));
      const resumed = await f.connect(nextUrl, sid);
      resumed.send(JSON.stringify({ type: "interrupt" }));
      await vi.waitFor(() => expect(f.invalidateAutoResponse).toHaveBeenCalledTimes(3));
      expect(await f.rejected(nextUrl)).toBe(401);
      expect(await f.post(first.action, body)).toEqual(next);
      expect(issue).toHaveBeenCalledTimes(1);
      expect(await f.rejected(nextUrl)).toBe(401);
      resumed.send(JSON.stringify({ type: "interrupt" }));
      await vi.waitFor(() => expect(f.invalidateAutoResponse).toHaveBeenCalledTimes(4));
      const action = xmlUrl(next.body, "Connect", "action");
      expect((await f.post(action, body)).status).toBe(200);
    } finally {
      await f.stop();
    }
  });

  it("binds initial grants after manager admission and preserves duplicate POST identity", async () => {
    const f = await fixture();
    const sid = `CA-${crypto.randomUUID()}`;
    const body = new URLSearchParams({
      CallSid: sid,
      CallStatus: "in-progress",
      Direction: "inbound",
      From: "+15550000001",
      To: "+15550000002",
    }).toString();
    try {
      const initial = await f.post(new URL(f.publicUrl), body);
      expect(initial.status).toBe(200);
      const wsUrl = xmlUrl(initial.body, "ConversationRelay", "url");
      expect(wsUrl.searchParams.get("callId")).toBe(f.calls.get(sid)?.callId);
      const replay = await f.post(new URL(f.publicUrl), body);
      expect(replay.status).toBe(200);
      expect(replay.body).not.toContain("crToken");
      expect(replay.body).not.toContain("crAction");
      expect(replay.body).not.toContain("ConversationRelay");
      const active = await f.connect(wsUrl, sid);
      active.send(JSON.stringify({ type: "interrupt" }));
      await vi.waitFor(() => expect(f.invalidateAutoResponse).toHaveBeenCalledTimes(1));
      expect(await f.rejected(wsUrl)).toBe(401);
      expect(f.processEvent).toHaveBeenCalledTimes(1);
    } finally {
      await f.stop();
    }
  });

  it.each(["terminal", "retired"])("rejects %s service/call admission", async (boundary) => {
    const f = await fixture();
    const sid = `CA-${crypto.randomUUID()}`;
    const call = f.addCall(sid);
    try {
      const issued = f.issue(sid);
      if (boundary === "terminal") {
        call.state = "hangup-bot";
      } else {
        f.retire();
      }
      expect(await f.rejected(issued.ws)).toBe(401);
    } finally {
      await f.stop();
    }
  });
});
