"use client";
import Link from "next/link";
import { Fragment, useEffect, useRef, useState } from "react";
import { type PlaygroundAnswer, playgroundAsk, playgroundModels } from "@/app/actions";
import { humanize, statusLabel } from "@/lib/knowledge";
import { loadSecret, removeSecret, saveSecret, secureStorageAvailable } from "@/lib/secureStore";
import { spaceName } from "@/lib/spaces";

type Provider = "free" | "anthropic" | "openai" | "gemini";
const PROVIDERS: { id: Provider; label: string; keyHint: string; keyUrl: string }[] = [
  { id: "anthropic", label: "Claude", keyHint: "sk-ant-…", keyUrl: "https://console.anthropic.com/settings/keys" },
  { id: "openai", label: "ChatGPT", keyHint: "sk-…", keyUrl: "https://platform.openai.com/api-keys" },
  { id: "gemini", label: "Gemini", keyHint: "AIza…", keyUrl: "https://aistudio.google.com/apikey" },
];
type Turn = { role: "user"; content: string } | { role: "assistant"; content: string; result?: PlaygroundAnswer; error?: string };
type Place = { id: string; label: string; hint: string; value: string };
type Options = { free: { available: boolean; model: string | null; perHour: number }; defaults: Record<string, string> };

const slot = (p: Provider) => `playground.${p}`;

/** "[1]" and "[2]" in an answer become links to the memories they cite. */
function Answer({ text, sources }: { text: string; sources: PlaygroundAnswer["sources"] }) {
  const parts = text.split(/(\[\d+\])/g);
  return (
    <div className="pg-answer">
      {parts.map((p, i) => {
        const n = /^\[(\d+)\]$/.exec(p)?.[1];
        const src = n ? sources.find((s) => s.n === Number(n)) : undefined;
        return src ? (
          <Link key={i} href={`/memories/${src.id}`} className="pg-cite" title={src.title}>
            {p}
          </Link>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        );
      })}
    </div>
  );
}

