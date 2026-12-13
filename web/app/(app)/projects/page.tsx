import { redirect } from "next/navigation";

// Projects are now called workspaces; old links keep working.
export default function ProjectsRedirect() {
  redirect("/workspaces");
}
