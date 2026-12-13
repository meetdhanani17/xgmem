import { HttpException } from "@nestjs/common";
import { ZodError } from "zod";

/** One mapping for REST and MCP. Unknown errors are logged and never shown to the caller. */
export function toHttp(e: any): [number, string] {
  if (e instanceof HttpException) return [e.getStatus(), e.message];
  if (e instanceof ZodError) return [400, e.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")];
  // body-parser: too large, malformed JSON, unsupported charset. Its messages are safe to show.
  if (typeof e?.type === "string" && e.type.startsWith("entity.") && e.status >= 400 && e.status < 500)
    return [e.status, e.type === "entity.too.large" ? "Request body too large" : e.message];
  if (e?.code === "23505") return [409, "Already exists"];
  if (e?.code === "23503") return [400, "The user or project is not part of this organization"];
  console.error(e);
  return [500, "Internal error"];
}
