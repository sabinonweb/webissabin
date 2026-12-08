#!/usr/bin/env python3.12
"""Regenerate data.js for the Kura playground from the REAL Kura source.

This is the canonical engine: every output in data.js was produced by the actual
Python modules (kura_core.text.numbers, kura_tts.tts_text, kura_controller.turn_policy),
not a reimplementation. Run it with the same Python that the repo pins (3.12):

    /opt/homebrew/bin/python3.12 generate_data.py --repo ~/Documents/Labs/Ampixa/kura --out data.js

It needs no models, no GPU and no k2 files (the name lexicon is absent, which only
disables name normalisation in turn_policy — the code logs a warning and continues).
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path


def load(repo: Path):
    sys.path.insert(0, str(repo))
    import kura_core.text.numbers as N
    import kura_tts.tts_text as TT
    import kura_controller.turn_policy as TP
    return N, TT, TP


def num_rows(N, TT, labels: dict) -> list[dict]:
    rows: list[dict] = []

    # The full 0–99 cardinal table (so "try your own" hits for any small number)
    for n in range(100):
        rows.append({"cat": labels["small"], "in": str(n), "out": N.cardinal(n)})

    # Years, Nepali (BS and AD) — cardinal()
    for y in (1998, 2000, 2015, 2026, 2055, 2060, 2081):
        rows.append({"cat": labels["years"], "in": str(y), "out": N.cardinal(y)})

    # Amounts (with paisa) — read_number()
    for s in ("98", "100", "1200", "4250.75", "15.50", "100000", "0.50", "9999"):
        rows.append({"cat": labels["amounts"], "in": s, "out": N.read_number(s)})

    # Phone / ID, digit by digit — ne_digits()
    for s in ("9841234567", "1234", "8848", "01"):
        rows.append({"cat": labels["phone"], "in": s, "out": N.ne_digits(s)})

    # Toll-free / long codes, read in pairs — digit_pairs()
    for s in ("18001234", "16600123456"):
        rows.append({"cat": labels["pairs"], "in": s, "out": N.digit_pairs(s)})

    # English numbers
    for y in (1998, 2026):
        rows.append({"cat": labels["english"], "in": f"year {y}", "out": N.en_year(y)})
    for n in (4250, 98):
        rows.append({"cat": labels["english"], "in": str(n), "out": N.en_cardinal(n)})
    for n in (3, 21, 100):
        rows.append({"cat": labels["english"], "in": f"ordinal {n}", "out": N.en_ordinal(n)})

    # Language detection — reply_language()
    for t, want in (("नमस्ते, के छ?", "ne"), ("hello, how are you?", "en"),
                    ("खल्तीमा पैसा पठाउनुस्", "ne"), ("please refund my payment", "en")):
        rows.append({"cat": labels["lang"], "in": t, "out": N.reply_language(t)})

    # Ordinal-year fix (DATEFIX1) — fix_ordinal_thousand()
    for t in ("दोस्रो हजार छब्बीस", "पहिलो हजार नौ सय", "पहिलो सय दिन"):
        rows.append({"cat": labels["ordinal"], "in": t, "out": TT.fix_ordinal_thousand(t)})

    # Brand pronunciation — brand_pronunciation() (ampixa/kura/ratna are the spelled brands it rewrites;
    # khalti/esewa go through the full tokenizer lexicon in speakable, which needs the model's SentencePiece)
    for t in ("ampixa", "kura", "ratna", "kriti"):
        rows.append({"cat": labels["brand"], "in": t, "out": TT.brand_pronunciation(t)})

    return rows


def turn_rows(TP, labels: dict) -> dict:
    def fc(streaming: str, final: str) -> dict:
        r = TP.final_change(streaming, final)
        return {"streaming": streaming, "final": final, "material": r.material,
                "rule": r.rule, "rules": list(r.rules), "changed": r.changed_words}

    final_rows = [
        fc("मेरो नाम राम हो", "मेरो नाम राम हो।"),            # punctuation only → trivial
        fc("मेरो नाम राम हो", "मेरो नाम राम हो, हजुर"),        # filler → trivial
        fc("तपाईंको खाता छ", "तपाईको खाता छ"),                  # spelling variant → trivial
        fc("मैले सय पठाए", "मैले हजार पठाए"),                  # number → material
        fc("के छ तपाईंको?", "छ तपाईंको?"),                     # intent (के) → material
        fc("यो होइन", "यो हो"),                               # negation → material
        fc("मेरो ईमेल ram@gmail.com हो", "मेरो ईमेल ram@gmail.con हो"),  # id/domain → material
        fc("म राम हुँ", "म श्याम हुँ"),                        # substitution → material
        fc("पैसा पठाउनुस्", "पैसा पठाउनुस्, एकछिन"),           # extended → material
    ]

    def pw(text: str) -> dict:
        r = TP.pause_words(text)
        return {"text": text, "interruption": r.interruption, "content": list(r.content), "stop": r.stop}

    pause_rows = [
        pw("हजुर"), pw("अँ"), pw("ओके"), pw("ठिक छ"),          # backchannel → no interruption
        pw("रोक्नुस्"), pw("फेरि भन्नुस्"), pw("होइन"),        # stop/negation → interruption
        pw("ब्यालेन्स कति छ"), pw("wait"),                      # content words → interruption
    ]

    return {"finalChange": final_rows, "pauseWords": pause_rows}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", type=Path, required=True, help="path to the kura checkout")
    ap.add_argument("--out", type=Path, required=True, help="output data.js")
    a = ap.parse_args()

    N, TT, TP = load(a.repo)

    labels = {
        "small": "0–99 · cardinal",
        "years": "years · नेपाली",
        "amounts": "amounts · रकम",
        "phone": "phone & id · digit by digit",
        "pairs": "toll-free · pairs",
        "english": "english numbers",
        "lang": "language detect",
        "ordinal": "ordinal-year fix",
        "brand": "brand pronunciation",
    }

    import subprocess
    try:
        commit = subprocess.run(["git", "-C", str(a.repo), "rev-parse", "--short", "HEAD"],
                                capture_output=True, text=True, check=True).stdout.strip()
    except Exception:
        commit = "unknown"

    data = {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": f"kura_core.text.numbers + kura_tts.tts_text + kura_controller.turn_policy @ {commit}",
        "normaliser": num_rows(N, TT, labels),
        "turnPolicy": turn_rows(TP, labels),
    }

    a.out.parent.mkdir(parents=True, exist_ok=True)
    a.out.write_text("window.KURA_DATA = " + json.dumps(data, ensure_ascii=False, indent=1) + ";\n", encoding="utf-8")
    print(f"wrote {a.out} ({len(data['normaliser'])} normaliser rows, "
          f"{len(data['turnPolicy']['finalChange'])} final-change, {len(data['turnPolicy']['pauseWords'])} pause rows)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
