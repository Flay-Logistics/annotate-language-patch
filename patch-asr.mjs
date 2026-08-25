#!/usr/bin/env node
/**
 * annotate-language-patch
 * =======================
 * Annotate (https://xannotate.com) transcribes speech on-device with
 * Transformers.js + Whisper, inside a Web Worker. The shipped worker hardcodes
 * "Xenova/whisper-tiny.en" — an ENGLISH-ONLY model — and never passes the
 * `language` option. Speak any other language and Whisper is *forced* to write
 * English: you get invented, phonetic English. There is no setting for it.
 *
 * This script rewrites the compiled worker chunk inside app.asar so it uses a
 * MULTILINGUAL Whisper model and passes `language` + `task`. Optionally it also
 * routes audio to a local whisper.cpp server (GPU) for much better accuracy,
 * with an automatic fallback to Transformers.js when that server is not running,
 * and adds a checkbox to Annotate's tray menu to turn the server on and off.
 *
 * It re-applies cleanly after an app update: it finds the worker by CONTENT,
 * not by filename (which is content-hashed and changes every build).
 *
 * Usage
 *   node patch-asr.mjs --language italian
 *   node patch-asr.mjs --language german --model Xenova/whisper-base
 *   node patch-asr.mjs --engine wasm --language french   # no local server
 *   node patch-asr.mjs --status
 *   node patch-asr.mjs --restore
 *
 * Options
 *   --language <name>   Whisper language, e.g. italian, german, spanish (default: italian)
 *   --model <repo>      Fallback/WASM model      (default: Xenova/whisper-base)
 *   --engine local|wasm local = whisper.cpp server + fallback; wasm = Transformers.js only
 *   --port <n>          whisper.cpp server port  (default: 8911)
 *   --service <label>   launchd label            (default: local.annotate-whisper)
 *   --menu-label <s>    tray checkbox label      (default: "GPU transcription (whisper.cpp)")
 *   --app <path>        Annotate.app            (default: /Applications/Annotate.app)
 *
 * Why no re-signing is needed (macOS)
 *   Annotate ships with the Electron fuse EnableEmbeddedAsarIntegrityValidation
 *   set to 0, so app.asar is NOT hash-checked at runtime. (Independent proof:
 *   the ElectronAsarIntegrity hash in Info.plist does not match the shipped
 *   app.asar to begin with.) Therefore app.asar can be replaced WITHOUT touching
 *   Info.plist or the code signature. Because the main executable's signature
 *   stays intact, macOS keeps the app's existing TCC grants — microphone, screen
 *   recording and accessibility are NOT reset. `codesign --verify` will report a
 *   stale resource seal; that is expected and does not prevent launch.
 *
 * This tool ships no code from Annotate. It patches your own installed copy,
 * keeps a backup of the original app.asar next to itself, and can put it back.
 *
 * MIT licensed. Not affiliated with, or endorsed by, the authors of Annotate.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as asar from './asartool.mjs';

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const has = name => argv.includes('--' + name);

const APP = arg('app', '/Applications/Annotate.app');
const ASAR = path.join(APP, 'Contents/Resources/app.asar');
const PLIST = path.join(APP, 'Contents/Info.plist');
const LANGUAGE = arg('language', 'italian');
const MODEL = arg('model', 'Xenova/whisper-base');
const TASK = arg('task', 'transcribe');
const ENGINE = arg('engine', 'local');
const PORT = arg('port', '8911');
const SERVICE = arg('service', 'local.annotate-whisper');
const MENU_LABEL = arg('menu-label', 'GPU transcription (whisper.cpp)');
const MAIN = 'dist-electron/main.js';
const HERE = path.dirname(new URL(import.meta.url).pathname);
const BACKUP_DIR = path.join(HERE, 'backup');

const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

if (!fs.existsSync(ASAR)) {
  console.error(`✗ not found: ${ASAR}\n  Pass --app /path/to/Annotate.app if it lives elsewhere.`);
  process.exit(2);
}

/** App version, so each backup belongs to the build it came from. */
function appVersion() {
  try {
    return execFileSync('/usr/libexec/PlistBuddy',
      ['-c', 'Print :CFBundleShortVersionString', PLIST], { encoding: 'utf8' }).trim();
  } catch { return 'unknown'; }
}
const VERSION = appVersion();
const BACKUP = path.join(BACKUP_DIR, `app.asar.${VERSION}.orig`);

