# OpenClaw custom fork changelog

## 2026.12.3

- Replay the 2026.12.2 custom changes onto upstream 2026.12.3.
- Apply the current inbound policy when restoring calls. Calls rejected during restore still use the custom terminal persistence and cleanup hooks, including call reporting and cleanup recovery.
- Retain the custom Voice Call and Discord packages, agent-scoped contacts, greeting audio, and the transactional migration and rollback checks.

## 2026.12.2

This release ports the custom fork from OpenClaw 2026.10.4 to upstream 2026.12.2. The deployed core, Voice Call, and Discord packages were built from `cfc255209fc`.

### Voice Call and Discord

- Preserve Twilio Media Streams and ConversationRelay in hybrid mode, including signed callbacks, replay handling, barge-in, and hangup after the last audio finishes. Outbound calls prepare greeting audio before dialing and retry synthesis after answer if preparation fails. An empty inbound greeting uses the built-in greeting.
- Keep the contact list and assistant identity scoped to the call's agent. Preserve Chinese Markdown summaries, delivery to the explicitly configured Discord destination, and cleanup limited to the ended call's session and audio. Move cleanup records to the current keyed-store API and retain recovery of existing records.
- Keep the Discord voice UDP socket-close guard and upstream PCM handling. Reuse upstream agent terminal-write settlement and preserve upstream per-number routing, voicemail, and requester reports.

### Updates and state migration

- Run native config migration before replacing plugins when the previous config needs it. Use the candidate plugin's own schema to validate retained settings for a state-only Doctor contract. Require the deferred paths to belong to that plugin and leave state migration for post-core Doctor.
- Verify all three package roles by source and archive identity and check the running Gateway's build ID at readiness. After restoring a checkpoint, wait for the previous Gateway to become ready before recording the rollback result.
- Native migration moves the four two-hour Heartbeat schedules to ordinary automations and preserves their destinations and scratch state. Upstream 2026.12.2 retires the built-in weekly Skill Workshop review jobs.

### Verification

- Passed 947 Voice Call tests, 345 related core and Discord tests, 16 plugin migration tests, and 27 release tool tests. The test-fixture follow-up covers the current config defaults, keyed-store API, and isolated audio URL resolution.
- Rehearsed the upgrade with the previous Voice Call, Discord, and DeepSeek packages installed. Verified the exact custom packages, Gateway health and build identity, provider registration, OpenAI media-stream initialization, and the configured DeepSeek response model in the catalog. Production health and plugin activation checks also passed. Phone calls and Discord sends were simulated in regression tests.
- Verified the WSL2 command line, Gateway, and Node Host on the official Node.js 26.14.0 LTS binary.
