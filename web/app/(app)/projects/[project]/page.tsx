import { redirect } from "next/navigation";

// Projects are now called workspaces; old links keep working.
export default async function ProjectRedirect({ params }: { params: Promise<{ project: string }> }) {
  redirect(`/workspaces/${encodeURIComponent((await params).project)}`);
}
