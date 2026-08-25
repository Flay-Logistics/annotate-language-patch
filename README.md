# annotate-language-patch

**[Annotate](https://xannotate.com) transcribes everything as English.** If you speak Italian,
German, Spanish — anything but English — you don't get a bad transcript, you get *invented
English*:

> **Spoken (Italian):** «Buongiorno, sono il responsabile della Acme Sistemi. Oggi controlliamo il
> motore della pompa e le misure dei pezzi in produzione.»
>
> **Annotate writes:** `Bonjour nó, Sonuíl-Réspon sabile de laac mesistemí, Ajíkontroliamo moteur de la pompile mesuré de patein pruducione.`

There is no language setting in the app. This repo fixes it on your own installed copy, and —
more importantly — writes down the two-line fix so it can be fixed properly upstream.

*Unofficial. Not affiliated with or endorsed by the authors of Annotate. MIT licensed.*

---

## For the Annotate author: the fix is two lines

Annotate's speech worker hardcodes an **English-only** Whisper checkpoint and never passes
`language`, so Whisper is *forced* to decode non-English speech into English tokens.

```diff
  const asr = await pipeline(
    "automatic-speech-recognition",
-   "Xenova/whisper-tiny.en",          // English-only: cannot ever emit Italian
+   "Xenova/whisper-tiny",             // same size, 99 languages
    { device: "wasm", dtype: "fp32", progress_callback: … },
  );

  const result = await asr(audio, {
    chunk_length_s: 30,
    stride_length_s: 5,
    return_timestamps: "word",
+   language: settings.transcriptionLanguage,   // e.g. "italian"
+   task: "transcribe",
  });
```

Three notes that may save you time:

- **`language` cannot be omitted and auto-detected.** In Transformers.js v4,
  `_retrieve_init_tokens` warns *"No language specified - defaulting to English (en)"* and forces
  `en`. A user-facing setting (or a stored preference) is required.
- **`Xenova/whisper-tiny` is a drop-in.** Same `dtype: "fp32"` workaround still applies, same
  download size class, `is_multilingual: true`, and `alignment_heads` are present so
  `return_timestamps: "word"` keeps working.
- **A bigger model won't fit the current design.** Whisper always encodes a padded 30-second
  window, so per-segment cost scales with the model, not with how long the user spoke. The worker
  runs single-threaded (`env.backends.onnx.wasm.numThreads = 1`) and cannot do better: querying a
  running build gives `SharedArrayBuffer: false`, `crossOriginIsolated: false`, so WASM threads
  are unavailable without COOP/COEP headers on the `annotate://` scheme. With the 45s per-segment
  timeout in the renderer, `whisper-small` overruns it and segments would be dropped silently.
  `whisper-base` is the largest that comfortably fits.

If you ship a language setting, this repo becomes unnecessary — which is the goal.

---

## What this repo does

Two independent things. Take one or both.

### 1. Language fix (no extra dependencies)

Rewrites the compiled speech-worker chunk inside `Annotate.app/Contents/Resources/app.asar` to
use a multilingual Whisper model and pass `language` + `task`.

```bash
node patch-asr.mjs --engine wasm --language italian
```

### 2. Local whisper.cpp engine (much better, GPU)

Also routes audio to a local `whisper.cpp` server running `large-v3-turbo` on the GPU, and adds a
checkbox to Annotate's tray menu to switch it on and off. **If the server is not running, the
patch returns `null` and the app silently falls back to the WASM model** — nothing breaks.

Measured on the same Italian sentences with microphone-like noise:

Spoken: «Il pacco numero quarantasette **è fuori misura, l'ordine va rifatto**.»

| engine | what came out | per segment |
|---|---|---|
| `whisper-tiny.en` (stock) | *"Thank you very much. Thank you very much."* | — |
| `whisper-tiny` multilingual | «il fatto numero 47 e tu a rimisura, l'ordine varie fatto» | ~1× |
| `whisper-base` multilingual | «Il fatto numero 47 è tua rimisura, l'orgine va rifatto» | ~2× |
| `whisper-small` in-app | «Il pacco numero 47 è fuori misura, l'ordine va rifatto» | ~6× — **overruns the 45s timeout** |
| **whisper.cpp `large-v3-turbo`** | **«Il pacco numero 47 è fuori misura, l'ordine va rifatto»** | **0.66 s** |

Measured inside the patched app: **663 ms** for 4.0 s of audio, with 10 word-level timestamps.

---

## Install

Requires macOS, Node 18+, and Annotate installed in `/Applications`.

```bash
git clone https://github.com/Flay-Logistics/annotate-language-patch.git
cd annotate-language-patch
```

**Language fix only** — quit Annotate first:

```bash
node patch-asr.mjs --engine wasm --language italian
```

**With the GPU engine** — installs Homebrew's `whisper-cpp`, downloads a 574 MB model, and
registers a LaunchAgent:

```bash
./whisper-service/install.sh --language it --prompt "your product names, jargon, proper nouns"
```

```bash
node patch-asr.mjs --language italian
```

Then quit and reopen Annotate. `--language` takes the **full English name** of the language
(`italian`, `german`, `spanish`, `french`, `portuguese`, `dutch`, `polish`, `japanese`, …) — the
99 languages Whisper supports. `install.sh --language` takes the **two-letter code** (`it`, `de`,
`es`, …).

### The `--prompt` is worth setting — within limits

It biases whisper.cpp toward your vocabulary: product names, jargon, proper nouns. It is not
magic. On four deliberately hard invented brand names in noisy Italian it fixed **one**
(*"Belmarc"* → *"Velmax"*), left two unchanged, and one was already correct without it. Worth
setting; don't count on it.

---

## How it works

```
Annotate speech worker
   │  POST http://127.0.0.1:8911/inference   (16 kHz mono WAV)
   ▼
whisper-server ── ggml-large-v3-turbo-q5_0 ── Metal GPU
   │  { text, segments:[{text,start,end}, …] }    one entry per word
   ▼
Annotate writes .transcript.json                  (unchanged format)
```

The injected function returns **exactly** the shape Transformers.js returns —
`{text, chunks:[{text, timestamp:[start, end]}]}` — so `mapWordTimestamps` and everything
downstream is untouched. `whisper-server` is started with `-ml 1 -sow`, which makes every segment
a single word: precisely the word-level timing Annotate stores.

### Why no code signing is involved

Annotate ships with the Electron fuse `EnableEmbeddedAsarIntegrityValidation` set to **0**, so
`app.asar` is not hash-checked at runtime. *(Independent proof: the `ElectronAsarIntegrity` hash
in `Info.plist` does not match the shipped `app.asar` to begin with.)*

So `app.asar` can be replaced **without** touching `Info.plist` or the signature. Because the main
executable's signature stays intact, macOS keeps the app's TCC grants — **microphone, screen
recording and accessibility are not reset**. `codesign --verify` will report a stale resource
seal; that is expected and does not prevent launch.

Nothing here bypasses licensing, DRM, or paid features. It changes which speech model the app
loads, on your own machine.

### Files touched

| path | what |
|---|---|
| `Annotate.app/Contents/Resources/app.asar` | two chunks: the speech worker, and `dist-electron/main.js` for the tray checkbox |
| `~/Library/LaunchAgents/local.annotate-whisper.plist` | the service (optional part) |
| `~/Library/Application Support/annotate-whisper/` | the ggml model (optional part) |

Your recordings, licence and logs in `~/Library/Application Support/Annotate/` are never touched.

---

## Reverting

```bash
node patch-asr.mjs --restore
```

Restores the original `app.asar` from `backup/app.asar.<version>.orig`, written on first patch.
Backups are per app version, so an update can't restore the wrong build.

```bash
./whisper-service/uninstall.sh --purge
```

Removes the service and the model.

---

## After an Annotate update

Auto-updates replace `app.asar`, so the patch is gone and English comes back. Re-run the same
command. The script finds the worker by **content** — it looks for the chunk containing both
`"automatic-speech-recognition"` and `return_timestamps:"word"` — not by filename, which is
content-hashed and changes every build. If the app's shape changes too much, it **stops with a
clear error and writes nothing**.

---

## Limitations

- **macOS only.** The patch logic is portable; the service and the tray toggle are not.
- **Proper nouns stay hard.** Invented or foreign brand names are the weak spot — a name that is
  a homophone of a common word usually loses. `--prompt` helps sometimes (1 of 4 in our test),
  not reliably.
- **One language at a time.** Transformers.js v4 has no auto-detect in this pipeline, and the
  service is started with a fixed `-l`.
- **The service costs ~750 MB of RAM** while loaded (0% CPU idle). The tray checkbox frees it.
- **Existing recordings can't be fixed.** Annotate stores `.transcript.json` and frame PNGs, not
  the audio.
- **Verified against Annotate 0.1.16, arm64.** Other builds are likely fine — the content-based
  anchors are deliberately loose — but unverified.

---

## Verification

`asartool.mjs` is a dependency-free asar reader/writer written for this. Before it was ever used
to write, it was checked by rebuilding the untouched archive: the result is **byte-identical** to
the original (72,032,966 bytes, 0 differing bytes).

Every run of `patch-asr.mjs` then re-checks, and writes nothing unless all of it passes:

- the patched worker keeps exactly one ASR pipeline, with the requested model and language;
- the fallback branch to Transformers.js is present;
- the tray checkbox and its helpers are present (or absent, with `--engine wasm`);
- removing the injected code returns `main.js` **byte-for-byte** to stock;
- the rebuilt archive is reopened and both patched files are read back byte-exact, with matching
  integrity hashes, *before* the real `app.asar` is replaced.

The injected worker code was additionally executed against a live server: 663 ms round trip,
correct text, 10 word timestamps, correct shape — and `null` when the server is stopped.

---

## Licence

MIT. This repository contains no code from Annotate.
