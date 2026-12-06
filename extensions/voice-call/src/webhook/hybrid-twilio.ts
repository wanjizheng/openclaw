import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { rejectWebSocketUpgrade } from "openclaw/plugin-sdk/websocket-runtime";
import { HybridCrHandler } from "../hybrid/cr-handler.js";
import { buildResumeRelayTwiml } from "../hybrid/twiml.js";
import type { CallManager } from "../manager.js";
import type { TwilioProvider } from "../providers/twilio.js";
import type { ProviderWebhookParseResult, WebhookContext, WebhookParseOptions } from "../types.js";
import type { WebhookResponsePayload } from "../webhook.types.js";

/** Twilio's hybrid webhook owns the signed relay upgrade and playback action routes. */
export class HybridTwilioWebhook {
  private relay: HybridCrHandler | undefined;

  constructor(
    private readonly provider: TwilioProvider,
    private readonly manager: CallManager,
    private readonly scheduler: PluginServiceSchedulerV1,
    private readonly relayPath: string,
  ) {
    provider.hybridCr.bind((sid) => manager.getCallByProviderCallId(sid));
  }

  handleUpgrade(
    pathname: string | null,
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): boolean {
    if (pathname !== this.relayPath) {
      return false;
    }
    const origin = this.provider.getPublicUrl();
    if (!origin || this.scheduler.signal.aborted) {
      rejectWebSocketUpgrade(socket, { status: 401 });
      return true;
    }
    const url = new URL(request.url ?? "/", origin);
    const verification = this.provider.verifyWebhook({
      headers: request.headers,
      rawBody: "",
      url: url.toString(),
      method: "GET",
      remoteAddress: request.socket.remoteAddress,
    });
    const admission = verification.ok ? this.provider.hybridCr.claim(url) : undefined;
    if (!admission) {
      rejectWebSocketUpgrade(socket, { status: 401 });
      return true;
    }
    this.relay ??= new HybridCrHandler({
      manager: this.manager,
      scheduler: this.scheduler,
      admission: this.provider.hybridCr,
      speakInitialMessage: (sid) => this.manager.speakInitialMessage(sid),
    });
    this.relay.handleUpgrade(request, socket, head, admission);
    return true;
  }

  openReply(callSid: string) {
    return this.provider.hybridCr.voice ? this.relay?.openReply(callSid) : undefined;
  }

  shouldBlockGreetingInput(callSid: string): boolean {
    return this.provider.getHybridQueue()?.shouldBlockGreetingInput(callSid) ?? false;
  }

  /** Execute only after the shared ingress has verified the signed POST. */
  handleAction(ctx: WebhookContext): WebhookResponsePayload | undefined {
    const query = ctx.query;
    if (query?.crAction) {
      const sid = new URLSearchParams(ctx.rawBody).get("CallSid") ?? "";
      const relay = !this.scheduler.signal.aborted
        ? this.provider.reconnectHybridRelay(new URL(ctx.url), sid)
        : null;
      return relay
        ? {
            statusCode: 200,
            headers: { "Content-Type": "application/xml" },
            body: buildResumeRelayTwiml(relay),
          }
        : { statusCode: 410, body: "Relay connection is no longer current" };
    }
    if (query?.playAction !== "1") {
      return undefined;
    }
    const sid = new URLSearchParams(ctx.rawBody).get("CallSid") ?? "";
    const call = this.manager.getCallByProviderCallId(sid);
    const { callId, playToken, playStep } = query;
    if (
      !call ||
      call.callId !== callId ||
      typeof playToken !== "string" ||
      typeof playStep !== "string" ||
      !/^\d+$/.test(playStep) ||
      this.scheduler.signal.aborted
    ) {
      return { statusCode: 410, body: "Call or playback is no longer active" };
    }
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/xml" },
      body: this.provider.handlePlayNextAction(sid, call.callId, playToken, Number(playStep)),
    };
  }

  parseEvent(ctx: WebhookContext, options: WebhookParseOptions): ProviderWebhookParseResult {
    return this.provider.parseWebhookEvent(ctx, { ...options, deferTwiml: true });
  }

  completeResponse(ctx: WebhookContext, parsed: ProviderWebhookParseResult): void {
    if (parsed.statusCode === 200) {
      // Inbound manager IDs are allocated while processing events.
      parsed.providerResponseBody = this.provider.generateTwimlResponse(ctx);
    }
  }

  close(): void {
    this.relay?.close();
    this.relay = undefined;
    this.provider.hybridCr.invalidateAll();
  }
}
