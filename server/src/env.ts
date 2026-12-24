// Settings were named XGMEM_* before the rename to FlashMemory. Both names work: an old .env or
// docker-compose setup keeps running unchanged. Each setting is copied to the name that is missing,
// in both directions, because knowledge engine builds up to v0.2.0 read XGMEM_KG_*.
// Imported first by every module that reads settings; running it twice is harmless.
const OLD = "XGMEM_";
const NEW = "FLASHMEMORY_";
for (const [k, v] of Object.entries(process.env)) {
  if (v === undefined) continue;
  if (k.startsWith(OLD) && process.env[NEW + k.slice(OLD.length)] === undefined) process.env[NEW + k.slice(OLD.length)] = v;
  if (k.startsWith(NEW) && process.env[OLD + k.slice(NEW.length)] === undefined) process.env[OLD + k.slice(NEW.length)] = v;
}
export {};
