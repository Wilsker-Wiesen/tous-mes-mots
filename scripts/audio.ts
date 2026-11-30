// Sprachaufnahmen auf diesem Mac erzeugen und verschlüsselt packen. Läuft lange und lässt sich jederzeit fortsetzen.
//   npm run audio                  # alles Fehlende erzeugen, dann packen
//   npm run audio -- --limit=20    # nur 20 Aufnahmen (Probe)
//   npm run audio -- --nur-packen
//   npm run audio -- --modell=normal  # kleinere, schnellere deutsche Modelle statt der 24-Schichten-Modelle
//   npm run audio -- --python=…       # Python mit piper-tts, numpy, pyloudnorm (Standard: ~/Developer/EQT/.venv)
// Französisch spricht Piper (Stimme siwis, Modell in private/tts/piper/), Deutsch Pocket TTS (juergen).
// Veröffentlicht wird mit npm run daten. Rohaufnahmen und Inhaltsverzeichnis bleiben in private/audio/.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { clipKey, collectClips, encryptPack, newAudioKey, planPacks, type AudioManifest, type AudioPack, type Clip } from '../src/core/audio.ts';
import type { CardsFile } from '../src/core/types.ts';
import type { SpokenScript } from '../src/core/voice-questions.ts';
import type { SpeechLang } from '../src/core/voice.ts';

const args = process.argv.slice(2);
const option = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const engine = option('engine') ?? 'pocket';
const limit = Number(option('limit') ?? Infinity);
const parallel = Number(option('parallel') ?? 2);
const model = option('modell') ?? '24l';
const ROOT = resolve(option('out') ?? 'private/audio');
const PUBLIC = resolve(option('public') ?? 'public/audio');
const CLIPS = join(ROOT, 'clips');
const MANIFEST = join(ROOT, 'manifest.json');
const PACK_BYTES = 20 * 1024 * 1024;

const GERMAN = { language: model === '24l' ? 'german_24l' : 'german', voice: 'juergen', base: 8200 };
const PIPER_MODEL = resolve('private/tts/piper/fr_FR-siwis-medium.onnx');
const PYTHON = option('python') ?? join(homedir(), 'Developer/EQT/.venv/bin/python');

/** Stimme je Sprache. Ändert sie sich, werden die Aufnahmen dieser Sprache neu erzeugt und neu gepackt. */
const VOICE_IDS: Record<SpeechLang, string> = { 'fr-FR': 'siwis', 'de-DE': 'juergen' };
/** Teil des Dateinamens; Deutsch ohne, damit die vorhandenen Aufnahmen gültig bleiben. */
const fileTag = (lang: SpeechLang) => (lang === 'fr-FR' ? `${VOICE_IDS[lang]}|` : '');

const clipFile = (c: Clip) => join(CLIPS, `${createHash('sha1').update(fileTag(c.lang) + clipKey(c.lang, c.text)).digest('hex')}.m4a`);

function readClips(): Clip[] {
  const cards = JSON.parse(readFileSync('public/data/cards.json', 'utf8')) as CardsFile;
  const path = 'private/rueckfragen/sprechtexte.json';
  const scripts = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, SpokenScript>) : {};
  return collectClips(cards.items, scripts);
}

function toAac(input: string, output: string): void {
  try {
    execFileSync('afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '32000', '-c', '1', input, output], { stdio: 'ignore' });
  } catch {
    // Gestreamte WAV-Dateien haben keine gültige Längenangabe; ffmpeg kommt damit zurecht.
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'wav', '-i', input, '-ac', '1', '-c:a', 'aac', '-b:a', '32k', '-f', 'mp4', output]);
  }
}

// --- Pocket TTS: je Sprache und Arbeiter ein Server, damit das Modell im Speicher bleibt. ---

function pocketBinary(): string {
  const dir = resolve('private/tts');
  const found = existsSync(dir) ? readdirSync(dir).find((d) => d.startsWith('pocket-tts-') && existsSync(join(dir, d, 'pocket-tts'))) : undefined;
  if (!found) throw new Error('Pocket TTS fehlt in private/tts/. Zuerst: npm run stimme');
  return join(dir, found, 'pocket-tts');
}

/** Server starten und warten, bis er antwortet. Beim ersten Start lädt er das Modell herunter. */
async function startServer(bin: string, args: string[], port: number): Promise<ChildProcess> {
  const log = join(resolve('private/tts'), `server-${port}.log`);
  const server = spawn(bin, [...args, '--port', String(port)], { stdio: ['ignore', openSync(log, 'w'), openSync(log, 'a')] });
  let exited = false;
  server.on('exit', () => (exited = true));
  for (let i = 0; i < 1800 && !exited; i++) {
    const ok = await fetch(`http://localhost:${port}/health`).then((r) => r.ok, () => false);
    if (ok) return server;
    await new Promise((r) => setTimeout(r, 1000));
  }
  server.kill();
  throw new Error(`Server auf Port ${port} ${exited ? 'ist abgestürzt' : 'antwortet nicht'}. Protokoll: ${log}`);
}

