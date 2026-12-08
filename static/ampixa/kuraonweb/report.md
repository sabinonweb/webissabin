# Kura improvement report — ranked, evidence-backed

**Date:** 2026-12-07 · **Scope:** deep research on the `reshape-v1` snapshot of `kura` (live `main` `ea1cb47`).
**Priorities (as given):** 1) end-to-end latency · 2) Nepali ASR accuracy · 3) cost per concurrent call · 4) conversational naturalness.
**Rules applied:** repo facts vs. source facts vs. inference are labelled `[REPO]` / `[SOURCE]` / `[INFER]`. No code was changed. No decision was made — options and trade-offs only.

---

## 0. One-page summary — top 5 recommendations

1. **Build the two missing evals before anything else** — a Nepali ASR WER/CER gate and an end-to-end (mic→speaker) latency breakdown. Priority #2 (ASR accuracy) currently has **zero** measurement in the repo, and priority #1 (latency) is measured only per-component (LLM first-token, head-C compute, loop lag), never end-to-end. `[REPO]` The scaffolding already exists (session recordings, `trace.jsonl` timestamps, `harness/` replay/score pattern); these are small, additive scorers. This is the highest-leverage move because it converts every other candidate from "guess" to "measurable".

2. **ASR hotword/context biasing for the Khalti domain** (`escrow/केवाइसी/KYC/OTP/refund`…). `[REPO]` The prompts themselves document these as recurring recognition errors, and `asr.py` runs `hotwords=False`. `[SOURCE]` Contextual biasing is a production-proven technique (sherpa-onnx ships it; it is off by default here). Cheap, low-risk, and directly attacks a known failure class without touching the model.

