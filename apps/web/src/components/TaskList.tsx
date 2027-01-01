import { useStore } from "../hooks";
import { folderName } from "../routes";
import { relativeTime, StatusBadge, taskTitle, VendorDot } from "./ui";

export function TaskList({
  selected,
  onSelect,
}: {
  selected: string | undefined;
  onSelect: (id: string) => void;
}) {
  const tasks = useStore((s) => s.tasks);
  if (tasks.length === 0) {
    return (
      <p className="px-3 py-6 text-sm text-zinc-500 dark:text-zinc-400">
        No tasks yet. Start one below.
      </p>
    );
  }
  return (
    <ul className="space-y-1">
      {tasks.map((task) => (
        <li key={task.id}>
          <button
            type="button"
            onClick={() => onSelect(task.id)}
            aria-current={task.id === selected ? "true" : undefined}
            className={`w-full rounded-xl px-3 py-2.5 text-left transition-colors ${
              task.id === selected
                ? "bg-zinc-200/70 dark:bg-zinc-800"
                : "hover:bg-zinc-100 dark:hover:bg-zinc-900"
            }`}
          >
            <span className="line-clamp-2 text-sm font-medium [overflow-wrap:anywhere]">
              {taskTitle(task)}
            </span>
            <span className="mt-1.5 flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
              <StatusBadge status={task.status} />
              <VendorDot vendor={task.doer} />
              {task.project && <span className="min-w-0 truncate">{folderName(task.project)}</span>}
              <span className="ml-auto">{relativeTime(task.updatedAt)}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
