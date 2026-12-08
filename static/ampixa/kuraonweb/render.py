#!/usr/bin/env python3.12
"""Render report.md -> index.html for /ampixa/kuraonweb/ (ampixa theme).

Run (needs python-markdown, fetched into a throwaway env by uv):
    uv run --python 3.12 --with markdown --no-project render.py

The source of truth is report.md (a copy of ~/Documents/Labs/Ampixa/KURA-IMPROVEMENT-REPORT.md).
Edit that, re-run this, and the page updates.
"""
from __future__ import annotations

import pathlib
import re
import sys

import markdown

HERE = pathlib.Path(__file__).resolve().parent

TEMPLATE = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>ampixa labs · kura improvement report</title>
<meta name="description" content="Ranked, evidence-backed improvement report for Kura, Ampixa's Nepali/English phone voice agent: current state, state of the art, gap analysis, and measurement gaps.">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo+Black&family=IBM+Plex+Mono:wght@400;600&family=Noto+Sans+Devanagari:wght@500;700&family=Rubik+Vinyl&display=swap">
<link rel="stylesheet" href="../assets/ampixa.css">
<style>
.report{font-size:15.5px}
.report h1{font-size:32px}
.report h2{margin-top:34px}
.report h3{font-size:13px}
.report p{max-width:80ch}
.report ul,.report ol{max-width:80ch;padding-left:1.4em}
.report li{margin:3px 0}
.report hr{border:none;border-top:2px solid var(--rule);margin:26px 0}
.report code{font:12px "IBM Plex Mono",monospace;background:var(--soft);border:1px solid var(--rule);padding:0 5px;border-radius:0;color:var(--ink)}
.report a{color:var(--crimson)}
.report strong{color:var(--ink)}
.report blockquote{border-left:3px solid var(--crimson);margin:10px 0;padding:2px 0 2px 14px;color:var(--ink2)}
.report .tbl{overflow-x:auto;margin:12px 0}
.report table{font-size:13.5px;min-width:640px}
.report table td code,.report table th code{background:transparent;border:none;padding:0}
/* fact labels: repo / source / inference */
.lbl{font:600 10px "IBM Plex Mono",monospace;letter-spacing:.06em;text-transform:uppercase;border:1.5px solid currentColor;padding:1px 6px;white-space:nowrap;background:transparent!important;border-radius:0}
.lbl.repo{color:var(--crimson)}
.lbl.src{color:var(--amber)}
.lbl.inf{color:var(--lane)}
.legend{display:flex;flex-wrap:wrap;gap:8px 18px;font:12px "IBM Plex Mono",monospace;color:var(--ink2);margin:10px 0 4px}
.legend span{display:inline-flex;align-items:center;gap:6px}
.meta{font:12px "IBM Plex Mono",monospace;color:var(--ink2);display:grid;gap:2px;margin:10px 0 0;border-left:3px solid var(--rule);padding-left:12px}
.meta b{color:var(--ink)}
</style>
</head>
<body>
<div class="wrap">
<header class="top">
  <div class="brand"><a href="../">ampixa labs</a></div>
  <nav class="mono"><a href="../">ampixa</a><a href="../kura-playground/">playground</a><a href="./report.md">source (.md)</a></nav>
</header>

<section class="hero">
  <div class="kicker">kura · नेपाली/english phone voice agent · improvement report</div>
  <h1>ampixa <span class="accent">kura</span> report</h1>
  <p class="sub">Ranked, evidence-backed improvements for Kura, with the current state of every pipeline stage, the state of the art as of late 2026, a gap analysis, and the evals to build before trusting any change.</p>
  <div class="legend">
    <span><code class="lbl repo">repo</code> fact found in the repo</span>
    <span><code class="lbl src">source</code> fact from an external source</span>
    <span><code class="lbl inf">infer</code> my inference (not a fact)</span>
  </div>
</section>

<article class="report">
__BODY__
</article>

<footer><span>ampixa labs · kura improvement report</span><span>rendered from report.md</span></footer>
</div>
</body>
</html>
"""


def main() -> int:
    src = HERE / "report.md"
    if not src.is_file():
        print(f"missing {src}", file=sys.stderr)
        return 1

    text = src.read_text(encoding="utf-8")

    # Split the leading "# title" line off; the hero carries the title instead.
    title = "kura improvement report"
    body = text
    lines = text.split("\n")
    if lines and lines[0].startswith("# "):
        title = lines[0][2:].strip()
        body = "\n".join(lines[1:]).lstrip()

    html = markdown.markdown(body, extensions=["tables", "sane_lists", "fenced_code", "attr_list"])

    # Color-code the fact labels. In the source they are standalone `[REPO]` etc. backticks,
    # which python-markdown turns into <code>[REPO]</code>.
    for label, cls in (("REPO", "repo"), ("SOURCE", "src"), ("INFER", "inf")):
        html = html.replace(
            f"<code>[{label}]</code>", f'<code class="lbl {cls}">[{label}]</code>'
        )

    # Wrap tables for horizontal scroll on narrow screens.
    html = re.sub(r"(<table>.*?</table>)", r'<div class="tbl">\1</div>', html, flags=re.S)

    out = HERE / "index.html"
    out.write_text(TEMPLATE.replace("__BODY__", html), encoding="utf-8")
    print(f"wrote {out} ({len(html)//1024} KiB body)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