3. **Use the 4 already-provisioned LLM slots: raise the worker pool 2 → 4.** `[REPO]` llama-server runs `-np 4` (4 slots × 8192) but `config.json` lists only 2 workers (`8831`, `8832`); `k2_runtime/multiuser_v1/README.md` already describes and validated 4 concurrent callers. `[INFER]` This roughly doubles throughput per machine (priority #3) at near-zero code cost, **if** CPU (ASR/TTS/head are CPU-bound) holds up — which is exactly what `G-MEM`/`memsoak2612a` exist to verify.

4. **A task-success ("containment") eval, then use it to drive LLM + RAG changes.** `[REPO]` The only task-level gate (`harness/m2_score.py`) checks "right tool was called + agent spoke + Devanagari-only", not whether the caller's problem was actually resolved. `[SOURCE]` VAmoS Bench (arXiv:2607.27453) defines the missing thing — stateful, assertable outcomes with real tool side-effects. Without this, no LLM or RAG "improvement" can be trusted to help callers.

5. **De-risk the TTS normaliser, which is the active bug source.** `[REPO]` Every commit since 2026-11-28 (X3 normaliser, codes, double digits, ordinal years) is a normaliser fix — clear evidence of whack-a-mole on Nepali number/date/ordinal reading. `[INFER]` A systematic pass (or a test-driven expansion of `x3_cases.jsonl`) is a direct conversational-naturalness win and cheaper than any model swap.

**Deliberately NOT recommended (see §4.4):** speculative decoding, a full-duplex/speech-to-speech rewrite, cloud ASR/LLM APIs, and a larger (>4B) LLM.

---

## 1. Current state, per pipeline stage

Legend: "Measured today" = which harness/gate/fixture. "Numbers" = what is recorded in-repo (gate *results* are written to k2 paths, not committed — `[REPO]` the repo holds thresholds and fixture definitions, not the PASS/FAIL outputs).

| # | Stage | Uses now `[REPO]` | Measured today `[REPO]` | Known weaknesses `[REPO]` |
|---|---|---|---|---|
| 1 | AEC / VAD | Linear AEC (NLMS + Wiener post-filter) in a child process (`echo_child.py`, arm `linear`); Silero v5 VAD on 512-sample windows (`vad.py`) | `tests/asr/test_aec_post.py` (real-call cut, energy-drop ≥3 dB), `test_echo_recal.py`; `harness/echo_recal/` | AEC3 arm interpreter missing on k2 (runs linear); AEC thresholds are coupled to the TTS voice — any TTS change requires full echo recalibration (`ops/TTS_CHANGE_CHECKLIST.md`) |
| 2 | Streaming ASR + second pass | sherpa-onnx int8 **Zipformer2 transducer** (`asr.py`), streaming greedy 320 ms chunks / left-context 128 (step-55000) + full-context `modified_beam_search` (beam 4, step-95000) over a Silero-segmented ring, 240 ms deadline (`asr.py`, `server.py`) | **None for accuracy.** Only mechanics: `test_two_pass2.py`, `test_echo_veto.py`. Model sha256 pinned in code | **No WER/CER gate at all.** `hotwords=False`. Code-switch script confusion is acknowledged in the prompts (English words arrive in Devanagari). The only CER anywhere in the repo is for TTS *voices* (clip read-back), not ASR |
| 3 | End-of-turn detection | "Turn head C": GRU over GA-55k encoder taps, P(SHIFT) every 80 ms, threshold 0.50, floor 350 ms, fallback 1200 ms (`turnhead.py`, ARCHITECTURE §2.6) | `harness/bench_headc2610.py` (H-RT1, per-frame p95 ≤ 40 ms); `harness/epid2611.py` (G-EPID, endpoint-policy replay byte-identical vs live); `harness/score_epown.py` (G-EPOWN: EARLY=0, CUT=0) | Trained on 8 kHz dual-speaker mono, no G2 claim, low-pass is an approximation (`turnhead.py` docstring); staged `turn3_adapter.py` unused |
| 4 | Floor control / interruptions | `HatController` (pure function of events) + TURNS1/FIX4b text rules (`turn_policy.py`) + echo-word veto (second ASR on played audio) | G-EPOWN (barge-in early/cut), P-replay (20 sessions byte-identical), `test_kr1_fakes.py` | Echo-veto is coupled to the TTS voice (a TTS change produced 10–12 vetoes/call and broke barge-in — `TTS_CHANGE_CHECKLIST.md`) |
| 5 | LLM + tools + RAG | **Nemotron-3.5-Bolt-E4B Q4_K_M** GGUF on llama.cpp b11429 (Metal, `-c 32768 -np 4 -ngl 99 -fa on -t 4 -tb 4 --cont-batching --no-kv-unified`); streaming native tool calls, temp 0, max_tokens 400, seed 0; controller budgets `ctx_tokens=4096` (`llm.py`, `RUNTIME_DEPENDENCIES.md`, `lat2610.py`) | G-LAT (`lat2610.py`: cached first-token p95 ≤ 1.5 s, cold ≤ 2.0 s); G-LAT-TOOL-2 (`lattool2612a.py`: re-prefill after a tool result ≤ 300 tokens); G-CTX (`ctx2610.py`); G-MEM (`mem2611.py`) | No RAG recall/fidelity eval; no task-success eval; speculative decoding not used; tokenizer likely Devanagari-inefficient (`[INFER]`, see §3.3) |
| 6 | RAG (Khalti KB) | BM25 + int8 E5 (384-dim) reranker + optional 6-layer cross-encoder over 731 chunks (`kb.py`, `kb_e5.py`, `rag/khalti_combined`) | **None for quality** — only self-integrity (sha256 checks, fallback to BM25) | Hand-tuned scoring heuristics with no measured recall@k / faithfulness; `kb_e5.py` and `kb_semantic.py` self-hash means any edit silently falls back to BM25 |
| 7 | TTS + normaliser | Pocket TTS *student* (step 115000, 6 layers, CPU) synthesising 3-word chunks with reset state, seed 42, 24→16 kHz soxr; SentencePiece tokenizer (4000 pieces, unk 0); hand-written Nepali normaliser (`tts.py`, `tts_text.py`) | P-text (925 inputs byte-identical); `m2_score.py` (Devanagari-only, 0 drops); voice V1 CER QA (`voices.py`: clip read-back ≤ 15 % public / 35 % internal) | **No MOS / perceptual eval.** Normaliser is the active bug source (all recent commits). TTS is the highest-RTF component `[SOURCE i-LAVA]`. Any TTS change breaks echo/barge-in |
| 8 | Playout | Paced playout, `--lead-ms 400`, G.711 phone filter (`server.py`, `phone_audio.py`) | H-LOAD (loop-lag quanta > 4 ms ≤ 50); H-REG P2 ambience-idle (no spurious commits) | — |
| 9 | Serving / concurrency on k2 | One macOS machine (Apple Silicon + Metal). 2 workers (`8831`/`8832`), 1 call each; llama-server 4 slots; supervisor + gateway (`k2_runtime/`) | G-MEM, `memsoak2612a.py` (post-load memory), `contention_probe.py` | 2-call cap despite 4 LLM slots; README says 4 workers, `config.json` has 2; single-machine SPOF; exact SoC/RAM not recorded in repo |

**Overall measurement posture `[REPO]`:** the codebase has an unusually rigorous *component* gate culture (G-LAT, G-LAT-TOOL-2, G-EPOWN, G-EPID, H-RT1, G-CTX, G-MEM, H-LOAD) plus byte-identical parity bars (P-tests 1485 pass / 6 skip / 8 known-fail; P-replay 20/20; P-text 925). But **none of it measures ASR accuracy, end-to-end latency, task success, TTS naturalness, or RAG quality.** Those five gaps map one-to-one onto the priorities.

---

## 2. State of the art (late 2026), with links and maturity

Maturity tags: **[P]** paper/preprint · **[OW]** open weights/repo · **[PP]** production-proven · **[UN]** Nepali support unverified.

### 2.1 Nepali / low-resource ASR
- **[P] Comparative study of 6 multilingual models on Nepali** (XLSR-53, IndicWav2Vec, MMS-1B, Whisper-Medium, Whisper-Large-v3-Turbo, Conformer-Hi), identical protocol on SLR54 (~165 h): **Whisper-Large-v3-Turbo best at 14.76 % WER**; reports WER/CER/RTF on three test sets. arXiv:2608.12327.
- **[P] Nepali-English code-mixed ASR**: adapting SraVaani (449 M hybrid TDT-CTC) on 172.8 h → WER 48.6 % → **17.1 %** (12-epoch 16.3 %, ≈ Whisper fine-tune 16.4 %). Key finding: the pretrained tokenizer lacks digits/symbols; they generate Nepali/English number readings. arXiv:2611.13512.
- **[P] Code-switched podcast benchmark** (13,044 spontaneous utterances, 15.45 h): documents **script confusion** and elevated WER at language switch points; synthetic-to-real adaptation. Directly matches Kura's documented failure mode. arXiv:2610.30860.
- **[P] Survey of Nepali ASR** (2024): datasets, tech, obstacles. arXiv:2402.03050.
- **[OW/PP] Contextual biasing / hotwords** in sherpa-onnx: standard, mature; disabled in Kura (`hotwords=False`). `[REPO]` `asr.py` line 248.
- **[OW] Datasets**: OpenSLR SLR54 (~165 h) `[SOURCE]`; Common Voice Nepali; FLEURS Nepali; the podcast benchmark above.
- **[UN] Any off-the-shelf model's WER on *Kura's* phone audio (16 kHz, G.711, echo-cleaned, code-switched)** — none of the papers use this exact condition. Treat all numbers above as ceiling references, not Kura numbers.

### 2.2 Nepali / low-resource TTS
- **[P/OW] Swarlekha** — Nepali adaptation of Resemble AI's Chatterbox (Devanagari BPE tokenizer + LoRA on the speech-token predictor). arXiv:2612.02468. `[UN]` MOS on phone audio.
- **[PP] Kyutai Mimi/Pocket TTS lineage** — Kura's TTS is explicitly "distilled from Kyutai's Pocket TTS" `[REPO]` (`tts.py` docstring, IDENTITY_RULE in `modes.py`). Mimi codec + RVQ.
- **[P] i-LAVA** — analyses a low-latency V-2-V stack and finds **TTS is the highest-impact component on RTF**; halving latency by cutting Mimi RVQ iterations/codebooks. arXiv:2509.20971. This is the strongest evidence that Kura's latency lever #1 is the TTS decoder, not the LLM.

### 2.3 Full-duplex / speech-to-speech vs cascaded, and turn-taking
- **[P] BayLing-Duplex** — single autoregressive LLM decides listen/speak/stop, no external VAD. arXiv:2606.14528.
- **[P] Full-Duplex-Bench v1.5** — automated evaluation of overlap handling across four scenarios (interruption, backchannel, talking-to-others, background speech). arXiv:2507.23159.
- **[P] TurnMaster** — synthetic spoken-dialogue benchmark for end-of-turn detection with a response-time-conditioned streaming Conformer-Transducer. arXiv:2612.05554.
- **[P] TurnNat** — automatic (likelihood-based) evaluation of turn-taking naturalness. arXiv:2607.01345.
- `[INFER]` These are the benchmarks/models to *compare against* Kura's head-C, but none is drop-in for a Nepali phone agent; full-duplex S2S on Nepali is **unverified**.

### 2.4 LLM serving for low latency
- **[P]** Speculative decoding (foundational: arXiv:2203.16487; survey: 2401.07851). `[INFER]` Weak fit for Kura: replies are short (median 7 words `[REPO]` `SPOKEN_STYLE`), so generation is decode-light and **prefill-dominated** — speculative decoding only speeds decode, and would cost memory (a draft model) on an already-shared Metal GPU.
- **[PP]** Prefix/prompt KV-cache reuse — Kura already engineers this hard (`prefix_stable`, `_fit_stable`, G-LAT, G-LAT-TOOL-2). `[REPO]`.
- **[PP]** Quantization — already Q4_K_M `[REPO]`; going lower (Q4_0/Q3) is cheap to try but Nepali quality is unverified → must pass G-LAT + a new quality eval.
- **[P]** Nepali tokenization is a known bottleneck: "Merge-Based Vocabulary Extension Stalls at the Pre-Tokenizer… Nepali" (arXiv:2610.33016) and "Morphology-Guided Pre-Tokenization for Nepali" (arXiv:2609.33395). `[INFER]` A Latin-centric tokenizer inflates tokens/word for Devanagari, which raises *both* prefill cost and generation length — a first-order latency + quality lever for the E4B model.
- **[PP]** Structured/constrained tool calling — already used (native function calling + a no-tools grammar + `--jinja`). `[REPO]`.

### 2.5 RAG for small domain KBs
- **[P/OW] RAGAS** — automated RAG evaluation (faithfulness, relevance). arXiv:2309.15217.
- `[INFER]` Kura's KB (731 chunks, hand-tuned BM25 + E5 + cross-encoder) is already more elaborate than most; the missing piece is a **retrieval/answer eval**, not a new retriever. There is no evidence a heavier retriever beats it on a 731-doc domain.

### 2.6 Evaluating voice agents
- **[P/OW] VAmoS Bench** — "containment": end-to-end task success with real tool side-effects and assertable outcomes. arXiv:2607.27453. This is the exact gap in Kura.
- **[P/OW] RW-Voice-EQ Bench (Hume)** — ASR/TTS/STS/SU evaluated as a *profile*; shows ASR fails on accent/emotion/noise/conversational conditions that clean-speech benchmarks miss. arXiv:2607.14846.
- **[P] LLM-as-judge for voice agents** — reliability/calibration caveats. arXiv:2608.24314.
- **[P] i-LAVA** — latency breakdowns for V-2-V (see §2.2).

---

## 3. Gap analysis and ranked improvements

Ranking = (impact on the 4 priorities × confidence) ÷ effort. Each entry: problem → expected gain + evidence → effort (S/M/L) → risk → what it breaks → how to verify → cheapest 1-day experiment.

### 3.1 Quick wins (do these)

**Q1 — Nepali ASR WER/CER gate (prerequisite, not an "improvement").**
- *Problem:* priority #2 has no measurement; any ASR change today is a blind swap.
- *Gain + evidence:* converts ASR from unmeasurable to gated. Evidence = the repo's own gate culture (every other stage is gated). `[REPO]` / `[INFER]`.
- *Effort:* S–M. *Risk:* low. *Breaks:* nothing (additive scorer). *Verify:* reuse `harness/score_*.py` pattern; ground-truth transcripts from held-out call audio (or Common Voice Nepali / the podcast benchmark as a proxy set).
- *Cheapest experiment:* transcribe ~50 held-out Khalti calls (the `two_track.wav` mic channel already exists in `sessions/`) and compute WER/CER for the streaming pass and the second pass. One day.

**Q2 — End-to-end latency breakdown.**
- *Problem:* priority #1 is measured per-component, never mic→speaker.
- *Gain + evidence:* i-LAVA shows the component view hides the real budget; Kura's `trace.jsonl` already timestamps every event. `[SOURCE]` / `[REPO]`.
- *Effort:* S. *Risk:* low. *Breaks:* nothing. *Verify:* a scorer that chains `commit → llm_first_token → tool → tts_pcm → release` timestamps.
- *Cheapest experiment:* replay one scripted call (`harness/scripted_call.py`) and print the stage-by-stage latencies. One day.

**Q3 — ASR hotword/context biasing for Khalti domain terms.**
- *Problem:* `[REPO]` prompts list `escrow/केवाइसी/KYC/OTP/refund` and dictated numbers as recurring errors; `hotwords=False`.
- *Gain + evidence:* contextual biasing is production-proven (sherpa-onnx native). Targets a documented, high-stakes error class (payment IDs, KYC). `[SOURCE]` / `[REPO]`.
- *Effort:* S. *Risk:* low–med (biasing can *add* errors if over-weighted). *Breaks:* nothing if flag-gated. *Verify:* Q1's WER gate on the domain-term subset.
- *Cheapest experiment:* enable sherpa-onnx hotwords with the Khalti lexicon and re-run Q1's eval. One day.

**Q4 — Raise the worker pool 2 → 4 to use the 4 LLM slots.**
- *Problem:* 2 workers but `-np 4` slots → half the LLM capacity sits idle (priority #3). `[REPO]`.
- *Gain + evidence:* README already validated 4 concurrent callers; gates exist to catch regression. `[REPO]`.
- *Effort:* S (config change). *Risk:* med — ASR/TTS/head are CPU-bound on one Mac, so 4 calls may contend. *Breaks:* nothing structurally; could add tail latency under 4-way CPU load. *Verify:* `G-MEM`, `memsoak2612a`, and a 4-way `contention_probe` + Q2's latency under load.
- *Cheapest experiment:* set `worker_ports` to 4, run the 4-caller probe under load, measure loop-lag (H-LOAD) and first-token (G-LAT) at concurrency 4. One day.

**Q5 — Systematic normaliser pass (finish X3).**
- *Problem:* every recent commit is a normaliser fix (X3, codes, double digits, ordinal years) — whack-a-mole on Nepali number/date/ordinal reading. `[REPO]` git log.
- *Gain + evidence:* direct naturalness win (priority #4); the failure mode (LLM writes "दोस्रो हजार छब्बीस") is demonstrated in the repo's own tests. `[REPO]`.
- *Effort:* M. *Risk:* low (test-driven, `x3_cases.jsonl` exists). *Breaks:* nothing (pure text). *Verify:* P-text byte-identity + expanded `x3_cases.jsonl` + a listening pass.
- *Cheapest experiment:* enumerate the failing ordinal/date/amount classes and add cases; confirm P-text stays byte-identical. One day to scope, a few days to land.

### 3.2 Worth an experiment

**E1 — Task-success ("containment") eval, then use it to steer LLM/RAG.**
- *Problem:* `m2_score.py` checks "right tool + spoke + Devanagari", not whether the caller's problem was solved. `[REPO]` / `[SOURCE]` VAmoS.
- *Gain:* makes every LLM/prompt/RAG change actually meaningful. *Effort:* M. *Risk:* low. *Breaks:* nothing. *Verify:* a small fixture set of scripted Khalti/Money Mitra calls with assertable outcomes (mirrors `lattool2612a.py`'s closed-loop controller replay).
- *Cheapest experiment:* build 10 scripted Khalti scenarios with pass/fail assertions; run current code as baseline. ~2–3 days.

**E2 — Smaller/faster LLM (or lower quantization) against the latency gates.**
- *Problem:* first-token latency and per-slot memory are dominated by the model. `[REPO]` / `[INFER]`.
- *Gain + evidence:* quantization is production-proven; a 1–2 B model could cut prefill and memory → both latency and concurrency. *Nepali quality unverified* → must gate. `[SOURCE]` / `[UN]`.
- *Effort:* M. *Risk:* med (quality). *Breaks:* prompt/tool grammar assumptions if the tokenizer changes. *Verify:* G-LAT + G-LAT-TOOL-2 + the E1 containment eval (a faster but wrong model fails containment).
- *Cheapest experiment:* run a candidate GGUF through `lat2610.py` + `lattool2612a.py` on the frozen fixtures. One day per candidate.

**E3 — Nepali tokenizer/vocab extension for the LLM.**
- *Problem:* `[INFER]` Devanagari tokenization inefficiency inflates tokens/word → slower prefill + longer generation. `[SOURCE]` arXiv:2610.33016, 2609.33395.
- *Gain:* lower latency and better Nepali, if the papers' finding generalises. *Effort:* L. *Risk:* high (model rebuild + re-gate). *Breaks:* `--llm-sha256` pin, prompt token budgeting (`estimate_tokens`). *Verify:* tokens-per-Nepali-word measurement first, then G-LAT + containment.
- *Cheapest experiment:* measure tokens/word on real Nepali replies via `/tokenize`; if ≤ ~1.2× current, the gain is small and the whole idea can be dropped cheaply.

**E4 — Better end-of-turn model (TurnMaster-style streaming Conformer) or tuned head-C.**
- *Problem:* head C is a prototype with no G2 claim. `[REPO]` / `[SOURCE]` TurnMaster, TurnNat.
- *Gain:* faster/cleaner turn-taking (priorities #1 + #4). *Effort:* M (tune) / L (new model). *Risk:* med — turn-taking is already gated and working; a worse EOT directly breaks G-EPOWN. *Breaks:* G-EPID/G-EPOWN reference. *Verify:* G-EPOWN (EARLY=0, CUT=0) + a TurnNat-style timing metric.
- *Cheapest experiment:* sweep the head-C threshold/floor on the recorded `trace.jsonl` and measure EARLY/CUT against G-EPOWN. One day.

**E5 — RAG retrieval/answer eval for the Khalti KB.**
- *Problem:* the 731-chunk KB and its elaborate heuristics have no measured recall/fidelity. `[REPO]`.
- *Gain:* a number to steer the retriever; likely reveals the "no_match / wrong passage" failure rate. *Effort:* M. *Risk:* low. *Breaks:* nothing. *Verify:* recall@k + answer-faithfulness (RAGAS-style) on a golden set of Khalti questions.
- *Cheapest experiment:* label ~100 real queries with the correct chunk; score current BM25+E5+cross. One day to label, one to score.

### 3.3 Big bets

**B1 — Stronger ASR (streaming + second pass).**
- *Problem:* priority #2; current streaming WER is unknown but code-switch errors are documented. `[REPO]`.
- *Gain + evidence:* Whisper-Large-v3-Turbo-class reaches 14.76 % WER Nepali; code-switch adaptation reaches ~16–17 %. `[SOURCE]` 2608.12327, 2611.13512. `[UN]` on Kura's phone condition.
- *Effort:* L. *Risk:* high — streaming partials + sherpa-onnx export + echo-veto re-tune + latency. *Breaks:* `asr.py` model pins, echo-veto, two-pass, possibly head taps. *Verify:* Q1's WER gate + Q2 latency + G-EPOWN.
- *Cheapest experiment:* offline-only first — run the stronger model as the **second pass** (it's already full-context, 240 ms deadline) on held-out audio, keeping the streaming zipformer for partials. This isolates the accuracy gain from the latency risk.

**B2 — Stronger Nepali TTS.**
- *Problem:* TTS is the highest-RTF component; normaliser + 4000-piece tokenizer drop sentences. `[SOURCE]` i-LAVA; `[REPO]`.
- *Gain + evidence:* Swarlekha/Chatterbox-class Nepali TTS exists; i-LAVA shows RVQ reduction halves latency. `[SOURCE]` 2612.02468, 2509.20971. `[UN]` on Kura's voices.
- *Effort:* L. *Risk:* **high** — `TTS_CHANGE_CHECKLIST.md` documents that a TTS change broke barge-in (12 echo-vetoes/call); requires full echo recalibration + voice re-QA. *Breaks:* echo/veto thresholds, voice manifest QA, `soup.yaml`/`echo_calib.json` mirrors. *Verify:* checklist steps + G-EPOWN + voice V1 CER.
- *Cheapest experiment:* cut Mimi RVQ iterations on the *existing* student (i-LAVA's lever) and measure RTF + a barge-in regression, **before** any model swap.

**B3 — Full-duplex / speech-to-speech architecture.**
- *Problem:* cascaded pipeline has per-stage latency. `[INFER]`.
- *Gain + evidence:* BayLing-Duplex, Full-Duplex-Bench show the frontier; `[UN]` for Nepali phone agents. *Effort:* L. *Risk:* highest — discards working barge-in/turn-taking machinery, tool-calling, and RAG. *Breaks:* essentially everything. *Verify:* n/a yet.
- *Verdict:* not worth it for a working phone agent; revisit only if the cascade's end-to-end latency (Q2) proves unacceptable.

### 3.4 Deliberately NOT doing

- **Speculative decoding.** Prefill-dominated short replies (median 7 words); speculative decoding only speeds decode and costs memory on a shared Metal GPU. `[REPO]` + `[INFER]`. (The controller already does *tool-step* speculation `[REPO]` — a different, sensible thing.)
- **Cloud ASR/LLM/TTS APIs.** Contradicts the documented identity "everything runs on one Ampixa computer, not on a cloud API" `[REPO]` (`IDENTITY_RULE`), adds network latency and privacy exposure. `[INFER]`.
- **Larger (>4 B) LLM.** Blows the single-Mac latency/cost budget; gains unproven on Nepali. `[INFER]`.
- **A heavier RAG retriever.** No evidence a bigger embedding model beats BM25+E5+cross-encoder on a 731-doc domain; the gap is *measurement*, not a new model. `[INFER]`.

---

## 4. Measurement gaps — evals to build before trusting any improvement

1. **Nepali ASR WER/CER** (priority #2, completely unmeasured). Ground-truth transcripts of held-out call audio, split by condition (clean, code-switched, dictated numbers). → Q1.
2. **End-to-end latency** (priority #1, only component-level today). mic→(AEC/VAD)→streaming ASR→(head commit)→second pass→LLM→tool→TTS→playout, as p50/p95. → Q2.
3. **Task success / containment** (priority #1/#4's real meaning). Assertable outcomes with real tool side-effects (VAmoS-style). → E1.
4. **TTS MOS / naturalness** (priority #4). At minimum a small listening set on the normaliser's outputs; the P-text byte-identity only proves determinism, not that it sounds right. → Q5.
5. **RAG recall@k + answer faithfulness** for the Khalti KB. → E5.

These five are the report's single most important finding: the repo gates *determinism and component latency* extremely well, and *correctness and end-to-end experience* not at all.

---

## 5. Open questions for you

1. **Priorities.** You answered "everything". The ranking above uses the example order (latency, ASR accuracy, cost, naturalness). If ASR accuracy outranks latency, Q1/B1 move up and Q2/Q4 move down — confirm the order.
2. **The 2-vs-4 worker discrepancy.** `config.json` has 2 workers, the multiuser README describes/validates 4, and llama-server has 4 slots. Was the pool deliberately cut back to 2 (a CPU-contention call someone already made), or is this stale? This determines whether Q4 is free throughput or a known trade-off. `[REPO]`.
3. **Gate results live on k2, not in git.** Thresholds and fixtures are committed; PASS/FAIL outputs are written to `/Users/k2/.../gates/`. Do you want the historical gate numbers pulled into the report (from k2) so "current numbers" stop being a gap? `[REPO]`.
4. **What's the actual k2 hardware?** Exact SoC/RAM/thermal isn't recorded anywhere in the repo. It decides how much Q4's 4-way CPU contention matters. `[REPO]` / `[INFER]`.
5. **ASR model lineage.** The repo says "Ampixa's own Nepali streaming model (a Zipformer transducer)" and separately mentions Ratna (~32 M) and an IndicConformer fine-tune "Kriti". Which one is the `asr_long1c95k` model, and is retraining/fine-tuning it on the table? `[REPO]`.
6. **Containment bar.** For E1: what counts as "solved" on a Khalti call — tool result delivered correctly, caller confirmed, or call ended without a human handoff? This defines the eval's pass condition and is a product decision, not a technical one. `[INFER]`.
