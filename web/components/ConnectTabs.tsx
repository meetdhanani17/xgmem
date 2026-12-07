"use client";
import { useState } from "react";
import { Copy } from "@/components/Form";
import type { Guide } from "@/lib/setupPrompt";

/** One tab per agent or app, each with its own setup prompt or steps. */
export function ConnectTabs({ guides }: { guides: Guide[] }) {
  const [active, setActive] = useState(guides[0].id);
  const g = guides.find((x) => x.id === active) ?? guides[0];
  return (
    <div>
      <div className="tabs" role="tablist" aria-label="Agent or app">
        {guides.map((x) => (
          <button
            key={x.id}
            type="button"
            role="tab"
            id={`tab-${x.id}`}
            aria-selected={x.id === g.id}
            aria-controls="connect-panel"
            className={x.id === g.id ? "tab on" : "tab"}
            onClick={() => setActive(x.id)}
          >
            {x.name}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="connect-panel" aria-labelledby={`tab-${g.id}`} className="tab-panel">
        <p className="muted">{g.intro}</p>
        {g.steps && (
          <ol className="steps">
            {g.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        )}
        {g.blocks.map((b) => (
          <Copy key={`${g.id}-${b.label}`} label={b.label} value={b.value} />
        ))}
      </div>
    </div>
  );
}
