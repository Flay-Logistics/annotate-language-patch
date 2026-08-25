#!/bin/bash
# Installs a local whisper.cpp server as a macOS LaunchAgent, for annotate-language-patch.
#
#   ./install.sh --language it
#   ./install.sh --language de --model ggml-medium-q5_0 --prompt "Kubernetes, Grafana, Prometheus"
#
# Options
#   --language <code>  Whisper language code: it, de, es, fr, en, …  (default: it)
#   --model <name>     ggml model from huggingface.co/ggerganov/whisper.cpp
#                      (default: ggml-large-v3-turbo-q5_0 — 574 MB, best speed/quality on Apple Silicon)
#   --prompt <text>    Vocabulary hint: product names, jargon, proper nouns. Strongly recommended —
#                      it fixes proper nouns AND reduces hallucination on silence.
#   --port <n>         default 8911   (must match --port passed to patch-asr.mjs)
#   --service <label>  default local.annotate-whisper
set -euo pipefail

LANGUAGE=it
MODEL=ggml-large-v3-turbo-q5_0
PROMPT=""
PORT=8911
SERVICE=local.annotate-whisper

while [ $# -gt 0 ]; do
  case "$1" in
    --language) LANGUAGE="$2"; shift 2 ;;
    --model)    MODEL="$2";    shift 2 ;;
    --prompt)   PROMPT="$2";   shift 2 ;;
    --port)     PORT="$2";     shift 2 ;;
    --service)  SERVICE="$2";  shift 2 ;;
    -h|--help)  sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

[ "$(uname -s)" = "Darwin" ] || { echo "✗ macOS only." >&2; exit 1; }
[ "$(uname -m)" = "arm64" ] || echo "! Intel Mac: whisper.cpp will run on CPU, expect it to be much slower."

DATA="$HOME/Library/Application Support/annotate-whisper"
PLIST="$HOME/Library/LaunchAgents/$SERVICE.plist"
LOG="$HOME/Library/Logs/annotate-whisper.log"

# 1. whisper.cpp -------------------------------------------------------------
if ! command -v whisper-server >/dev/null 2>&1; then
  command -v brew >/dev/null 2>&1 || { echo "✗ Homebrew not found. Install it from https://brew.sh, then re-run." >&2; exit 1; }
  echo "→ installing whisper-cpp via Homebrew…"
  HOMEBREW_NO_AUTO_UPDATE=1 brew install whisper-cpp
fi
WHISPER_SERVER="$(command -v whisper-server)"
echo "✓ whisper-server: $WHISPER_SERVER"

# 2. model -------------------------------------------------------------------
mkdir -p "$DATA"
if [ ! -f "$DATA/$MODEL.bin" ]; then
  echo "→ downloading $MODEL (this is the one-time big download)…"
  curl -fL --progress-bar -o "$DATA/$MODEL.bin.part" \
    "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$MODEL.bin"
  mv "$DATA/$MODEL.bin.part" "$DATA/$MODEL.bin"
fi
echo "✓ model: $DATA/$MODEL.bin ($(du -h "$DATA/$MODEL.bin" | cut -f1))"

# 3. LaunchAgent -------------------------------------------------------------
# -ml 1 -sow makes every segment a single word, which is exactly the
# word-level timing shape Annotate stores in .transcript.json.
mkdir -p "$HOME/Library/LaunchAgents"
{
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$SERVICE</string>
  <key>ProgramArguments</key>
  <array>
    <string>$WHISPER_SERVER</string>
    <string>-m</string><string>$DATA/$MODEL.bin</string>
    <string>--host</string><string>127.0.0.1</string>
    <string>--port</string><string>$PORT</string>
    <string>-l</string><string>$LANGUAGE</string>
    <string>-ml</string><string>1</string>
    <string>-sow</string>
EOF
  if [ -n "$PROMPT" ]; then
    printf '    <string>--prompt</string><string>%s</string>\n' \
      "$(printf '%s' "$PROMPT" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g')"
  fi
  cat <<EOF
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Adaptive</string>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
} > "$PLIST"
plutil -lint "$PLIST" >/dev/null
launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
echo "✓ service loaded: $SERVICE"

# 4. wait and verify ---------------------------------------------------------
echo -n "→ waiting for the model to load"
for _ in $(seq 1 40); do
  if curl -fs -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/"; then
    echo; echo "✓ server answering on http://127.0.0.1:$PORT"
    echo
    echo "Next: patch Annotate, then quit and reopen it."
    echo "  node patch-asr.mjs --language <full-language-name> --port $PORT --service $SERVICE"
    exit 0
  fi
  echo -n "."; sleep 1
done
echo
echo "✗ the server did not answer within 40s. Look at: $LOG" >&2
exit 1
