import { changePassword, createOrg, deleteOrg, renameOrg } from "@/app/actions";
import { Form } from "@/components/Form";
import { getMe, isAdmin } from "@/lib/api";

export default async function SettingsPage() {
  const me = await getMe();
  return (
    <>
      <h1>Settings</h1>

      <div className="card">
        <h2>Change password</h2>
        <Form action={changePassword}>
          <div className="row">
            <label className="grow">
              Current password
              <input name="current" type="password" autoComplete="current-password" required />
            </label>
            <label className="grow">
              New password
              <input name="next" type="password" minLength={10} autoComplete="new-password" required />
            </label>
            <label className="grow">
              Repeat new password
              <input name="confirm" type="password" minLength={10} autoComplete="new-password" required />
            </label>
            <button type="submit">Change</button>
          </div>
        </Form>
      </div>

      {isAdmin(me) && (
        <div className="card">
          <h2>Organization name</h2>
          <Form action={renameOrg}>
            <div className="row">
              <label className="grow">
                Name
                <input name="name" defaultValue={me.organization} maxLength={200} required />
              </label>
              <button type="submit" className="secondary">Rename</button>
            </div>
          </Form>
        </div>
      )}

      <div className="card">
        <h2>New organization</h2>
        <p className="muted small">Creates a separate organization with you as its owner, and switches to it.</p>
        <Form action={createOrg}>
          <div className="row">
            <label className="grow">
              Name
              <input name="name" maxLength={200} required />
            </label>
            <button type="submit" className="secondary">Create</button>
          </div>
        </Form>
      </div>

      {me.role === "owner" && (
        <div className="card danger-zone">
          <h2>Delete organization</h2>
          <p className="muted small">
            Deletes {me.organization} with every workspace, member link, token and memory in it. This cannot be undone.
          </p>
          <Form action={deleteOrg} confirm={`Delete ${me.organization} and everything in it permanently?`}>
            <div className="row">
              <label className="grow">
                Type <strong>{me.organization}</strong> to confirm
                <input name="confirm" required autoComplete="off" />
              </label>
              <button type="submit" className="danger">Delete organization</button>
            </div>
          </Form>
        </div>
      )}
    </>
  );
}
