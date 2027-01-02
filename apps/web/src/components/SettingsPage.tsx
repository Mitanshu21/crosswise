import type { Features } from "../api";
import { AiSettings } from "./AiSettings";
import { AtOnce } from "./AtOnce";
import { CommandRulesPanel } from "./CommandRulesPanel";
import { NotesPanel } from "./NotesPanel";
import { NotificationsPanel } from "./NotificationsPanel";
import { QueueControls } from "./ProjectTasks";
import { StoragePanel } from "./StoragePanel";

/** Your AIs, notifications, the notes, the queue's switch, and the commands allowed for good. */
export function SettingsPage({
  features,
  active,
}: {
  features: Features | undefined;
  /** False while another page shows; it stays mounted so unsaved notes survive a look away. */
  active: boolean;
}) {
  return (
    <div className="mx-auto max-w-3xl space-y-10 px-4 py-6 md:px-8">
      <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
      <AiSettings />
      {features?.push && <NotificationsPanel active={active} />}
      {features?.queue && (
        <section aria-label="Queue" className="space-y-3">
          <h2 className="text-sm font-medium">Coding queue</h2>
          <div className="max-w-sm">
            <QueueControls />
          </div>
          <h3 className="pt-2 text-sm font-medium">Tasks at once</h3>
          <AtOnce />
        </section>
      )}
      {features?.queue && <StoragePanel active={active} />}
      <NotesPanel />
      {features?.projects && <CommandRulesPanel projects={features.projects} active={active} />}
    </div>
  );
}