/** Ein Python-Prozess mit geladenem Piper-Modell; Aufträge nacheinander über stdin/stdout. */
function startPiper(): { speak: (text: string, wav: string) => Promise<void>; stop: () => void } {
  if (!existsSync(PYTHON)) throw new Error(`Python mit Piper fehlt: ${PYTHON} (oder --python=…)`);
  if (!existsSync(PIPER_MODEL)) throw new Error(`Piper-Modell fehlt: ${PIPER_MODEL}`);
  const proc = spawn(PYTHON, [resolve('scripts/piper_batch.py'), PIPER_MODEL], { stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting: ((line: string) => void)[] = [];
  createInterface({ input: proc.stdout }).on('line', (line) => waiting.shift()?.(line));
  proc.on('exit', () => waiting.splice(0).forEach((w) => w('fehler: Piper beendet')));
  return {
    speak: (text, wav) =>
      new Promise((done, fail) => {
        waiting.push((line) => (line === 'ok' ? done() : fail(new Error(`Piper: ${line}`))));
        proc.stdin.write(`${JSON.stringify({ text, out: wav })}\n`);
      }),
    stop: () => proc.kill(),
  };
}

async function pocketWav(text: string, port: number, wav: string): Promise<void> {
  const form = new FormData();
  form.set('text', text);
  const res = await fetch(`http://localhost:${port}/tts`, { method: 'POST', body: form });
  if (!res.ok) throw new Error(`Pocket TTS: ${res.status} ${await res.text()}`);
  writeFileSync(wav, new Uint8Array(await res.arrayBuffer()));
}

// --- Erzeugen ---

async function generate(): Promise<void> {
  const clips = readClips();
  const open = clips.filter((c) => !existsSync(clipFile(c)));
  const openChars = open.reduce((a, c) => a + c.text.length, 0);
  // Probe: beide Sprachen, von den Vokabeln statt nur den festen Sätzen am Anfang der Liste.
  const sample = (lang: SpeechLang) => open.filter((c) => c.lang === lang).reverse().slice(0, Math.ceil(limit / 2));
  const missing = Number.isFinite(limit) ? [...sample('fr-FR'), ...sample('de-DE')] : open;
  console.log(`${clips.length} Aufnahmen insgesamt, ${missing.length} werden jetzt erzeugt (${missing.reduce((a, c) => a + c.text.length, 0)} Zeichen).`);
  if (missing.length === 0) return;
  mkdirSync(CLIPS, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), 'tmm-audio-'));
  const servers: ChildProcess[] = [];
  const stop = () => servers.forEach((s) => s.kill());
  process.on('SIGINT', () => (stop(), process.exit(130)));

  type Worker = { lang: SpeechLang; port: number; piper?: ReturnType<typeof startPiper> };
  const start = Date.now();
  let done = 0;
  let chars = 0;
  const total = missing.reduce((a, c) => a + c.text.length, 0);
  try {
    const queues: Record<SpeechLang, Clip[]> = { 'fr-FR': missing.filter((c) => c.lang === 'fr-FR'), 'de-DE': missing.filter((c) => c.lang === 'de-DE') };
    const work = (workers: Worker[]) =>
      Promise.all(
        workers.map(async (w, n) => {
          for (let clip = queues[w.lang].shift(); clip; clip = queues[w.lang].shift()) {
            const base = join(tmp, `${w.lang}-${n}`);
            const target = clipFile(clip);
            if (w.piper) {
              await w.piper.speak(clip.text, `${base}.wav`);
              toAac(`${base}.wav`, `${base}.m4a`);
            } else if (engine === 'pocket') {
              await pocketWav(clip.text, w.port, `${base}.wav`);
              toAac(`${base}.wav`, `${base}.m4a`);
            } else {
              execFileSync('say', ['-o', `${base}.aiff`, '--', clip.text]);
              toAac(`${base}.aiff`, `${base}.m4a`);
            }
            renameSync(`${base}.m4a`, target);
            done++;
            chars += clip.text.length;
            if (done % 25 === 0 || done === missing.length) {
              const secs = (Date.now() - start) / 1000;
              const left = (secs / chars) * (total - chars);
              console.log(`${done}/${missing.length} · ${Math.round(secs / 60)} min vergangen · noch etwa ${Math.round(left / 60)} min`);
            }
          }
        }),
      );

    if (engine !== 'pocket') {
      // Nur zum Testen der Abläufe: Systemstimme statt Piper und Pocket TTS.
      await work([{ lang: 'fr-FR', port: 0 }, { lang: 'de-DE', port: 0 }]);
    } else {
      // Sprachen nacheinander: Piper belegt alle Kerne, Pocket-Server nehmen daneben keine Verbindungen mehr an.
      if (queues['fr-FR'].length > 0) {
        const workers: Worker[] = [];
        for (let i = 0; i < parallel; i++) {
          const piper = startPiper();
          servers.push({ kill: piper.stop } as unknown as ChildProcess);
          workers.push({ lang: 'fr-FR', port: 0, piper });
        }
        await work(workers);
        stop();
        servers.length = 0;
      }
      if (queues['de-DE'].length > 0) {
        const bin = pocketBinary();
        console.log('Französisch fertig. Warte auf die deutschen Modelle …');
        const workers: Worker[] = [];
        for (let i = 0; i < parallel; i++) {
          const port = GERMAN.base + i;
          // Nacheinander: Gleichzeitig gestartete Server stören sich beim Laden des Modells.
          servers.push(await startServer(bin, ['serve', '--language', GERMAN.language, '--default-voice', GERMAN.voice], port));
          workers.push({ lang: 'de-DE', port });
        }
        await work(workers);
      }
    }
    if (Number.isFinite(limit)) {
      const hours = ((Date.now() - start) / 3_600_000 / chars) * (openChars - chars);
      console.log(`Probe fertig: private/audio/clips/. Der Rest dauert in diesem Tempo etwa ${hours.toFixed(1)} Stunden.`);
    }
  } finally {
    stop();
    rmSync(tmp, { recursive: true, force: true });
  }
}

