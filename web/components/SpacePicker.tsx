"use client";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

/** A dropdown of memory spaces that switches the page's `space` parameter as soon as it changes. */
export function SpacePicker({
  options,
  value,
  allLabel,
}: {
  options: { id: string; label: string; hint: string }[];
  value: string;
  /** Shown first, for "every space"; omit when the page needs one space. */
  allLabel?: string;
}) {
  const router = useRouter();
  const path = usePathname();
  const params = useSearchParams();
  return (
    <label className="picker">
      Showing
      <select
        value={value}
        onChange={(e) => {
          const next = new URLSearchParams(params);
          for (const k of ["space", "workspace", "page", "q", "type"]) next.delete(k);
          if (e.target.value) next.set("space", e.target.value);
          router.push(`${path}${next.size ? `?${next}` : ""}`);
        }}
      >
        {allLabel && <option value="">{allLabel}</option>}
        {options.map((o) => (
          <option key={o.id} value={o.id} title={o.hint}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
