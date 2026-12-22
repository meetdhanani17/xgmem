import { env } from "./env";

export type DocumentImport = {
  id: string;
  filename: string;
  format: string;
  bytes: number;
  chars: number;
  truncated: boolean;
  windows: number;
  windows_done: number;
  status: "pending" | "processing" | "done" | "failed";
  error: string | null;
  found: number;
  saved: number;
  space: string | null;
  created_at: string;
  finished_at: string | null;
};

export const running = (d: DocumentImport) => d.status === "pending" || d.status === "processing";

/** "Reading part 2 of 5", "Done", "Failed: ..." */
export function progress(d: DocumentImport) {
  if (d.status === "done") return "Done";
  if (d.status === "failed") return `Failed${d.error ? `: ${d.error}` : ""}`;
  if (d.windows_done === 0 && d.status === "pending") return "Waiting";
  return d.windows > 1 ? `Reading part ${Math.min(d.windows_done + 1, d.windows)} of ${d.windows}` : "Reading";
}

export const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** Largest file the dashboard accepts, in MB. Vercel functions take request bodies up to 4.5 MB, so
 * the default is 4; a dashboard hosted elsewhere can raise it to the API's 10 with FLASHMEMORY_UPLOAD_MAX_MB. */
export const uploadMaxMb = () => Math.min(10, Math.max(1, Number(env("UPLOAD_MAX_MB")) || 4));
