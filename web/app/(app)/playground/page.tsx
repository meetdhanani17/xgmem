import { Playground } from "@/components/Playground";
import { api } from "@/lib/api";
import { pickable, type Space } from "@/lib/spaces";

type Options = { free: { available: boolean; model: string | null; perHour: number }; defaults: Record<string, string> };

export default async function PlaygroundPage() {
  const [options, spaces] = await Promise.all([api<Options>("/v1/playground/options"), api<Space[]>("/v1/spaces")]);
  const places = pickable(spaces, (s) => (s.memories ?? 0) > 0).map((o) => ({ ...o, value: spaces.find((s) => s.id === o.id)!.space }));
  return (
    <>
      <h1>Playground</h1>
      <p className="muted">
        Ask questions about your memories with the AI model of your choice. For each question FlashMemory finds the memories and facts that match and gives
        them to the model, which answers and cites them.
      </p>
      <Playground options={options} places={places} />
    </>
  );
}