export function Playground({ options, places }: { options: Options; places: Place[] }) {
  const [provider, setProvider] = useState<Provider>(options.free.available ? "free" : "anthropic");
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [remember, setRemember] = useState<Record<string, boolean>>({});
  const [models, setModels] = useState<Record<string, { id: string; name: string }[]>>({});
  const [model, setModel] = useState<Record<string, string>>({ anthropic: options.defaults.anthropic ?? "" });
  const [place, setPlace] = useState("all");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);

  // Keys remembered on this device, encrypted (lib/secureStore); never sent anywhere until a question is asked.
  const [canRemember, setCanRemember] = useState(false);
  useEffect(() => {
    if (!secureStorageAvailable()) return;
    setCanRemember(true);
    void (async () => {
      const k: Record<string, string> = {};
      const r: Record<string, boolean> = {};
      for (const p of PROVIDERS) {
        // Versions before encryption kept the key in plain text: encrypt it and drop the plain copy.
        const legacy = localStorage.getItem(`xgmem.playground.key.${p.id}`);
        if (legacy) {
          await saveSecret(slot(p.id), legacy);
          localStorage.removeItem(`xgmem.playground.key.${p.id}`);
        }
        const v = await loadSecret(slot(p.id));
        if (v) {
          k[p.id] = v;
          r[p.id] = true;
        }
      }
      setKeys((old) => ({ ...k, ...old }));
      setRemember(r);
    })();
  }, []);
  useEffect(() => {
    // Braces: newer browsers return a promise from scrollIntoView, which React would take for a cleanup.
    end.current?.scrollIntoView({ block: "end", behavior: "smooth" });
  }, [turns, busy]);

  const info = PROVIDERS.find((p) => p.id === provider);
  const key = keys[provider] ?? "";
  const setKey = (v: string) => {
    setKeys((k) => ({ ...k, [provider]: v }));
    if (remember[provider]) void (v ? saveSecret(slot(provider), v) : Promise.resolve(removeSecret(slot(provider))));
  };
  const toggleRemember = (on: boolean) => {
    setRemember((r) => ({ ...r, [provider]: on }));
    if (on && key) void saveSecret(slot(provider), key);
    if (!on) removeSecret(slot(provider));
  };

  async function loadModels() {
    setNote(null);
    const r = await playgroundModels(provider, key || undefined);
    if (!r.ok) return setNote(r.error);
    setModels((m) => ({ ...m, [provider]: r.data }));
    if (!r.data.some((m) => m.id === model[provider]) && r.data[0]) setModel((m) => ({ ...m, [provider]: r.data[0].id }));
    if (!r.data.length) setNote("No chat models found for this key.");
  }

  async function send() {
    const q = draft.trim();
    if (!q || busy) return;
    if (provider !== "free" && !key) return setNote(`Enter your ${info?.label} API key first.`);
    if (provider !== "free" && !model[provider]) return setNote("Choose a model first (Load models).");
    setNote(null);
    const history = [...turns, { role: "user" as const, content: q }];
    setTurns(history);
    setDraft("");
    setBusy(true);
    const ws = place.startsWith("workspace:") ? place.slice("workspace:".length) : undefined;
    const r = await playgroundAsk({
      provider,
      model: provider === "free" ? undefined : model[provider],
      apiKey: provider === "free" ? undefined : key,
      scope: ws ? "workspace" : place,
      workspace: ws,
      messages: history.filter((t) => !(t.role === "assistant" && t.error)).map((t) => ({ role: t.role, content: t.content })).slice(-10),
    });
    setTurns((t) => [...t, r.ok ? { role: "assistant", content: r.data.answer, result: r.data } : { role: "assistant", content: "", error: r.error }]);
    setBusy(false);
  }

  return (
    <div className="pg">
      <div className="card">
        <div className="seg pg-providers" role="tablist" aria-label="Model">
          {options.free.available && (
            <button type="button" role="tab" aria-selected={provider === "free"} className={provider === "free" ? "on" : ""} onClick={() => setProvider("free")}>
              Free model
            </button>
          )}
          {PROVIDERS.map((p) => (
            <button key={p.id} type="button" role="tab" aria-selected={provider === p.id} className={provider === p.id ? "on" : ""} onClick={() => setProvider(p.id)}>
              {p.label}
            </button>
          ))}
        </div>

        {provider === "free" ? (
          <p className="small muted" style={{ marginTop: 12 }}>
            No API key needed: this uses the server&apos;s free model (<code>{options.free.model}</code>), up to {options.free.perHour} questions an hour.
            Free models are slower and less accurate, and their providers may log what is sent to them, including the memories used to answer.
          </p>
        ) : (
          <div className="stack" style={{ marginTop: 12 }}>
            <div className="row">
              <label className="grow">
                {info?.label} API key
                <input type="password" autoComplete="off" spellCheck={false} placeholder={info?.keyHint} value={key} onChange={(e) => setKey(e.target.value.trim())} />
              </label>
              <label>
                Model
                {models[provider]?.length ? (
                  <select value={model[provider] ?? ""} onChange={(e) => setModel((m) => ({ ...m, [provider]: e.target.value }))}>
                    {models[provider].map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input value={model[provider] ?? ""} placeholder="Load models →" onChange={(e) => setModel((m) => ({ ...m, [provider]: e.target.value.trim() }))} />
                )}
              </label>
              <button type="button" className="secondary" onClick={loadModels} disabled={!key}>
                Load models
              </button>
            </div>
            <div className="between small">
              <label title="Encrypted on this device with a key that never leaves the browser; removed when you sign out">
                <input type="checkbox" checked={!!remember[provider]} disabled={!canRemember} onChange={(e) => toggleRemember(e.target.checked)} />
                Remember this key on this device (encrypted{canRemember ? "" : ": needs HTTPS"})
              </label>
              <a href={info?.keyUrl} target="_blank" rel="noreferrer">
                Get a {info?.label} API key
              </a>
            </div>
            <p className="small muted">
              The key is sent with each question to your FlashMemory server, which passes it to {info?.label} for that request. It is never stored on the server.
              Usage is billed to your {info?.label} account.
            </p>
          </div>
        )}
      </div>

      <div className="card pg-chat">
        <div className="between">
          <label className="picker">
            Search in
            <select value={place} onChange={(e) => setPlace(e.target.value)}>
              <option value="all">All my memories</option>
              {places.map((p) => (
                <option key={p.id} value={p.value} title={p.hint}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          {turns.length > 0 && (
            <button type="button" className="link" onClick={() => setTurns([])}>
              New chat
            </button>
          )}
        </div>

        <div className="pg-turns">
          {turns.length === 0 && (
            <p className="muted pg-empty">Ask something your memories should know, for example “Who approves posts for Globex?” or “What did we decide about pricing?”</p>
          )}
          {turns.map((t, i) =>
            t.role === "user" ? (
              <div key={i} className="pg-turn user">
                {t.content}
              </div>
            ) : (
              <div key={i} className="pg-turn assistant">
                {t.error ? (
                  <p className="msg error" style={{ margin: 0 }}>
                    {t.error}
                  </p>
                ) : (
                  <>
                    <Answer text={t.content} sources={t.result!.sources} />
                    <div className="small muted pg-meta">
                      {t.result!.model} · found in {t.result!.timing.searchMs} ms · answered in {(t.result!.timing.modelMs / 1000).toFixed(1)} s
                    </div>
                    {(t.result!.sources.length > 0 || t.result!.facts.length > 0) && (
                      <details className="pg-sources">
                        <summary>
                          {t.result!.sources.length} memor{t.result!.sources.length === 1 ? "y" : "ies"}
                          {t.result!.facts.length ? ` and ${t.result!.facts.length} fact${t.result!.facts.length === 1 ? "" : "s"}` : ""} given to the model
                        </summary>
                        <ol>
                          {t.result!.sources.map((s) => (
                            <li key={s.id} value={s.n}>
                              <Link href={`/memories/${s.id}`}>{s.title}</Link> <span className="tag">{spaceName(s.space)}</span>
                            </li>
                          ))}
                        </ol>
                        {t.result!.facts.length > 0 && (
                          <ul className="pg-facts">
                            {t.result!.facts.map((f, j) => (
                              <li key={j}>
                                <Link href={`/knowledge/${f.spaceId}/${f.entityId}`}>{f.entity}</Link> · {humanize(f.predicate)}: {f.value}{" "}
                                <span className={`tag ${statusLabel[f.status]?.tone ?? ""}`}>{statusLabel[f.status]?.text ?? f.status.toLowerCase()}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </details>
                    )}
                  </>
                )}
              </div>
            )
          )}
          {busy && <div className="pg-turn assistant muted">Searching your memories and asking the model…</div>}
          <div ref={end} />
        </div>

        {note && <p className="msg error">{note}</p>}
        <div className="pg-compose">
          <textarea
            value={draft}
            placeholder="Ask about your memories…  (Enter to send, Shift+Enter for a new line)"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            maxLength={8000}
            rows={2}
          />
          <button type="button" onClick={() => void send()} disabled={busy || !draft.trim()}>
            Send
          </button>
        </div>
      </div>
    </div>
  );
}
