/** A dashboard setting, by its name without prefix: FLASHMEMORY_<name>, or XGMEM_<name> from before the
 * rename to FlashMemory (so existing Vercel settings keep working). */
export const env = (name: string): string | undefined => process.env[`FLASHMEMORY_${name}`] ?? process.env[`XGMEM_${name}`];
