// Where a memory lives, in plain words. The API labels spaces "personal", "organization" and
// "workspace:<name>" (older servers: "project:<name>"); the dashboard shows who can see it instead.
export type Space = { id: string; space: string; kind?: string; name?: string | null; memories?: number };

export function spaceName(label: string) {
  if (label === "personal") return "Private";
  if (label === "organization") return "Everyone";
  const i = label.indexOf(":");
  return i >= 0 ? label.slice(i + 1) : label;
}

export const spaceHint = (label: string) =>
  label === "personal" ? "Only you" : label === "organization" ? "Everyone in the organization" : "Members of this workspace";

export const isWorkspace = (s: Space) => s.kind === "workspace" || s.space.startsWith("workspace:") || s.space.startsWith("project:");

/** Spaces worth offering in a picker: every workspace, and Private / Everyone only once they hold
 * something (or are the one being shown). Workspaces first, by name. */
export function pickable(spaces: Space[], has: (s: Space) => boolean, current?: string) {
  const ws = spaces.filter(isWorkspace).sort((a, b) => spaceName(a.space).localeCompare(spaceName(b.space)));
  const own = spaces.filter((s) => !isWorkspace(s) && (has(s) || s.id === current));
  return [...ws, ...own].map((s) => ({ id: s.id, label: spaceName(s.space), hint: spaceHint(s.space) }));
}

/** Memory kinds offered when writing. Older engineering kinds (convention, gotcha) still display. */
export const KINDS = ["note", "fact", "decision", "preference", "person", "task"];
export const kindsWith = (current?: string) => (current && !KINDS.includes(current) ? [...KINDS, current] : KINDS);
