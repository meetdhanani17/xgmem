// Where a memory lives, in plain words. The API labels spaces "personal", "organization" and
// "workspace:<name>" (older servers: "project:<name>"); the dashboard shows who can see it instead.
export type Space = { id: string; space: string; kind?: string; name?: string | null };

export function spaceName(label: string) {
  if (label === "personal") return "Private";
  if (label === "organization") return "Everyone";
  const i = label.indexOf(":");
  return i >= 0 ? label.slice(i + 1) : label;
}

export const spaceHint = (label: string) =>
  label === "personal" ? "Only you" : label === "organization" ? "Everyone in the organization" : "Members of this workspace";

/** Memory kinds offered when writing. Older engineering kinds (convention, gotcha) still display. */
export const KINDS = ["note", "fact", "decision", "preference", "person", "task"];
export const kindsWith = (current?: string) => (current && !KINDS.includes(current) ? [...KINDS, current] : KINDS);
