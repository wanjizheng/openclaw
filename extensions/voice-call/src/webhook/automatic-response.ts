import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type { PluginLogger } from "openclaw/plugin-sdk/plugin-entry";
import type { OpenClawPluginApi } from "../../api.js";
import {
  resolveVoiceCallEffectiveConfig,
  resolveVoiceCallNumberRouteKeyForCall,
  type VoiceCallConfig,
} from "../config.js";
import type { CallManager } from "../manager.js";
import { resolveCallAgentId } from "../resolve-call-agent-id.js";
import type { HybridTwilioWebhook } from "./hybrid-twilio.js";

const VOICE_FAREWELL =
  /(拜拜|拜啦|掰掰|白白|再见|\bbye\b|goodbye|see\s*you|先这样|没事了|挂了|挂啦|挂了吧|mua)/i;
const VOICE_HANGUP_REQUEST = /结束通话|挂电话|挂断|\bhang\s*up\b/i;
const VOICE_END_CALL_MARKER = /\[END_CALL\]/gi;

const loadResponseGeneratorModule = createLazyRuntimeModule(
  () => import("../response-generator.js"),
);

export async function handleAutomaticVoiceResponse(params: {
  manager: CallManager;
  config: VoiceCallConfig;
  coreConfig?: OpenClawConfig;
  agentRuntime?: OpenClawPluginApi["runtime"]["agent"];
  logger: PluginLogger;
  hybridTwilio?: HybridTwilioWebhook;
  callId: string;
  userMessage: string;
}): Promise<void> {
  const { manager, config, coreConfig, agentRuntime, logger, hybridTwilio, callId, userMessage } =
    params;
  logger.info(`Auto-responding to inbound call ${callId} chars=${userMessage.length}`);

  const call = manager.getCall(callId);
  if (!call) {
    logger.warn(`Call ${callId} not found for auto-response`);
    return;
  }

  if (!coreConfig || !agentRuntime) {
    logger.warn("Core config or agent runtime missing; skipping auto-response");
    return;
  }

  const response = manager.createAutoResponseGuard(call);
  // Keep the existing farewell path to play the final words before hanging up.
  const relay =
    call.providerCallId &&
    !VOICE_FAREWELL.test(userMessage) &&
    !VOICE_HANGUP_REQUEST.test(userMessage)
      ? hybridTwilio?.openReply(call.providerCallId)
      : undefined;
  const replyStartedAt = performance.now();
  let streamed = "";
  const sendRelay = (text: string, last: boolean): boolean => {
    if (!relay || !response.isCurrent()) {
      return false;
    }
    // Ignore divergent partials. A completed reply after a tool call can be
    // a different message, so still deliver that reply after the spoken preface.
    const token = text.startsWith(streamed)
      ? text.slice(streamed.length)
      : last && text
        ? " " + text
        : "";
    if ((!last && !token) || !relay.send(token, last)) {
      return false;
    }
    if (!streamed && token) {
      const elapsedMs = Math.round(performance.now() - replyStartedAt);
      logger.info(`Conversation Relay first text ${callId} after ${elapsedMs}ms`);
    }
    streamed += token;
    return true;
  };
  let delivered = false;
  const speakResponse = async (text: string): Promise<boolean> => {
    logger.info(`AI response queued ${callId} chars=${text.length}`);
    const endCall =
      config.streaming.hybridMode &&
      (/\[END_CALL\]/i.test(text) ||
        (VOICE_FAREWELL.test(userMessage) && VOICE_FAREWELL.test(text)));
    const result = await manager.speak(callId, text.replace(VOICE_END_CALL_MARKER, "").trim(), {
      ...(endCall ? { endCall: true } : {}),
      listenAfterPlayback: !endCall,
      isCurrent: response.isCurrent,
    });
    delivered ||= result.success;
    return result.success;
  };
  try {
    const { generateVoiceResponse } = await loadResponseGeneratorModule();
    if (!response.isCurrent()) {
      return;
    }
    const numberRouteKey = resolveVoiceCallNumberRouteKeyForCall(call);
    const effectiveConfig = resolveVoiceCallEffectiveConfig(config, numberRouteKey).config;

    const result = await generateVoiceResponse({
      voiceConfig: effectiveConfig,
      coreConfig,
      agentRuntime,
      callId,
      sessionKey: call.sessionKey,
      from: call.direction === "inbound" ? call.from : call.to,
      senderIsOwner: call.direction === "inbound" ? false : undefined,
      agentId: resolveCallAgentId(call),
      transcript: call.transcript,
      userMessage,
      ...(relay
        ? {
            interruptedSpeech: relay.interruptedSpeech,
            onPartialSpokenText: (text: string) => {
              sendRelay(text, false);
            },
          }
        : { onEarlyText: speakResponse }),
    });

    if (result.error) {
      throw new Error(result.error);
    }

    if (!response.isCurrent()) {
      return;
    }
    const finalText = result.text?.replace(VOICE_END_CALL_MARKER, "").trim() ?? "";
    const legacyHangup = !streamed && /\[END_CALL\]/i.test(result.text ?? "");
    if ((streamed || (finalText && !legacyHangup)) && sendRelay(finalText, true)) {
      delivered = true;
      if (streamed) {
        await manager.processEvent({
          id: randomUUID(),
          type: "call.assistant-speech",
          callId,
          providerCallId: call.providerCallId,
          timestamp: Date.now(),
          transcript: streamed,
        });
      }
    } else if (result.text && !result.deliveredEarly && !streamed) {
      await speakResponse(result.text);
    }
  } catch (err) {
    logger.error(`Auto-response error: ${String(err)}`);
    if (streamed) {
      if (!delivered) {
        sendRelay(streamed, true);
      }
    } else if (!delivered && response.isCurrent()) {
      const opening = call.transcript.find((entry) => entry.speaker === "bot")?.text ?? "";
      const languageSample = `${userMessage} ${opening}`;
      const chinese =
        /\p{Script=Han}/u.test(languageSample) &&
        !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(languageSample);
      await speakResponse(
        chinese
          ? "我刚才没能生成回复。我们可以继续聊。"
          : "Sorry, I hit a problem working out a response. Please try again.",
      );
    }
  } finally {
    response.release();
  }
}
