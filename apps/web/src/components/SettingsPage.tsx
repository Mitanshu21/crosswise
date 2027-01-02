import type { Features } from "../api";
import { AiSettings } from "./AiSettings";
import { AtOnce } from "./AtOnce";
import { CommandRulesPanel } from "./CommandRulesPanel";
import { NotesPanel } from "./NotesPanel";
import { NotificationsPanel } from "./NotificationsPanel";
import { QueueControls } from "./ProjectTasks";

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
      <NotesPanel />
      {features?.projects && <CommandRulesPanel projects={features.projects} active={active} />}
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        Crosswise sends no telemetry, analytics or crash reports. It connects only to the AIs,
        GitHub and Tailscale you set up, and to your browser's push service for notifications you
        turn on; the README's No telemetry section lists each one.
      </p>
    </div>
  );
}