// ------------------------------------------------------------ archive reading

function readEntry(archive, entry) {
  const fd = fs.openSync(ASAR, 'r');
  const buf = Buffer.alloc(Number(entry.size));
  if (buf.length) fs.readSync(fd, buf, 0, buf.length, archive.dataStart + Number(entry.offset));
  fs.closeSync(fd);
  return buf.toString('utf8');
}

/** The speech worker, found by content — its filename is content-hashed. */
function findWorker(archive) {
  const hits = [];
  for (const f of asar.walk(archive.header, '', [])) {
    if (f.entry.unpacked) continue;
    if (!/^out\/_next\/static\/chunks\/.*\.js$/.test(f.path)) continue;
    if (Number(f.entry.size) > 2 * 1024 * 1024) continue;
    const s = readEntry(archive, f.entry);
    if (s.includes('"automatic-speech-recognition"') && s.includes('return_timestamps:"word"')) {
      hits.push({ path: f.path, text: s });
    }
  }
  return hits;
}

// ------------------------------------------------- A) injected into the worker
// Returns EXACTLY the shape Transformers.js returns
// ({text, chunks:[{text, timestamp:[startSec, endSec]}]}), so everything
// downstream in the app (mapWordTimestamps, the session writer) is untouched.

const workerInjection = port => `/*ANNOTATE_LOCAL_ASR_START*/
(function () {
  var URL_ = "http://127.0.0.1:${port}/inference";
  var quietUntil = 0;                       // after 3 failures in a row, stop trying for 60s
  var fails = 0;
  function wav(f32, rate) {                 // Float32 mono -> WAV PCM16
    var n = f32.length, b = new ArrayBuffer(44 + n * 2), v = new DataView(b);
    function w(o, s) { for (var i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); }
    w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE"); w(12, "fmt ");
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, "data"); v.setUint32(40, n * 2, true);
    for (var i = 0; i < n; i++) {
      var s = f32[i]; s = s < -1 ? -1 : s > 1 ? 1 : s;
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return b;
  }
  self.__ANNOTATE_ASR__ = async function (audio) {
    if (Date.now() < quietUntil) return null;
    try {
      var fd = new FormData();
      fd.append("file", new Blob([wav(audio, 16000)], { type: "audio/wav" }), "a.wav");
      fd.append("response_format", "verbose_json");
      fd.append("temperature", "0");
      var ctrl = new AbortController();
      var timer = setTimeout(function () { ctrl.abort(); }, 30000);
      var res = await fetch(URL_, { method: "POST", body: fd, signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error("HTTP " + res.status);
      var j = await res.json();
      if (!j || typeof j.text !== "string") throw new Error("unexpected response");
      fails = 0;
      var text = j.text.replace(/\\n/g, "").replace(/\\s{2,}/g, " ").trim();
      if (!text) return { text: "", chunks: undefined };
      var chunks = (j.segments || [])
        .filter(function (s) { return s && typeof s.text === "string" && s.text.trim(); })
        .map(function (s) { return { text: s.text, timestamp: [Number(s.start) || 0, Number(s.end) || 0] }; });
      return { text: text, chunks: chunks.length ? chunks : undefined };
    } catch (e) {
      if (++fails >= 3) { quietUntil = Date.now() + 60000; fails = 0; }
      return null;                          // -> the app falls back to Transformers.js
    }
  };
})();
/*ANNOTATE_LOCAL_ASR_END*/
`;

// ------------------------------------------- B) injected into dist-electron/main.js

