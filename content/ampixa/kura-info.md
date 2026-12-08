---
title: "Kura — the live voice agent"
date: 2026-12-08
description: "In-depth developer reference for Kura: the call path, package architecture, boundary data, configuration, coupling, tests, and the live k2 deployment."
---

> **Audience:** developers who need to work on, or reason about, Kura at depth — not end users.
> **Snapshot:** this describes the `reshape-v1` branch, the live code of **2026-11-23** (k2 snapshot `live-2026-11-23`) moved behind package boundaries. Behaviour is unchanged; `PARITY.md` holds the evidence, `RESHAPE_CHANGES.md` lists every edit that was more than a move, and `ARCHITECTURE.md` describes the call path, boundary data, and remaining couplings. File:line references point into `kura_hat/` on the baseline.

## What Kura is

Kura is a **Nepali/English phone-style voice agent**. A browser call flows through four stages:

1. the **password gate** and the **call gateway**;
2. a **per-call worker**, which runs echo cancellation, streaming ASR with a second-pass decoder, the hearing policy, the end-of-turn head, the floor controller, the LLM with tools and RAG, and the TTS;
3. **paced playout**;
4. a **session recording**.

The key structural idea: the input side and the output side are two independent sample clocks, and the **controller is a pure function of timestamped events** sitting between them. Everything that touches a model, a process, or the network lives *outside* the controller, behind four engine interfaces (`AsrEngine`, `LlmEngine`, `TtsEngine`, and the `ToolPolicy`).

## Repo map (packages)

| Path | Owner | What |
|---|---|---|
| `kura_core/` | all teams | Shared typed events and messages, engine Protocols, clock, config, logging, child-process helpers, model-free text tools, and the fake engines |
| `kura_asr/` | ASR | AEC, VAD, streaming ASR + second pass, hearing features, end-of-turn head. Interface: `AsrEngine` |
| `kura_controller/` | controller | Floor control, fillers, language policy, mood, domain gates, interruption rules, hearing policy. A pure function of events; imports only `kura_core` |
| `kura_llm/` | LLM | Prompts and modes, the llama.cpp client, tool schemas and runners, KB/RAG, Jyotish and Money Mitra tools. Interface: `LlmEngine` |
| `kura_tts/` | TTS | Text normaliser (`tts_text`), TTS engine and child, voices, clips, phone line. Interface: `TtsEngine` |
| `kura_server/` | server | aiohttp app, sessions, workers, recording, and the wiring of the four engines. `dev_server.py` runs it with fake engines |
| `kura_hat/` | server | Compatibility aliases only. `python -m kura_hat.server` and every `import kura_hat.X` work as on live |
| `tests/{asr,controller,llm,tts,server,e2e}/` | per package | The live test suite, split per package, plus `test_kr1_*`: boundaries, fakes and adapters |
| `static/` | server | The browser page and audio worklet, the calibration page, kundli/Money Mitra/LLM-steps renderers |
| `harness/` | all | Replay, scoring and gate scripts from past releases; `scripted_call.py`, `controller_replay.py`, `private_fixtures.py` |
| `fixtures/`, `rag/`, `ops/`, `moneymitra_feed/` | as before | Frozen gate inputs, the Khalti KB, operator notes and `ops/private_fixtures.py`, the NEPSE feed |
| `k2_runtime/` | server | The live launch files from outside the source dir: `multiuser_v1` supervisor, gateway, control script, config, `hat_gate.py`, `run_*_k2.sh` |

## Processes and threads (the overall architecture)

```
browser ──https/wss──> Cloudflare ──> hat_gate.py :8945 ──> gateway.py :8820 ──lease──> worker :8831 | :8832
                                      (password/code,       (one idle worker per WebSocket,   python -m kura_hat.server
                                       cookie, caller-IP     serves index.html,                (one call at a time)
                                       headers)              proxies the rest)                        │
                                                                                              llama-server :8811 (4 slots)
```

One `Hat` per worker process owns everything that lives for the whole process: models in child processes, KBs, web clients, voices and clips. `Hat.session` holds the one active `Session`. A second call to a busy worker gets `409`.

| Process | Started by | Code | Role |
|---|---|---|---|
| `service.py` | `control.py start server` | `k2_runtime/multiuser_v1/service.py` | Supervisor. Starts the workers, then the gateway. Restarts a crashed child, at most 3 times in 300 s |
| gateway | `service.py` | `multiuser_v1/gateway.py` | Leases a worker per WebSocket, releases it when that worker's `/busy` is idle (up to 8 s). `/calib/upload` is exclusive |
| worker | `service.py`, `cwd = source` | `kura_hat/server.py` | aiohttp app; event loop; VAD; controller; recorder |
| `asr` child | `Hat.start_children`, mp **spawn** | `workers._stream_child("asr", final_dir=…)` | Streaming ASR (sherpa-onnx int8 transducer), plus the full-context second-pass decoder and a 120 s audio ring |
| `asr_ref` child | spawn, only with `--aec raw --echo-veto on` | `_stream_child("asr")` | The same streaming model run on the played samples, for the echo-word veto |
| `head` child | spawn | `_stream_child("head")` | Turn head C: P(SHIFT) every 80 ms from GA-55k encoder taps |
| `tts` child | spawn | `workers._tts_child(cfg)` | Pocket TTS student. Also generates clips at start-up when any are missing |
| echo child | `asyncio.create_subprocess_exec(… "-m", "kura_hat.echo_child", "--arm", "linear")` | `echo_child.py` | Linear AEC (NLMS + Wiener post-filter), framed binary over stdin/stdout |
| llama-server | `control.py start llm` | external | OpenAI-compatible `/v1/chat/completions`, 4 slots × 8192 tokens |

