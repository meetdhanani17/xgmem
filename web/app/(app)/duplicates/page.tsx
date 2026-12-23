import Link from "next/link";
import { keepDuplicates, mergeDuplicates } from "@/app/actions";
import { Form } from "@/components/Form";
import { api } from "@/lib/api";
import { spaceHint, spaceName } from "@/lib/spaces";

type Copy = { id: string; title: string; content: string; kind: string; origin: string; created_at: string };
type Group = { space: string; similarity: number; keep: string; memories: Copy[] };

export default async function DuplicatesPage() {
  const { groups } = await api<{ groups: Group[] }>("/v1/memories/duplicates");
  return (
    <>
      <p>
        <Link href="/memories">← Memories</Link>
      </p>
      <h1>Duplicates</h1>
      <p className="muted">
        Memories that look like the same thing saved more than once. Merging keeps the one you choose and takes the others out of search. They are not deleted, and
        you can restore them later.
      </p>
      {groups.length === 0 && <div className="card muted">No duplicates found.</div>}
      {groups.map((g) => {
        const form = `merge-${g.keep}`;
        return (
          <div className="card" key={g.memories.map((m) => m.id).join()}>
            <div className="row small" style={{ gap: 6, marginBottom: 8 }}>
              <span className="tag blue" title={spaceHint(g.space)}>
                {spaceName(g.space)}
              </span>
              <span className="muted">
                {g.memories.length} memories, {Math.round(g.similarity * 100)}% similar
              </span>
            </div>
            <fieldset className="dups">
              <legend className="small muted">Which one to keep?</legend>
              {g.memories.map((m) => (
                <label key={m.id} className="dup">
                  <input type="radio" name="keep" value={m.id} defaultChecked={m.id === g.keep} form={form} />
                  <span>
                    <strong>{m.title}</strong>{" "}
                    <span className="small muted">
                      {new Date(m.created_at).toLocaleDateString()} · {m.kind} · {m.origin.toLowerCase().replace("_", " ")}
                    </span>
                    <span className="body">{m.content}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <div className="row">
              <Form action={mergeDuplicates} className="inline" id={form}>
                {g.memories.map((m) => (
                  <input key={m.id} type="hidden" name="id" value={m.id} />
                ))}
                <button type="submit">Merge</button>
              </Form>
              <Form action={keepDuplicates} className="inline">
                {g.memories.map((m) => (
                  <input key={m.id} type="hidden" name="id" value={m.id} />
                ))}
                <button type="submit" className="secondary">Keep all</button>
              </Form>
            </div>
          </div>
        );
      })}
    </>
  );
}