const mainInjection = (service, label) => `/*ANNOTATE_GPU_TOGGLE_START*/
const __annotateWhisperPlist = require("path").join(require("os").homedir(), "Library/LaunchAgents/${service}.plist");
function __annotateWhisperOn() {
    try {
        require("child_process").execFileSync("/bin/launchctl", ["list", "${service}"], { stdio: "ignore" });
        return true;
    }
    catch (e) { return false; }
}
function __annotateWhisperItem() {
    const on = __annotateWhisperOn();
    return {
        label: ${JSON.stringify(label)},
        type: "checkbox",
        checked: on,
        toolTip: on
            ? "On: transcribing on the GPU with whisper.cpp. Uncheck to free the GPU — Annotate falls back to the bundled WASM model."
            : "Off: Annotate is using the bundled WASM model. Check to start the GPU server (ready in ~10s).",
        click: () => {
            try {
                require("child_process").execFileSync("/bin/launchctl", [on ? "unload" : "load", __annotateWhisperPlist], { stdio: "ignore" });
            }
            catch (e) { }
            setTimeout(() => { try { syncShellMenus(); } catch (e) { } }, 500);
        },
    };
}
/*ANNOTATE_GPU_TOGGLE_END*/
`;

// ------------------------------------------------ patterns and normalisation