Spawned children re-import the main module (`kura_hat.server`) as `__mp_main__`. Each `ChildWorker` has one reader thread that posts to the event loop with `call_soon_threadsafe`. Other thread pools: `kb_pool` (1), `WebSearch` (8), `JyotishWeb` (2×2), `calib` (1). Every child and the loop thread set macOS QoS to user-interactive. Logging is configured only in `server.main()`, so `LOG.info` inside children is dropped.

## One call, end to end

**Clocks.** Input counts *session mic samples* at 16 kHz since the call started; the worklet counter starts at 0 and the server rejects gaps. Output counts a separate *playout index* (`playout_start`, `played_upto`, `flushed_upto`), also 16 kHz. The controller's `now` is `Session.mic_now()` — the last uplink end extrapolated by wall time, capped at +3200 samples. The controller reads no clock.

1. **Uplink.** Every 256 samples the worklet sends a binary `KH01` frame (`<4sQqHBB>`): magic, `mic_start` u64, `played_upto` i64, `n` u16, `flags` u8 (bit 0 = paused), pad, then `mic` int16[n] and `played` int16[n] (exactly what went to the speaker, ambience included). The server checks contiguity and length, writes both tracks to the recorder, then calls `ctrl.on_client_cursor(now, played_upto, paused)`.
2. **AEC.** Runs only when the hello reports `echoCancellation: false` and the server runs `--aec raw`. Each frame goes to the echo child; the cleaned 256-sample block comes back one block late. Backlog or child failure triggers `degrade_aec`: the call continues on the raw mic and never ends because of the canceller.
3. **VAD and the echo-aware gate.** Silero v5 on 512-sample windows. Without AEC: `on_vad(now, p, ws, we)`. With AEC: an `EchoAwareGate` keeps a window only if its cleaned energy clears the residual echo by `margin_db`.
4. **Streaming ASR.** Mic blocks go to the `asr` child as `("block", sid, float32 bytes)`; the child replies `("result", sid, (tokens, ts_s), ms)` when the token count grows; `on_worker` converts timestamps to samples and calls `on_asr`.
5. **Echo-word veto.** On raw-mic calls the `asr_ref` child decodes the *played* audio. Two or more consecutive matching words inside `[-1.0 s, +0.2 s]` mark mic tokens as echo (`fix4b` passes the set as `on_asr`'s fourth argument).
6. **End-of-turn head.** `mic + played/32768` goes to the `head` child, which low-passes at 3.8 kHz, runs the taps encoder, and emits `{k, p_shift, …}` every 80 ms. Endpoint policy: head (threshold 0.50, floor 350 ms, fallback 1200 ms) or timer (700 ms).
7. **Commit and the second pass (TWO-PASS2).** At commit the controller emits `FINAL_DECODE {start, end, promoted}`. `Session._start_final` queues `("final", sid, "gen:seq", start, end, deadline)` behind the blocks and arms a 240 ms timer. The child decodes the span from its ring (Silero segments, beam 4) and returns text plus `hearing` audio features. Timeout, error or `empty_final` becomes `on_final_fallback`.
8. **Hearing policy (HEAR1, `--hearing on`).** `hearing.decide(text, features, thresholds, streaming_evidence)` returns OK, UNSURE, CANT_HEAR, TOO_NOISY or MANY_TALKERS. `HearingPolicy` withholds tools while uncertain; non-OK states play a recovery filler instead of an LLM turn.
9. **Controller → LLM.** `_start_llm` may answer by rule (restriction, wait/repeat, mode intro), route a tool deterministically (`tool_router`: Jyotish, Money Mitra), or build a request with `PrefixHistory.project` plus `build_messages`. Result: `START_LLM {step, messages, tools: ToolOffer, speculative}`. The server streams `llm.stream_chat` and feeds back `on_llm_delta`, `on_llm_tool_call`, `on_llm_done`, `on_llm_error`.
10. **Tools and RAG.** A validated call becomes `EXECUTE_TOOL {call_id: "call_{gen}_{step}", name, arguments}`, run by `ToolRunner` through `workflow.ToolBackend.execute` under one timeout, then `on_tool_result`. `_finish_tool` speaks `say_first_ne`, appends the assistant `tool_calls`/`tool` messages to the step context, and starts the next step. KBs are BM25 plus an E5/LSA reranker (Khalti), `ModeKB` (gov) and `TrustKB` (trust); searches run in `kb_pool`.
11. **TTS.** Speech text is cut into chunks (`take_chunks*`) and emitted as `TTS_CHUNK {seg, text, voice[, delivery]}`. The child runs `tts_text.speakable`, synthesises with seed 42, resamples 24→16 kHz with soxr, and returns `("tts_pcm", …)` then `("tts_done", …)`. In phone mode, `PhoneFilter` applies G.711 on the event loop.
12. **Paced playout.** After every controller call, `release()` drains `ctrl.pull_audio(now)`, returning `AudioOut(gen, seg, kind, playout_start, pcm)` kept at most `lead_ms` (400 on k2) ahead of the client cursor. Each `AudioOut` goes down as a `KA01` binary frame. Pause/resume/flush are JSON; a flush ack drives `on_flush_ack`, which fixes the heard prefix.
13. **Session recording** (`recorder.py`) → `~/kura_hat/sessions/<YYYYmmddTHHMMSSZ_6hex[_label]>/`: `two_track.wav` (int16 16 kHz; ch 0 mic, ch 1 played), `three_track.wav` (raw-mic AEC only), `trace.jsonl` (one event per line), `meta.json` (written at close: session, client, `ControllerConfig`, llm, hashes, system prompt, mode/voice, kb, git commit, connection, loop lag, tool timings, then the controller snapshot).

## Data that crosses each boundary

| Boundary | Message | Exact shape |
|---|---|---|
| page → worker | uplink frame | `KH01` (above); JSON `hello {client, ua, base_latency, output_latency, context_rate, track, mode, phone_line, ambience, amb_gap, voice}`, `set_voice`, `mark`, `stats`, `ack {what, gen, mic_sample, played_upto}` |
| worker → page | downlink frame | `KA01` (above); JSON `ready`, `pause/resume/flush {gen, interruption, flushed_upto?}`, `event {...}`, `voice`, `error`, `live_state {topic,...}`, `mm_card` |
| server → ASR child | queue tuples | `("new", sid)`, `("block", sid, f32 bytes)`, `("final", sid, rid, start, end, deadline)`, `("stop",)` |
| ASR child → server | queue tuples | `("ready", info)`, `("result", sid, (tokens, ts_s), ms)`, `("final_result", sid, rid, text, ms, info)`, `("final_error", …)`, `("error", tb)` |
| head child → server | queue tuples | `("result", sid, [{k, p_shift, p_speech, encoder_ms, head_ms, win_start, win_end}], ms)` |
| server → TTS child | queue tuples | `("job", key, seg, text, t_queued[, voice[, delivery]])`, `("cancel", key)`, `("prewarm",)`, `("stop",)` |
| TTS child → server | queue tuples | `("ready", info)`, `("tts_pcm", key, seg, int16 bytes)`, `("tts_done", key, seg, {cancelled, frames, first_pcm_ms, wait_ms, synth_ms, voice?, tts_text?, …})`, `("tts_prewarm", …)` |
| server ↔ echo child | binary | `HDR "<4sIQH"`; in `AER1` config / `AEB1` block / `AES1` stop; out `AEY1` info / `AEO1` 9×f64 stats + f32[n] / `AEE1` error |
| ASR side → controller | method calls | `on_vad(now, prob, win_start, win_end[, raw_prob])`, `on_asr(now, tokens, ts_samples[, echo_indices])`, `set_echo_tokens`, `on_head`, `on_final`, `on_final_fallback`; hearing = `{rms_dbfs, snr_db, plateau_fraction, duration_s, token_posterior, overlap_fraction}` |
| controller → host | `Action(kind, gen, payload)` | `start_llm`, `cancel_llm`, `tts_chunk`, `cancel_tts`, `pause_playback`, `resume_playback`, `flush_playback`, `execute_tool`, `cancel_tool`, `final_decode`, `cancel_final`, `trace`. Every kind is checked against `LEGAL[floor]` |
| controller → playout | `AudioOut` | `(gen, seg, kind ∈ speech/clip/bc, playout_start, pcm int16)` |
| LLM → controller | method calls | `on_llm_delta`, `on_llm_tool_call(name, arguments: str)`, `on_llm_done(finish_reason)`, `on_llm_error` |
| tools → controller | method call | `on_tool_result(now, gen, call_id, result: dict)`; result `{status, code?, say?, say_alt?, say_first_ne?, display_event?, ...}` |
| TTS → controller | method calls | `on_tts_pcm`, `on_tts_done` |
| server → LLM | HTTP | `POST /v1/chat/completions {model, messages, stream:true, temperature 0, max_tokens 400, seed 0, tools?, parallel_tool_calls:false}`. For a `bolt` model: `chat_template_kwargs.tools` = wire tools, and `tool_choice:"none"` plus a grammar when no tools are legal |

**TRACE is a functional API.** The server drives Money Mitra's `note_user_turn`, `KundliMemory.note_caller_turn` and `ToolRunner.on_controller_result` from the `commit`, `routed_tool`, `llm_request` and `tool_result` trace payloads.

## Packages, in depth

### `kura_core` — shared types, protocols, model-free tools

Imported by every package; imports no other `kura_*` package (`tests/controller/test_kr1_boundaries.py` enforces this).

- `events.py` — the action vocabulary: `Action`, `AudioOut`, `Floor`, action-kind constants, `IllegalAction`, `ControllerError`, plus `TypedDict`s documenting every dict payload that crosses a boundary.
- `engines.py` — Protocols: `AsrEngine`, `LlmEngine`, `TtsEngine`, `ToolPolicy`, `Clock`.
- `clock.py` — `SampleClock` and `WallSampleClock`.
- `config.py` — `load_service_config` for `multiuser_v1/config.json`; `python -m kura_core.config <config.json>` validates a deploy.
- `log.py` — the `kura_hat.<module>` logger-name convention (keeps live log names unchanged).
- `proc.py` — `ChildWorker`, `WorkerDeadError`, parent-alive checks (the generic half of the old `workers.py`).
- `qos.py` — macOS thread QoS for latency-critical threads.
- `llm_request.py` — request notes, `ToolOffer`, `mode_messages`, `assemble_turn_notes`.
- `text/` — the model-free text tools: Nepali/English number words and `reply_language`, spoken-number→int tables, the FIX3 calculator, `tokens_to_text`.
- `fakes.py` — `FakeAsr` (replays recorded events), `FakeLlm` (scripted `stream_chat`), `FakeTts` (silence, 60 ms/char, min 200 ms), `FakeTools`, plus protocol-exact `fake_stream_child` / `fake_tts_child` for the dev server.

### `kura_asr` — the ASR side

Covers echo cancellation, VAD, streaming ASR + second pass, hearing features, end-of-turn head.

- `asr.py` — `StreamingASR`/`ASRStream` (sherpa-onnx int8 transducer) and `FullContextASR` (the TWO-PASS2 second pass). Model hashes pinned in code.
- `vad.py` — Silero v5, 512-sample windows.
- `echo.py` / `echo_child.py` / `echo_client.py` / `echo_calib.py` — linear AEC in a child (`-m kura_hat.echo_child`); per-TTS calibration. `echo.py` imports only numpy at top level, because the aec3 arm imports it from another venv.
- `echo_veto.py` — echo-word veto from a second ASR on the played audio.
- `hearing_features.py` — HEAR1 audio features, computed in the ASR child (the *policy* half lives in `kura_controller`).
- `turnhead.py` + `vendor/ga_runtime.py` — end-of-turn head C. `vendor/ga_runtime.py` is sha256-pinned by `turnhead.py` and must stay byte-identical next to it.
- `worker.py` — the ASR/head child-process main (`_stream_child`, `_final_request`, `AudioRing`).
- `engine.py` — `ChildAsrEngine`, the `AsrEngine` Protocol over the child processes.

**Interface.** `AsrEngine` takes caller audio and emits `("asr", tokens, ts_samples)`, `("head", k, p_shift, win_start)`, `("final", gen, text, hearing)`, `("final_fallback", gen, reason, hearing)`. The server still drives the children through their queue protocol (ARCHITECTURE.md §3).

### `kura_controller` — the floor controller

Floor control, interruption/turn-taking rules, fillers, reply language, free-mode mood, domain gates, hearing policy, conversation history and request notes.

The controller is a **pure function of timestamped events**: it reads no clock, does no I/O, and starts no threads. It imports only `kura_core` and itself (one lazy call-time import into `kura_llm.moneymitra` is allowed and listed).

- `controller.py` — `HatController`, `ControllerConfig`, `EndpointPolicy`, `SpeakRule`, legality masking, chunking. Re-exports the action types from `kura_core.events`.
- `turn_policy.py` — TURNS1/FIX4b text rules (final change, pause words).
- `filler_bank.py` — authored fillers and `FillerSelector`. Its RNG is OS-seeded on live; replays seed it.
- `lang_policy.py` — `LanguageState`, `render_tool_say`, `language_note`.
- `request_policy.py` / `conversation_policy.py` / `tool_requirement.py` / `speech_style.py` — domain gates and the wait/repeat/anti-repeat rules.
- `persona.py` — free-mode mood (`PersonaPolicy`).
- `hearing.py` — HEAR1 thresholds, evidence, `decide`, `HearingPolicy` (audio features are in `kura_asr`).
- `prompt_prefix.py` — `PrefixHistory`: the frozen history projection and the FIX10b policy view.
- `vendor/ledger/` — entity capture and ITN; `number_spellings_v2.json` is sha-pinned, `name_lexicon_v1.json` is call-derived and stays on k2.

**Interface.** Events in: `on_vad`, `on_asr`, `set_echo_tokens`, `on_head`, `tick`, `on_final`, `on_final_fallback`, `on_llm_*`, `on_tool_result`, `on_tts_pcm`, `on_tts_done`, `on_client_cursor`, `on_flush_ack`, `set_voice`, `start_scripted_turn`. `Action`s come out of every call; `pull_audio(now)` returns `AudioOut`s.

### `kura_llm` — prompts, client, tools, RAG

- `llm.py` — `stream_chat`: streaming OpenAI-compatible client with native tool calls; `LLMConfig`.
- `engine.py` — `HttpLlmEngine` over `stream_chat`.
- `prompts.py` / `modes.py` / `ampixa_*.py` — system prompts, the 7 modes, `build_messages` with prefix-stable context fitting.
- `workflow.py` — tool schemas, `WorkflowTools` (the `ToolPolicy`), `ToolBackend`. The get_kundli `details` example is read from `private/runtime_strings.json`.
- `kb.py` / `kb_semantic.py` / `kb_e5.py` / `mode_kb.py` / `trust_kb.py` — BM25 plus the E5/LSA rerankers. `kb_e5.py` and `kb_semantic.py` check their own sha256 against the KB's `e5/meta.json`; any edit makes retrieval fall back to BM25.
- `websearch.py`, `khalti_mock.py` — web search; the simulated Khalti account backend.
- `kundli.py` / `panchang.py` / `birth_parse.py` / `gazetteer.py` / `jyotish_web.py` / `saita_router.py` / `jyotish_turns.py` — live Jyotish.
- `mm_*.py`, `moneymitra.py` — Money Mitra.

**Interface.** `LlmEngine.stream(messages, tools, on_delta, on_tool_call, on_done)`.

### `kura_tts` — the TTS side

- `tts_text.py` — `speakable`: reply text → text the TTS tokenizer encodes. Number words and `reply_language` live in `kura_core/text/numbers.py` and are re-exported here. **These number words and the language vote are also used outside TTS** (by the controller's gates and the LLM prompt builder).
- `tts.py` + `runtime_soup_tags.py` — engine loader; pins the default voice sha256, loads the soup engine by path next to `tts.py`.
- `worker.py` — the TTS child-process main.
- `engine.py` — `ChildTtsEngine`.
- `voices.py` / `clips.py` — voice manifest, V1 QA gate, picker; per-voice cached clips. Clips import the controller's filler texts.
- `phone_audio.py` — the G.711 phone line and ambience loop.

**Interface.** `TtsEngine.synthesize(key, seg, text, voice, delivery, on_pcm, on_done)` → int16 LE mono 16 kHz in 80 ms chunks, then a `TtsDoneInfo`.

### `kura_server` — the server and the wiring

- `server.py` — `Hat` (per process), `Session` (per call), `ws_handler`, `main()` (the CLI = the live `hat_args`), `code_version`, `load_speak_rule`.
- `speak_rule.json` — the frozen E1 speak rule, read next to `server.py`.
- `recorder.py` — the session evidence.
- `toolrun.py` / `live_panel.py` / `loopmon.py` / `calib.py` — tool tasks, page telemetry, loop-lag monitor, calibration upload.
- `dev_server.py` — the live server code with fake ASR/head/TTS children and a generated dev home (no model).

The live start command is unchanged: `python -m kura_hat.server <hat_args>` with `cwd` = the tree. `kura_hat/server.py` is the compatibility entry point.

## Global state and nondeterminism

- `Hat` holds per-process state (children, KBs, web clients, voices, clips, `kb_pool`); `Session` holds per-call state. No two `HatController` instances share mutable state.
- Module-level, built at import and immutable: `modes.MODES`, `filler_bank.BANK/TEXTS`, `gazetteer.PLACES`, `moneymitra.NE_NAME`, the ledger tables, `tts_text._SKEL`.
- Caches: `prompts.estimate_tokens` (`lru_cache(8192)`), `controller._tool_text_re` (unbounded, pure), `JyotishWeb` (600 s page cache).
- Shared by design: `lang_state` (controller ↔ MoneyMitra), `KundliMemory` (observer ↔ tool backend), `PersonaPolicy` (persona ↔ speech_guard).
- **Nondeterminism:** `FillerSelector(rng=None)` seeds `random.Random()` from the OS, so filler choice is not a pure function of events; `jyotish_turns.capture_birth` reads `datetime.now(NPT)` when no `today` is passed.

## Configuration

The worker CLI (`server.py:1518-1600`) carries everything; live values are in `RUNTIME_DEPENDENCIES.md`.

| Part | Reads |
|---|---|
| server | `--host/--port`, `--sessions-dir`, `--modes`, `--mode-kb`, `--voices-dir`, `--clips-dir`, `--filler-bank-dir`, `--ambience-file`, `--calib-dir`, `--backchannel`, `--block-patro`; `HOME/kura_hat/{models,sessions,rag}`; `static/` = `parents[1]`; `speak_rule.json` and the echo hash next to `server.py` |
| ASR | `--two-pass-final`, `--final-model-dir`, `--aec`, `--aec-margin-db`, `--aec-calib`, `--echo-veto`, `--aec-confirm`; `MODELS/asr_long1c95k_c16_int8`, `MODELS/taps`, `MODELS/head_C` |
| controller | `ControllerConfig`, set from `--lead-ms`, `--llm-slot-tokens`, `--speak-gate`, `--tool-filler`, `--filler-bank-dir`, `--hearing(-config)`, `--two-pass-final`, `--turn-policy`, `--filler-policy`, `--turn-start-think`, `--filler-delay-ms`, `--backchannel`; endpoint from `?policy=` |
| LLM | `--llm-url`, `--llm-model`, `--llm-slot-tokens`, `--llm-sha256`, `--prewarm`, `--kb-dir`, `--web-search`, `--tool-timeout-s`, `--tool-latency-s`, `--kb-latency-s`; env `KURA_MM_DIR`, `KURA_HAT_BLOCK_PATRO`, `KURA_PRIVATE_STRINGS` |
| TTS | `--voices-dir`, `--clips-dir`; `~/cs_work/agent_tts/...` (tokenizer, default voice); `SOUP_*` env |

The live `hat_args` are:

```
--modes khalti,jyotish,gov,ampixa,stock,free
--two-pass-final on --turn-policy fix4b --hearing on --lead-ms 400
--filler-policy filler2 --turn-start-think on --filler-delay-ms 2000
--llm-url http://127.0.0.1:8811/v1 --llm-model Nemotron-3.5-Bolt-E4B-Q4_K_M
```

## Coupling today

Each line gives the dependency, where it is, and what it means for independent teams (from ARCHITECTURE.md §7).

1. **controller → hearing** — `hearing.py` mixes the ASR-side `audio_features` (numpy, ASR child) with the policy (`decide`, `HearingPolicy`) the controller runs.
2. **controller → calculate → birth_parse → gazetteer + nepali_datetime; → tts_text** — importing `expression`/`has_binary_operation` pulls in the Jyotish tables and the TTS text module.
3. **controller policy → tts_text** — `reply_language`, `_N0_99`, `read_number/cardinal/en_*` are pure number words, not TTS.
4. **request_policy → moneymitra/mm_market** — a controller domain gate depends on the Money Mitra backend, which reads `KURA_MM_DIR` and uses `fcntl` at import.
5. **prompt_prefix ↔ controller policy** — the LLM prompt builder depends on controller policy, and the controller depends on `prompt_prefix`.
6. **TTS → controller** — `clips.py` imports `controller.tokens_to_text` and `filler_bank.TEXTS`; the TTS child imports the whole controller.
7. **workers.py mixes ASR, head and TTS** — every child imports every model stack; the TTS child uses `asr.StreamingASR` for clip checks.
8. **Types defined in the controller** — `Action`, `AudioOut`, action kinds, `Floor`, `IllegalAction`, `ControllerError`, `ToolPolicy` live in `controller.py`, but the server, toolrun and tests use them (moved to `kura_core` in reshape).
9. **Injected-by-attribute callbacks** — the server sets `mode_id`, `persona`, `speech_guard`, `turn_observer`, `tool_router.memory_route`, `lang_state` on the controller after construction.
10. **The server reads controller internals** — `ctrl.now`, `ctrl.voice`, `ctrl.gen_counter`, `ctrl.lang_state`, `ctrl.prefix_tools`, `cfg.vad_on`, `WindowedVAD.pos/buf`, and hard-codes the echo-child stats indices.
11. **Hard-coded domain in the controller** — tool names (`end_call`, `gov_kb_search`, `get_kundli`, `get_market_summary`, `calculate`, …), clip names, and Nepali sentences inside `controller.py`.
12. **Paths tied to file location** — `STATIC/CODE_ROOT` (`parents[1]`), `SPEAK_RULE_FILE`, `tts.RUNTIME`, turnhead's vendor path, `echo_client.ROOT`, `-m kura_hat.echo_child`, spawn pickling by qualified name, and the `kb_e5`/`kb_semantic` self-hashes.
13. **`MODELS` defined twice** (`workers.py:58`, `server.py:87`); `AEC_LINEAR` lives in `server.py`, not `echo.py`.

## Getting started (a Mac; no model, no GPU, no call data)

```sh
uv venv -p 3.12 .venv && uv pip install -p .venv/bin/python <the pins below>
make test-asr          # tests/asr        ASR side alone
make test-tts          # tests/tts        TTS side alone (tokenizer tests skip without ~/cs_work/agent_tts/...)
make test-llm          # tests/llm        LLM side alone (stub LLM, KB stub)
make test-controller   # tests/controller the controller on FakeAsr / FakeLlm / FakeTts / FakeTools
make test-server       # tests/server     page, gate headers, calib, live panel
make test-e2e          # tests/e2e        release tests across packages
make test-all
make boundaries        # fails if the controller imports another package or any model stack
```

The pinned packages are from `~/kura_hat/.venv_live`, 2026-11-23 (Python 3.12). The full list — aiohttp, numpy, onnxruntime, sherpa_onnx, kaldi_native_fbank, silero_vad, soundfile, soxr, sentencepiece, scipy, pyswisseph, nepali_datetime, rank_bm25, ddgs, trafilatura, torch, torchaudio, tokenizers, and more — is in `README.md`.

**Run the real server on a Mac with fake engines** (three commands: a stub LLM, the dev server on a port above 19000, one scripted call):

```sh
.venv/bin/python -m harness.stub_llm2611 --port 19021 &
.venv/bin/python -m kura_server.dev_server --home /tmp/kura_dev_home --port 19020 \
    --llm-url http://127.0.0.1:19021/v1 --llm-model stub \
    --sessions-dir /tmp/kura_dev_sessions --calib-dir /tmp/kura_dev_calib &
.venv/bin/python -m harness.scripted_call --port 19020 --seconds 12   # then stop both processes
```

## Tests and the parity gates

Tests that need data which stays on k2 skip and give the reason. Without the k2 files:

| Tests | Reason it skips |
|---|---|
| 71 | Call-content fixture (`fixtures/private/call_content.json`, built on k2) |
| 55 | TTS SentencePiece tokenizer(s) (`~/cs_work/agent_tts/...`, `~/cs_work/soup_bench/model/...`) |
| 2 | Real-call raw-mic cut (`~/kura_hat/testdata/aec/df3d6e_cut.wav`) |
| 2 modules | Calibration WAVs (`static/calib/*.wav`) |
| 4 (when private file present) | The 2026-10-16 session traces (k2 only) |

**8 tests fail the same way in every tree** — on the live snapshot itself on a Mac: stale prompt expectations, the node version in the page tests, and GC timing. They are listed in `tests/KNOWN_FAILURES.txt`; CI marks them xfail (`KURA_KNOWN_FAILURES=xfail`) so a new failure still shows.

The `reshape-v1` parity was proven by four gates (PARITY.md):

| Gate | Bar | Result |
|---|---|---|
| **P-tests** | Same pass/fail/skip per test, baseline vs reshape, with/without private files, 3 runs each | 1499 snapshot tests, 0 differences |
| **P-replay** | Recorded event streams replayed through both controllers; action sequences byte-identical | 20/20 sessions (6995 actions, 252 LLM starts, 57 tool calls) |
| **P-text** | ≥200 sentences through the TTS normaliser and prompt builder; byte-identical | 925 inputs, 12,950 requests |
| **P-start** | Reshaped server starts on a Mac (ports > 19000) with fake engines + stub LLM, accepts one scripted call, records a session | PASS (128 downlink frames, 1801 trace events) |

## Live deployment on k2

Live is started by the `run_*_k2.sh` scripts in `~/kura_hat` (copies in `k2_runtime/`), **not** by `run_server.sh` / `run_llm.sh`.

```sh
~/kura_hat/run_llm_k2.sh    # control.py start llm -> llama-server :8811 from llm_command.json (4 slots x 8192)
~/kura_hat/run_hat_k2.sh    # runs run_llm_k2.sh, then control.py start server -> service.py --config config.json
~/kura_hat/run_gate_k2.sh   # hat_gate.py :8945 -> gateway :8820 (password/code gate, cookie; public hostname points here)
~/kura_hat/stop_k2.sh server|llm|gate   # control.py stop; refuses while calls are active unless --force
```

`service.py` reads `config.json` (`python` = `~/kura_hat/.venv_live/bin/python`, `source` = the workers' cwd, `worker_ports` = 8831 and 8832, `hat_args`). It starts one `python -m kura_hat.server <hat_args> --port <p>` per worker port, then the gateway on 8820. The gateway leases one worker per call; a busy pool answers 409. The supervisor restarts a crashed child at most 3 times in 5 minutes.

## Runtime dependencies

`RUNTIME_DEPENDENCIES.md` lists every model, voice, KB, cache and secret live reads from outside the source dir. The highlights:

| What | k2 path | In git? |
|---|---|---|
| Streaming ASR (sherpa-onnx int8) | `~/kura_hat/models/asr_long1c95k_c16_int8/` | no (weights) |
| Second-pass ASR | `~/kura_hat/models/asr_long1c95k_full_int8/` | no (weights) |
| Turn head C | `~/kura_hat/models/taps/…`, `~/kura_hat/models/head_C/model.pt` | no (weights) |
| TTS engine + tokenizer + voices + clips + ambience | `~/cs_work/soup_bench/`, `~/cs_work/agent_tts/…`, `~/kura_hat/models/{voices,clips,ambience}` | no |
| Khalti KB + E5/cross rerankers | `~/kura_hat/staging_fix7_kb_…/source/rag/khalti_combined` | no |
| Money Mitra NEPSE cache | `~/kura_hat/moneymitra/` (`KURA_MM_DIR`) | no (runtime data) |
| Session recordings (written) | `~/kura_hat/sessions/<id>/` | **never** |

**Secrets** are files on k2, never copied and never in git: `~/kura_hat/gate_password` (master password; the cookie HMAC key derives from it) and `~/kura_hat/gate_codes.json` (per-person access codes). The code holds no secret value; `.env.example` lists only what a deploy has to provide.

## Private and excluded files

`EXCLUDED.tsv` has 43 rows, each with path, size, sha256, reason and the k2 path where the file stays: model weights and derived binaries (E5/cross-encoder ONNX, `doc_vectors.npy`, tokenizers), calibration WAVs, and call content (r2610 replay/audit fixtures, the ledger name lexicon, 162 literals in 12 test/harness files, one runtime example string). To build them into a working tree:

```sh
python ops/private_fixtures.py build   --source /Users/k2/kura_hat/staging_fix10b_prefix_20261121T203700Z/source
python ops/private_fixtures.py restore --source /Users/k2/kura_hat/staging_fix10b_prefix_20261121T203700Z/source
python ops/private_fixtures.py check
```

`build` writes `fixtures/private/call_content.json` and `private/runtime_strings.json`; `restore` copies the `restore=yes` rows of `EXCLUDED.tsv`. Both check every source sha256. All written paths are git-ignored.

## AI / ML glossary — as used in Kura

Each entry gives the general idea, then how Kura uses it specifically (models, flags, files, thresholds).

### Speech & audio (the front of the pipeline)

**ASR (automatic speech recognition)** — turning speech audio into text. **In Kura:** a sherpa-onnx *int8 transducer* runs as a streaming recogniser (`StreamingASR`/`ASRStream`) in the `asr` child process; a separate full-context decoder (`FullContextASR`) re-reads each committed turn (see *second pass*).

**Transducer (RNN-T)** — a streaming sequence-to-sequence model that emits tokens as audio arrives, rather than waiting for the end of an utterance. **In Kura:** the streaming recogniser is a sherpa-onnx int8 transducer; token-count growth drives the `on_asr` updates.

**Second pass / two-pass decoding** — re-decoding a committed span with full (non-causal) context to correct the low-latency first pass. **In Kura:** `TWO-PASS2`. At commit the controller emits `FINAL_DECODE`; the ASR child decodes the span from its 120 s audio ring (Silero segments, beam 4) and returns text plus hearing features, under a 240 ms timer.

**Beam search** — decoding that keeps the top-*k* hypotheses at each step instead of the single best. **In Kura:** the full-context second pass runs with beam 4.

**VAD (voice activity detection)** — classifying each window as speech or not, usually as a probability. **In Kura:** Silero v5 on 512-sample windows produces a speech probability `p`; with AEC on, an `EchoAwareGate` clamps `p` below `vad_on` for windows whose cleaned energy doesn't clear residual echo by `margin_db`.

**AEC (acoustic echo cancellation)** — subtracting the agent's own played audio from the microphone so only the caller remains. **In Kura:** a linear canceller (NLMS + Wiener post-filter) in a dedicated child (`echo_child.py`, `--arm linear`). It runs only when the browser reports `echoCancellation: false` and the server runs `--aec raw`; on failure it degrades to raw mic rather than ending the call.

**Echo-word veto** — using a second ASR on the *played* audio to mark mic tokens that are actually the agent's own voice. **In Kura:** the `asr_ref` child decodes played samples; two or more consecutive matching words inside `[-1.0 s, +0.2 s]` mark mic tokens as echo (`fix4b` passes the index set into `on_asr`).

**End-of-turn head (turn head)** — a model that predicts, mid-speech, the probability the speaker is about to yield. **In Kura:** turn head C (`head_C/model.pt` + GA-55k encoder taps) emits `P(SHIFT)` every 80 ms from `mic + played/32768`; the endpoint policy triggers at threshold 0.50 (floor 350 ms, fallback 1200 ms) or a 700 ms timer.

**Hearing policy** — deciding whether the audio was heard well enough to trust the transcript. **In Kura:** `HEAR1` (`--hearing on`). `hearing.decide` returns OK, UNSURE, CANT_HEAR, TOO_NOISY or MANY_TALKERS from audio features (rms, snr, plateau fraction, duration, token posterior, overlap); `HearingPolicy` withholds tools while uncertain and plays a recovery filler instead of an LLM turn.

**TTS (text-to-speech)** — turning reply text into audio. **In Kura:** the "Pocket TTS student" (a smaller model trained to imitate a larger one), loaded via the soup engine by path. Synthesis uses seed 42, resamples 24 kHz → 16 kHz with soxr, and returns int16 mono in 80 ms chunks.

**Text normalisation (TTS front end)** — rewriting written text into the form the synthesiser should speak. **In Kura:** `tts_text.speakable` (numbers, amounts, acronyms, dates, versions); the Nepali/English number words and `reply_language` are shared with the controller and prompt builder from `kura_core/text/numbers.py`.

**Tokenizer (SentencePiece)** — the subword model that maps text to token IDs for a model. **In Kura:** the TTS front end loads two SentencePiece models (`tokenizer_clean.model`, `tokenizer_en.model`); tests skip without them. The rerankers use HF tokenizers; the LLM uses llama.cpp's.

### The language model & prompting

**LLM (large language model)** — the model that produces the agent's replies and tool calls. **In Kura:** llama.cpp's `llama-server` on `:8811` serving `Nemotron-3.5-Bolt-E4B-Q4_K_M` with 4 slots × 8192 tokens; the client (`stream_chat`) is OpenAI-compatible.

**Quantization** — compressing weights to fewer bits to cut memory and CPU. **In Kura:** the LLM is a Q4_K_M GGUF (4-bit); the ASR transducer is int8.

**GGUF** — llama.cpp's model file format. **In Kura:** the LLM ships as a `.gguf` on k2 (never in git).

**Context window / context fitting** — the token budget the model can see. **In Kura:** `--llm-slot-tokens` (8192 per slot); `build_messages` fits the prompt into the window with prefix-stable projection.

**Prefix-stable** — keeping a fixed prefix of the prompt so earlier tokens are never re-encoded (which would shift token IDs and invalidate the KV cache). **In Kura:** `PrefixHistory.project` and `prompts.build_messages` keep the system prompt and stable history prefix fixed while later parts rotate.

**System prompt** — the instruction block that sets the model's role, rules and tone. **In Kura:** authored per mode in `ampixa_*.py`; sent as one or two system messages (prefix-stable splits the first line from the rest).

**Mode** — a packaged persona/domain configuration. **In Kura:** seven modes — khalti, jyotish, gov, ampixa, stock, free — each with its own prompt, tools, greeting, voice and KB (`modes.py`).

**Tool / function calling** — the model emitting a structured call that the app executes and feeds back. **In Kura:** JSON tool schemas with `parallel_tool_calls:false`; a validated call becomes `EXECUTE_TOOL`, run by `ToolRunner` → `workflow.ToolBackend`, returned as `on_tool_result`.

**Temperature / seed (determinism)** — controls on output randomness. **In Kura:** the LLM runs at temperature 0 with seed 0 (`max_tokens 400`) for reproducible replies; TTS uses seed 42.

**Streaming** — delivering tokens as they are generated. **In Kura:** `stream_chat` feeds `on_llm_delta` as tokens arrive, so the agent can begin speaking while the reply is still being produced.

### Retrieval & tools

**RAG (retrieval-augmented generation)** — grounding the model by retrieving relevant documents into the prompt. **In Kura:** Khalti support answers are retrieved from the KB (BM25 + E5/LSA rerank); gov uses `ModeKB`, trust uses `TrustKB`; searches run in `kb_pool`.

**BM25** — a classic lexical/keyword retrieval score. **In Kura:** the baseline retriever (`kb.py`, `rank_bm25`); also the fallback when a semantic reranker's hash check fails.

**Embedding (E5)** — a dense vector representing meaning. **In Kura:** an E5 ONNX model scores Khalti KB passages; `kb_e5.py` checks its own sha256 against the KB's `e5/meta.json` and falls back to BM25 on mismatch.

**Cross-encoder** — a model that scores a query+passage pair jointly (slower, more accurate than bi-encoders). **In Kura:** a cross-encoder ONNX reranks Khalti retrieval.

**LSA (latent semantic analysis)** — a matrix-factorisation semantic method. **In Kura:** the `kb_semantic.py` reranker.

**Web search** — live retrieval from the internet. **In Kura:** `websearch.py` on eight threads (ddgs + trafilatura) for modes that need current answers.

**Domain tools** — deterministic, structured capabilities the LLM can call. **In Kura:** Jyotish (`kundli`, `panchang`, birth parsing, gazetteer), Money Mitra (NEPSE market data), and the FIX3 calculator; `tool_router` can route some requests to a tool without an LLM turn.

### Telephony & playout

**G.711** — the narrowband telephony codec. **In Kura:** when the call is in phone mode, `PhoneFilter` applies G.711 on the event loop (`phone_audio.py`).

**Resampling** — changing a signal's sample rate. **In Kura:** TTS output is resampled 24 kHz → 16 kHz with soxr to match the call's 16 kHz clock.

**Backchannel** — short acknowledgements the agent plays while the caller holds the floor. **In Kura:** `AudioOut` kind `bc` (backchannel), gated by `--backchannel`.

**Filler** — a hesitation word or sound to hold the floor or buy time. **In Kura:** `filler_bank.py` with a `FillerSelector` whose RNG is OS-seeded on live (so replays seed it); `--filler-policy filler2`, `--filler-delay-ms 2000`.

**Paced playout** — releasing audio just ahead of the caller's playback cursor. **In Kura:** `release()` drains `pull_audio(now)` and keeps audio at most `lead_ms` (400 on k2) ahead of the client cursor.

**Replay / determinism testing** — replaying recorded event streams to prove behaviour is unchanged. **In Kura:** `harness/controller_replay.py` and the P-replay gate re-run recorded VAD/head/ASR timing through the controller and compare action sequences byte-for-byte.

## Where each thing lives (reading order)

1. `README.md` — the map, the quickstart, and what is excluded.
2. `ARCHITECTURE.md` — the call path, boundary data, processes, config, and couplings (this page's backbone).
3. Each `kura_*/README.md` — what that package owns, its interface, and its test inputs.
4. `PARITY.md` — the evidence that the reshape changed nothing.
5. `RESHAPE_CHANGES.md` — every edit that was more than a move.
6. `RUNTIME_DEPENDENCIES.md` — everything live loads from outside the tree.
7. `SECRETS_SCAN.md`, `EXCLUDED.tsv`, `SNAPSHOT_SHA256.txt`, `LIVE_RUNTIME_SHA256.txt` — the integrity and exclusion records.
