/**
 * Calls Gemini the way the API does, from your machine, and prints what Google answered: a quick
 * generation, then reading photos or PDFs of notes. Uses GEMINI_API_KEY, AI_MODEL and AI_THINKING
 * from the environment (your .env, or staging's values loaded first). Never prints the key or what
 * the files say beyond the first lines of the transcription.
 *
 *   set -a; source .env; set +a
 *   pnpm --filter @brillianda/api ai:check -- ~/Desktop/notes1.jpg ~/Desktop/notes2.jpg
 */
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { GeminiAi, type AiThinking, type NoteFile } from "../src/lib/ai.js";
import { createLogger } from "../src/lib/logger.js";

const files = process.argv.slice(2).filter((a) => a !== "--");
const apiKey = process.env.GEMINI_API_KEY?.trim() ?? "";
const model = process.env.AI_MODEL?.trim() || "gemini-3.1-flash-lite";
const thinking = (process.env.AI_THINKING?.trim() || "low") as AiThinking;

if (!apiKey) {
  console.error("\nNo GEMINI_API_KEY. Run `set -a; source .env; set +a` first.\n");
  process.exit(1);
}
const shape = apiKey.startsWith("AIza") && apiKey.length === 39 ? "looks like a Gemini key" : "not the usual AIza… format (39 characters); check it was copied whole";
console.log(`\nModel: ${model} · thinking: ${thinking} · key: ${apiKey.length} characters, ${shape}\n`);

// "ai failed" lines carry Google's status and reason.
const ai = new GeminiAi({ apiKey, model, thinking }, createLogger("debug"));

console.log("1. Generating two questions…");
const t1 = Date.now();
try {
  const r = await ai.generate(
    { purpose: "test", subjectId: "00000000-0000-4000-8000-000000000000", levelId: "00000000-0000-4000-8000-000000000000", topics: ["Fractions"], notes: "", counts: { objective: 2, trueFalse: 0, fillGap: 0, theory: 0 }, difficulty: "easy" },
    { subjectName: "Mathematics", levelName: "Primary 4" },
  );
  console.log(`   OK in ${((Date.now() - t1) / 1000).toFixed(1)} s: ${r.questions.length} questions\n`);
} catch (err) {
  console.log(`   FAILED in ${((Date.now() - t1) / 1000).toFixed(1)} s: ${(err as Error).message} (Google's answer is in the "ai failed" or "ai unreachable" line above)\n`);
}

if (!files.length) {
  console.log("2. Reading notes: skipped. Pass photo or PDF paths after `--` to test it.\n");
  process.exit(0);
}
const TYPES: Record<string, NoteFile["mimeType"]> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".pdf": "application/pdf" };
const notes: NoteFile[] = [];
for (const f of files) {
  const mimeType = TYPES[extname(f).toLowerCase()];
  if (!mimeType) {
    console.error(`   ${f}: use a .jpg, .png, .webp or .pdf`);
    process.exit(1);
  }
  const bytes = await readFile(resolve(f));
  notes.push({ mimeType, data: bytes.toString("base64") });
  console.log(`   ${f}: ${mimeType}, ${(bytes.length / 1024).toFixed(0)} KB`);
}
console.log(`2. Reading ${notes.length} file(s)…`);
const t2 = Date.now();
try {
  const r = await ai.readNotes(notes);
  const preview = r.text.split("\n").slice(0, 3).join(" / ").slice(0, 160);
  console.log(`   OK in ${((Date.now() - t2) / 1000).toFixed(1)} s: ${r.text.length} characters. Starts: ${preview}\n`);
} catch (err) {
  console.log(`   FAILED in ${((Date.now() - t2) / 1000).toFixed(1)} s: ${(err as Error).message} (Google's answer is in the "ai failed" or "ai unreachable" line above)\n`);
}
