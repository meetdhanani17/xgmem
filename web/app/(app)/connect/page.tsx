import Link from "next/link";
import { ConnectTabs } from "@/components/ConnectTabs";
import { publicApiUrl } from "@/lib/api";
import { connectGuides } from "@/lib/setupPrompt";

export default function ConnectPage() {
  return (
    <>
      <h1>Connect an agent</h1>
      <div className="card">
        <p className="muted">
          Pick the tool you use and paste its setup prompt into the agent, opened in your project. It connects FlashMemory (you sign in once
          in the browser, no token to copy), adds rules that make the agent search memory before each task and save what it learns, and
          saves the project's first memories. Paste it once per project; it's safe to paste again.
        </p>
        <p className="muted">
          For memory loaded at session start and automatic capture of every session in Claude Code, Codex or Cursor, create an{" "}
          <Link href="/tokens">API token</Link> instead: it comes with a prompt that installs the plugin or hooks.
        </p>
        <ConnectTabs guides={connectGuides({ server: publicApiUrl() })} />
      </div>
    </>
  );
}