// --- Packen: Vorhandene Pakete bleiben unverändert, Neues kommt in neue Pakete (hält die Git-Historie klein). ---

async function pack(): Promise<void> {
  const clips = readClips();
  mkdirSync(PUBLIC, { recursive: true });
  const manifest: AudioManifest = existsSync(MANIFEST) ? (JSON.parse(readFileSync(MANIFEST, 'utf8')) as AudioManifest) : { key: newAudioKey(), packs: [] };
  // Neue Stimme einer Sprache: deren Aufnahmen aus den alten Paketen austragen, sie kommen neu gepackt dazu.
  // Die alten Pakete bleiben unverändert (der Rest darin gilt weiter); Geräte überspringen ausgetragene Stellen.
  manifest.voices ??= { 'fr-FR': 'fantine', 'de-DE': 'juergen' };
  for (const lang of Object.keys(VOICE_IDS) as SpeechLang[]) {
    if (manifest.voices[lang] === VOICE_IDS[lang]) continue;
    for (const p of manifest.packs) for (const k of Object.keys(p.clips)) if (k.startsWith(`${lang}|`)) delete p.clips[k];
    manifest.voices[lang] = VOICE_IDS[lang];
  }
  const packed = new Set(manifest.packs.flatMap((p) => Object.keys(p.clips)));
  const fresh = clips.filter((c) => !packed.has(clipKey(c.lang, c.text)) && existsSync(clipFile(c))).map((c) => ({ ...c, size: statSync(clipFile(c)).size }));
  const absent = clips.filter((c) => !packed.has(clipKey(c.lang, c.text)) && !existsSync(clipFile(c))).length;
  for (const group of planPacks(fresh, PACK_BYTES)) {
    const buffer = new Uint8Array(group.reduce((a, c) => a + c.size, 0));
    const index: AudioPack['clips'] = {};
    let at = 0;
    for (const clip of group) {
      buffer.set(readFileSync(clipFile(clip)), at);
      index[clipKey(clip.lang, clip.text)] = [at, clip.size];
      at += clip.size;
    }
    const { iv, data } = await encryptPack(buffer, manifest.key);
    const file = `p${String(manifest.packs.length).padStart(3, '0')}.bin`;
    writeFileSync(join(PUBLIC, file), data);
    manifest.packs.push({ file, iv, size: data.length, clips: index });
  }
  writeFileSync(MANIFEST, JSON.stringify(manifest));
  // Entwicklung ohne Tresor liest das Verzeichnis im Klartext (public/data/ ist gitignoriert).
  if (!option('out') && existsSync('public/data')) writeFileSync('public/data/audio.json', JSON.stringify(manifest));
  const mb = manifest.packs.reduce((a, p) => a + p.size, 0) / 1024 / 1024;
  console.log(`${manifest.packs.length} Pakete, ${Math.round(mb)} MB, ${fresh.length} neu gepackt${absent > 0 ? `, ${absent} Aufnahmen fehlen noch` : ''}.`);
  console.log('Veröffentlichen: npm run daten');
}

async function main() {
  if (!args.includes('--nur-packen')) await generate();
  // Eine Probe wird nicht gepackt: Pakete bleiben unverändert, und die Stimme soll noch wechseln können.
  if (!Number.isFinite(limit)) await pack();
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? `${err.message}${err.cause ? ` (${String(err.cause)})` : ''}` : err);
  process.exit(1);
});
