// Secret removal, applied to everything before it is stored or sent to an LLM: explicit saves,
// updates, captured transcripts and extracted memories. Errs toward over-redacting.
// ponytail: regex rules for common credential shapes; add an entropy scanner if leaks slip through.
const RULES: [string, RegExp][] = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ["aws-access-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/g],
  ["slack-token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ["openrouter-key", /\bsk-or-[A-Za-z0-9_-]{20,}/g],
  ["openai-key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g],
  ["stripe-key", /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["flashmemory-token", /\b(?:fm|xg)[msicaor]_[A-Za-z0-9_-]{20,}/g], // FlashMemory tokens, and xg… ones from before the rename
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  ["bearer-token", /(?<=\bBearer\s+)[A-Za-z0-9._~+/-]{20,}=*/g],
  ["url-credentials", /(?<=:\/\/[^\s:/@]+:)[^\s@/]+(?=@)/g],
  [
    "secret-value",
    /(?<=\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|token)["']?\s*[:=]\s*["']?)[^\s"'`,;)]{8,}/gi,
  ],
];

export function redact(text: string): { text: string; found: Record<string, number> } {
  const found: Record<string, number> = {};
  let out = text;
  for (const [name, re] of RULES)
    out = out.replace(re, (m) => {
      if (m.startsWith("[REDACTED:")) return m;
      found[name] = (found[name] ?? 0) + 1;
      return `[REDACTED:${name}]`;
    });
  return { text: out, found };
}

/** Anything the user wrapped in <private>…</private> is never stored. */
export const stripPrivate = (t: string) => t.replace(/<private>[\s\S]*?(?:<\/private>|$)/gi, "[private]");
