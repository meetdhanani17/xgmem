import "./env"; // old XGMEM_* setting names still work
import { BadRequestException, HttpException, NotFoundException } from "@nestjs/common";
import WordExtractor from "word-extractor";
import { z } from "zod";
import { audit, type Ctx, pool, withUser } from "./db";
import { embedMemory } from "./embed";
import { type Extracted, extractFromDocument, extractionEnabled, extractionModel, mayCall, pauseCalls, RateLimited } from "./llm";
import { clean, label, normalizeWhere, spaces, targetSpace, Where, writeChunks } from "./memories";
import { recordMemory } from "./knowledge/ledger";
import { redact, stripPrivate } from "./redact";

// Document import. A user uploads a file; its text is extracted here (PDF, Word .docx/.doc, plain
// text, Markdown), secrets are redacted, and the text is queued. A worker sends it to the LLM one
// window at a time; each window's memories are saved straight into the chosen space (the upload is
// the user's explicit choice, so they skip the review inbox), unless they duplicate one already
// there. Saved memories then flow into the knowledge graph like any other memory, where the
// engine turns them into entities and facts. The extracted text is deleted once processed.

export const MAX_BYTES = 10 * 1024 * 1024;
const MAX_CHARS = 240_000; // 8 windows; longer documents are cut, and the import says so
const WINDOW_CHARS = 30_000;
const MIN_CONFIDENCE = () => Number(process.env.FLASHMEMORY_EXTRACT_MIN_CONFIDENCE ?? 0.6);
const DUPLICATE_SIMILARITY = 0.9; // cosine; as in capture
const MAX_ATTEMPTS = 3;

type Format = "pdf" | "docx" | "doc" | "txt" | "md";