const RE_WORKER_INJ = /\/\*ANNOTATE_LOCAL_ASR_START\*\/[\s\S]*?\/\*ANNOTATE_LOCAL_ASR_END\*\/\s*/;
const RE_LOCAL_CALL = /let c=await self\.__ANNOTATE_ASR__\(r\);if\(!c\)\{let a=await o\(\);c=await a\(r,(\{[^}]*\})\)\}let l=\(/;
const RE_CALL = /let a=await o\(\),c=await a\(r,(\{[^}]*\})\),l=\(/;
const RE_MODEL = /("automatic-speech-recognition",")([^"]+)(")/;
const RE_LANG = /return_timestamps:"word",language:"[^"]*",task:"[^"]*"/g;

const RE_MAIN_INJ = /\/\*ANNOTATE_GPU_TOGGLE_START\*\/[\s\S]*?\/\*ANNOTATE_GPU_TOGGLE_END\*\/\n?/;
const MAIN_ITEM = ' __annotateWhisperItem(), { type: "separator" },';
const RE_MAIN_ITEM = / __annotateWhisperItem\(\), \{ type: "separator" \},/;
const RE_QUIT_ANCHOR = /(\{\s*type:\s*"separator"\s*\},)(\s*\{\s*label:\s*"Quit Annotate")/;
const RE_TRAY_FN = /function buildTrayMenu\(\) \{/;

const normalizeWorker = s =>
  s.replace(RE_WORKER_INJ, '').replace(RE_LOCAL_CALL, 'let a=await o(),c=await a(r,$1),l=(');
const normalizeMain = s => s.replace(RE_MAIN_INJ, '').replace(RE_MAIN_ITEM, '');

// ------------------------------------------------------------------- run

const archive = asar.readArchive(ASAR);
const hits = findWorker(archive);
if (hits.length !== 1) {
  console.error(`✗ expected exactly 1 speech-worker chunk, found ${hits.length}` +
    (hits.length ? ': ' + hits.map(h => h.path).join(', ') : '') +
    '\n  The app layout changed — inspect before patching. Nothing was written.');
  process.exit(2);
}
const worker = hits[0];
const mainEntry = asar.walk(archive.header, '', []).find(f => f.path === MAIN && !f.entry.unpacked);
if (!mainEntry) { console.error(`✗ ${MAIN} not found in the archive. Nothing was written.`); process.exit(2); }
const mainText = readEntry(archive, mainEntry.entry);

// Stock forms, derived by normalising whatever is installed now.
const workerStock = normalizeWorker(worker.text);
const mainStock = normalizeMain(mainText);

/** If a backup for this version exists, prove normalisation reproduces it exactly. */
function stockFromBackup() {
  if (!fs.existsSync(BACKUP)) return null;
  try {
    const b = asar.readArchive(BACKUP);
    const files = asar.walk(b.header, '', []);
    const fd = fs.openSync(BACKUP, 'r');
    const grab = p => {
      const e = files.find(f => f.path === p);
      if (!e) return null;
      const buf = Buffer.alloc(Number(e.entry.size));
      if (buf.length) fs.readSync(fd, buf, 0, buf.length, b.dataStart + Number(e.entry.offset));
      return buf.toString('utf8');
    };
    const out = { worker: grab(worker.path), main: grab(MAIN) };
    fs.closeSync(fd);
    return out;
  } catch { return null; }
}

const curModel = worker.text.match(RE_MODEL)?.[2];
const curLang = worker.text.match(/return_timestamps:"word",language:"([^"]+)",task:"([^"]+)"/);
const curLocal = RE_WORKER_INJ.test(worker.text) && RE_LOCAL_CALL.test(worker.text);
const curToggle = RE_MAIN_INJ.test(mainText) && RE_MAIN_ITEM.test(mainText);
console.log(`app        : ${APP}  (version ${VERSION})`);
console.log(`app.asar   : sha256 ${sha(ASAR)}`);
console.log(`worker     : ${worker.path}`);
console.log(`engine     : ${curLocal ? 'whisper.cpp local server (falls back to WASM)' : 'Transformers.js WASM'}`);
console.log(`model      : ${curModel}${curLocal ? '   (fallback only)' : ''}`);
console.log(`language   : ${curLang ? curLang[1] + ' / ' + curLang[2] : '(none — Whisper defaults to English)'}`);
console.log(`tray toggle: ${curToggle ? 'present' : 'absent'}`);

if (has('status')) process.exit(0);

if (has('restore')) {
  if (!fs.existsSync(BACKUP)) {
    console.error(`✗ no backup for version ${VERSION} at ${BACKUP}`);
    const others = fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.orig')) : [];
    if (others.length) console.error('  backups on hand: ' + others.join(', ') + '\n  Reinstall Annotate instead of restoring a different version.');
    process.exit(2);
  }
  const t = ASAR + '.restore';
  fs.copyFileSync(BACKUP, t);
  fs.renameSync(t, ASAR);                   // atomic swap: safe even while the app runs
  console.log(`\n✓ restored the original app.asar from ${BACKUP}`);
  console.log(`  sha256 now: ${sha(ASAR)}`);
  console.log('  The whisper.cpp service is left installed — see whisper-service/uninstall.sh.');
  process.exit(0);
}

if (ENGINE !== 'local' && ENGINE !== 'wasm') {
  console.error(`✗ --engine must be "local" or "wasm", not "${ENGINE}"`); process.exit(2);
}
const wantLocal = ENGINE === 'local';

// --- A) worker ---------------------------------------------------------------
let outWorker = normalizeWorker(worker.text);
outWorker = outWorker.replace(RE_MODEL, `$1${MODEL}$3`);
outWorker = outWorker.replace(RE_LANG, 'return_timestamps:"word"');
if (!/return_timestamps:"word"/.test(outWorker)) { console.error('✗ asr() options not found'); process.exit(2); }
outWorker = outWorker.replace(/return_timestamps:"word"/, `return_timestamps:"word",language:"${LANGUAGE}",task:"${TASK}"`);
if (wantLocal) {
  if (!RE_CALL.test(outWorker)) { console.error('✗ pipeline call not found (shape changed)'); process.exit(2); }
  outWorker = outWorker.replace(RE_CALL, 'let c=await self.__ANNOTATE_ASR__(r);if(!c){let a=await o();c=await a(r,$1)}let l=(');
  outWorker = workerInjection(PORT) + outWorker;
}

// --- B) main.js --------------------------------------------------------------
let outMain = normalizeMain(mainText);
if (wantLocal) {
  if (!RE_TRAY_FN.test(outMain)) { console.error('✗ buildTrayMenu() not found in main.js'); process.exit(2); }
  if (!RE_QUIT_ANCHOR.test(outMain)) { console.error('✗ "Quit Annotate" menu entry not found'); process.exit(2); }
  outMain = outMain.replace(RE_QUIT_ANCHOR, `$1${MAIN_ITEM}$2`);
  outMain = outMain.replace(RE_TRAY_FN, mainInjection(SERVICE, MENU_LABEL) + 'function buildTrayMenu() {');
}

// ------------------------------------------------------------------- checks
const checks = [
  [`model "${MODEL}"`, outWorker.includes(`"automatic-speech-recognition","${MODEL}"`)],
  [`language "${LANGUAGE}" / task "${TASK}"`, outWorker.includes(`language:"${LANGUAGE}",task:"${TASK}"`)],
  ['no English-only model left', !outWorker.includes('whisper-tiny.en')],
  ['exactly one asr pipeline', (outWorker.match(/"automatic-speech-recognition"/g) || []).length === 1],
  [`local engine ${wantLocal ? 'injected' : 'absent'}`, RE_WORKER_INJ.test(outWorker) === wantLocal],
  ['automatic fallback to Transformers.js', !wantLocal || outWorker.includes('if(!c){let a=await o();')],
  [`tray checkbox ${wantLocal ? 'present' : 'absent'}`, RE_MAIN_ITEM.test(outMain) === wantLocal],
  [`tray helpers ${wantLocal ? 'present' : 'absent'}`, RE_MAIN_INJ.test(outMain) === wantLocal],
  ['worker reverts to stock shape when normalised', normalizeWorker(outWorker).includes('let a=await o(),c=await a(r,{')],
  ['main.js reverts byte-for-byte when normalised', normalizeMain(outMain) === mainStock],
];
const backupStock = stockFromBackup();
if (backupStock && backupStock.main !== null) {
  // Strongest available check: our "stock" really is the pristine shipped file.
  checks.push(['normalisation reproduces the pristine main.js from backup', mainStock === backupStock.main]);
  checks.push(['normalisation reproduces the pristine worker from backup',
    backupStock.worker === null || normalizeWorker(workerStock).replace(RE_MODEL, '$1STOCK$3').replace(RE_LANG, 'return_timestamps:"word"')
      === backupStock.worker.replace(RE_MODEL, '$1STOCK$3').replace(RE_LANG, 'return_timestamps:"word"')]);
}
let ok = true;
console.log('\nchecks:');
for (const [what, pass] of checks) { console.log(`  ${pass ? '✓' : '✗'} ${what}`); if (!pass) ok = false; }
if (!ok) { console.error('\n✗ checks failed — NOTHING was written to the app.'); process.exit(2); }

if (outWorker === worker.text && outMain === mainText) { console.log('\n= already exactly like this, nothing to do.'); process.exit(0); }

// -------------------------------------------------------------- backup + write
fs.mkdirSync(BACKUP_DIR, { recursive: true });
if (!fs.existsSync(BACKUP)) { fs.copyFileSync(ASAR, BACKUP); console.log(`\n✓ backup written: ${BACKUP}`); }

const overrides = new Map([
  [worker.path, Buffer.from(outWorker, 'utf8')],
  [MAIN, Buffer.from(outMain, 'utf8')],
]);
const tmp = ASAR + '.new';
asar.rebuild(ASAR, overrides, tmp);

// read the rebuilt archive back and compare BEFORE swapping the real one
const v = asar.readArchive(tmp);
const vfiles = asar.walk(v.header, '', []);
const vfd = fs.openSync(tmp, 'r');
for (const [p, want] of overrides) {
  const e = vfiles.find(f => f.path === p);
  const got = Buffer.alloc(Number(e.entry.size));
  fs.readSync(vfd, got, 0, got.length, v.dataStart + Number(e.entry.offset));
  if (!got.equals(want)) { fs.closeSync(vfd); console.error(`✗ verify: ${p} does not read back`); fs.rmSync(tmp); process.exit(2); }
  if (e.entry.integrity && e.entry.integrity.hash !== asar.integrityOf(got).hash) {
    fs.closeSync(vfd); console.error(`✗ verify: integrity metadata mismatch on ${p}`); fs.rmSync(tmp); process.exit(2);
  }
}
fs.closeSync(vfd);
console.log(`✓ rebuilt archive verified (${vfiles.length} entries, both patched files read back byte-exact)`);

fs.renameSync(tmp, ASAR);
console.log(`\n✓ patched ${ASAR}`);
console.log(`  engine   : ${wantLocal ? `whisper.cpp on 127.0.0.1:${PORT} (fallback: ${MODEL})` : MODEL}`);
console.log(`  language : ${LANGUAGE} / ${TASK}`);
if (wantLocal) console.log(`  tray     : checkbox ${JSON.stringify(MENU_LABEL)} (service ${SERVICE})`);
console.log(`  sha256   : ${sha(ASAR)}`);
console.log('\nQuit and reopen Annotate.');