/** The format from the file's first bytes, checked against its extension. */
export function detectFormat(filename: string, buf: Buffer): Format {
  const ext = filename.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  const magic = buf.subarray(0, 8);
  if (magic.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  if (magic[0] === 0x50 && magic[1] === 0x4b && magic[2] === 0x03 && magic[3] === 0x04) {
    if (ext === "docx") return "docx";
    throw new BadRequestException("Only .docx is supported among zip-based files (not .xlsx, .pptx, .odt or .zip)");
  }
  if (magic.equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
    if (ext === "doc") return "doc";
    throw new BadRequestException("Only .doc is supported among old Office files (not .xls or .ppt)");
  }
  if (ext === "txt" || ext === "md" || ext === "markdown" || ext === "text" || ext === "") {
    if (buf.includes(0)) throw new BadRequestException("This does not look like a text file");
    return ext === "md" || ext === "markdown" ? "md" : "txt";
  }
  throw new BadRequestException("Unsupported file: upload a PDF, Word (.docx or .doc), text (.txt) or Markdown (.md) file");
}

/** Plain text of a document. Pages and paragraphs stay separated by blank lines. */
export async function extractText(format: Format, buf: Buffer): Promise<string> {
  let text: string;
  if (format === "pdf") {
    const { extractText: pdfText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(new Uint8Array(buf)).catch(() => {
      throw new BadRequestException("Could not read this PDF (damaged or password-protected?)");
    });
    const { text: pages } = await pdfText(pdf, { mergePages: false });
    text = (pages as string[]).join("\n\n");
  } else if (format === "docx" || format === "doc") {
    const doc = await new WordExtractor().extract(buf).catch(() => {
      throw new BadRequestException("Could not read this Word document (damaged or password-protected?)");
    });
    text = [doc.getBody(), doc.getFootnotes(), doc.getEndnotes()].filter((t) => t?.trim()).join("\n\n");
  } else {
    text = buf.toString("utf8").replace(/^﻿/, "");
  }
  // Normalize whitespace but keep paragraph breaks: they are where windows are cut.
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Windows of at most WINDOW_CHARS, cut at a paragraph (else line, else word) break. */
export function windowsOf(text: string): string[] {
  const out: string[] = [];
  for (let start = 0; start < text.length; ) {
    let end = Math.min(text.length, start + WINDOW_CHARS);
    if (end < text.length) {
      const floor = start + WINDOW_CHARS * 0.5;
      const para = text.lastIndexOf("\n\n", end);
      const line = text.lastIndexOf("\n", end);
      const word = text.lastIndexOf(" ", end);
      end = para > floor ? para : line > floor ? line : word > floor ? word : end;
    }
    out.push(text.slice(start, end).trim());
    start = end;
  }
  return out.filter(Boolean);
}

export const UploadInput = Where.extend({
  filename: z.string().trim().min(1).max(255),
  scope: z.enum(["personal", "organization", "workspace", "project"]).optional(),
  applies_to: z.enum(["everywhere", "this_workspace", "this_project"]).optional(),
});

/** Stores an uploaded document's text and queues it for memory extraction. */
export async function upload(ctx: Ctx, query: unknown, body: unknown) {
  if (!extractionEnabled()) throw new HttpException("Document import needs an LLM: the server has no OPENROUTER_API_KEY", 503);
  const a = normalizeWhere(UploadInput.parse(query));
  if (!Buffer.isBuffer(body) || body.length === 0) throw new BadRequestException("Send the file as the request body (Content-Type: application/octet-stream)");
  if (body.length > MAX_BYTES) throw new HttpException(`File is larger than ${MAX_BYTES / 1024 / 1024} MB`, 413);
  const filename = a.filename.replace(/[\\/]/g, "_");
  const format = detectFormat(filename, body);
  let text = redact(stripPrivate(await extractText(format, body))).text;
  if (text.length < 20) throw new BadRequestException(format === "pdf" ? "No text found in this PDF (a scanned PDF needs OCR first)" : "No text found in this file");
  const truncated = text.length > MAX_CHARS;
  if (truncated) text = text.slice(0, MAX_CHARS);
  const windows = windowsOf(text).length;
  return withUser(ctx, async (c) => {
    // Personal imports apply everywhere unless a workspace is named: a document is not tied to a repo.
    const { space, context } = await targetSpace(c, ctx, { ...a, kind: "note" });
    const { rows } = await c.query(
      `INSERT INTO document_imports (organization_id, user_id, space_id, context, filename, format, bytes, chars, truncated, content, windows)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id, created_at`,
      [ctx.orgId, ctx.userId, space.id, context, filename, format, body.length, text.length, truncated, text, windows]
    );
    await audit(c, ctx, "document.upload", rows[0].id, { space: space.id, format, bytes: body.length, chars: text.length, truncated });
    return { id: rows[0].id as string, filename, format, chars: text.length, truncated, windows, space: label(space), status: "pending" };
  });
}

const COLUMNS = `id, space_id, filename, format, bytes, chars, truncated, windows, windows_done, status, error, found, saved, created_at, finished_at`;

/** The caller's own imports, newest first, with where they went. */
export async function list(ctx: Ctx) {
  return withUser(ctx, async (c) => {
    const byId = new Map((await spaces(c, ctx)).map((s) => [s.id, s]));
    const { rows } = await c.query(
      `SELECT ${COLUMNS} FROM document_imports WHERE organization_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 50`,
      [ctx.orgId, ctx.userId]
    );
    return rows.map(({ space_id, ...r }) => ({ ...r, space: byId.has(space_id) ? label(byId.get(space_id)!) : null }));
  });
}

export async function get(ctx: Ctx, id: string) {
  if (!z.uuid().safeParse(id).success) throw new NotFoundException("Import not found");
  return withUser(ctx, async (c) => {
    const { rows } = await c.query(`SELECT ${COLUMNS} FROM document_imports WHERE id = $1 AND organization_id = $2 AND user_id = $3`, [id, ctx.orgId, ctx.userId]);
    if (!rows[0]) throw new NotFoundException("Import not found");
    const space = (await spaces(c, ctx)).find((s) => s.id === rows[0].space_id);
    const memories = await c.query(
      "SELECT id, title, kind FROM memories WHERE source_document = $1 AND status = 'active' ORDER BY created_at",
      [id]
    );
    const { space_id, ...r } = rows[0];
    return { ...r, space: space ? label(space) : null, memories: memories.rows };
  });
}

type Job = { id: string; organization_id: string; user_id: string; space_id: string; context: string | null; filename: string; content: string; windows: number; windows_done: number; attempts: number };

/** Saves one extracted memory into the import's space, unless it duplicates one already there. */
async function saveOne(ctx: Ctx, job: Job, it: Extracted): Promise<boolean> {
  const { title, content } = clean(it.title, it.content);
  const vectors = await embedMemory(title, content);
  return withUser(ctx, async (c) => {
    // The uploader may have lost access since uploading: then nothing is saved.
    const space = (await spaces(c, ctx, true)).find((s) => s.id === job.space_id);
    if (!space) return false;
    const dup = await c.query(
      `SELECT 1 - (embedding <=> $1::vector) AS sim FROM memories
        WHERE space_id = $2 AND status IN ('active', 'pending') ORDER BY embedding <=> $1::vector LIMIT 1`,
      [vectors[0], space.id]
    );
    if (dup.rows[0] && Number(dup.rows[0].sim) >= DUPLICATE_SIMILARITY) return false;
    const { rows } = await c.query(
      `INSERT INTO memories (space_id, title, content, kind, origin, status, source_agent, created_by, embedding, context, source_document)
       VALUES ($1, $2, $3, $4, 'AGENT_INFERRED', 'active', 'document', $5, $6, $7, $8) RETURNING id`,
      [space.id, title, content, it.kind, ctx.userId, vectors[0], job.context, job.id]
    );
    await writeChunks(c, rows[0].id, space.id, vectors);
    await recordMemory(c, rows[0].id);
    await audit(c, ctx, "memory.import", rows[0].id, { space: space.id, document: job.id, confidence: it.confidence });
    return true;
  });
}

/** Processes one window of one due import. False when there is nothing to do or the LLM budget says wait. */
export async function runOnce(): Promise<boolean> {
  if (!mayCall()) return false;
  const claim = await pool.query(
    // next_attempt_at doubles as the lease: a worker that died mid-window frees its job after 10 minutes.
    `UPDATE document_imports SET status = 'processing', attempts = attempts + 1, next_attempt_at = now() + interval '10 minutes'
      WHERE id = (SELECT id FROM document_imports
                   WHERE (status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at < now()))
                      OR (status = 'processing' AND next_attempt_at < now())
                   ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id, organization_id, user_id, space_id, context, filename, content, windows, windows_done, attempts`
  );
  const job: Job | undefined = claim.rows[0];
  if (!job) return false;
  try {
    const member = await pool.query("SELECT role FROM organization_members WHERE organization_id = $1 AND user_id = $2", [job.organization_id, job.user_id]);
    if (!member.rows[0] || job.content === null) {
      await pool.query("UPDATE document_imports SET status = 'failed', error = 'The uploader is no longer a member', content = NULL, finished_at = now() WHERE id = $1", [job.id]);
      return true;
    }
    const ctx: Ctx = { userId: job.user_id, orgId: job.organization_id, role: member.rows[0].role };
    const windows = windowsOf(job.content);
    const i = job.windows_done;
    const items = i < windows.length ? (await extractFromDocument(job.filename, i + 1, windows.length, windows[i])).filter((x) => x.confidence >= MIN_CONFIDENCE()) : [];
    let saved = 0;
    for (const it of items) if (await saveOne(ctx, job, it)) saved++;
    const done = i + 1 >= windows.length;
    await pool.query(
      `UPDATE document_imports SET windows_done = $2, found = found + $3, saved = saved + $4, attempts = 0, error = NULL, next_attempt_at = NULL,
         status = $5, content = CASE WHEN $5 = 'done' THEN NULL ELSE content END, finished_at = CASE WHEN $5 = 'done' THEN now() END
       WHERE id = $1`,
      [job.id, i + 1, items.length, saved, done ? "done" : "pending"]
    );
    if (done)
      await pool.query("INSERT INTO audit_logs (organization_id, user_id, action, target_id, detail) VALUES ($1, $2, 'document.extract', $3, $4)", [
        job.organization_id,
        job.user_id,
        job.id,
        JSON.stringify({ model: extractionModel(), windows: windows.length }),
      ]);
  } catch (e) {
    if (e instanceof RateLimited) {
      pauseCalls(e.retryAfterMs);
      console.warn(`documents: ${e.message}; extraction paused`);
      await pool.query(
        `UPDATE document_imports SET status = 'pending', attempts = attempts - 1, error = $2, next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1`,
        [job.id, e.message, e.retryAfterMs / 1000]
      );
      return false;
    }
    const failed = job.attempts >= MAX_ATTEMPTS;
    console.error(`documents: import ${job.id} attempt ${job.attempts} failed:`, (e as Error).message);
    // Memories already saved from earlier windows stay; the text is not kept after giving up.
    await pool.query(
      `UPDATE document_imports SET status = $2, error = $3, next_attempt_at = now() + make_interval(mins => $4),
         content = CASE WHEN $2 = 'failed' THEN NULL ELSE content END, finished_at = CASE WHEN $2 = 'failed' THEN now() END
       WHERE id = $1`,
      [job.id, failed ? "failed" : "pending", String((e as Error).message).slice(0, 500), 2 * job.attempts]
    );
  }
  return true;
}

let timer: NodeJS.Timeout | undefined;

/** Polls for queued imports in this process. Several instances are safe: claims use SKIP LOCKED. */
export function startDocumentWorker() {
  if (!extractionEnabled()) return;
  const tick = async () => {
    try {
      while (await runOnce()) {}
    } catch (e) {
      console.error("document worker:", e);
    }
    timer = setTimeout(tick, 3_000);
  };
  timer = setTimeout(tick, 2_000);
  timer.unref();
}
export const stopDocumentWorker = () => clearTimeout(timer);
