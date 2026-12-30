import { useStore } from "../hooks";
import { isActive } from "../store";
import { VendorDot, vendorName } from "./ui";

/** Which agents are running and what each is doing. The 3D view draws the same data. */
export function LiveAgents() {
  const agents = useStore((s) => s.agents);
  const active = Object.values(agents).filter(isActive);
  return (
    <section aria-label="Live agents" className="space-y-2">
      <h2 className="px-3 text-xs font-semibold tracking-wide text-zinc-500 dark:text-zinc-400 uppercase">
        {active.length} agent{active.length === 1 ? "" : "s"} running
      </h2>
      <ul className="space-y-1">
        {active.map((agent) => (
          <li
            key={agent.agentId}
            className="flex items-center gap-2 rounded-lg px-3 py-1.5 text-sm"
          >
            <VendorDot vendor={agent.vendor} />
            <span className="font-medium">{vendorName[agent.vendor]}</span>
            <span className="text-zinc-500 dark:text-zinc-400">{agent.role}</span>
            <span className="ml-auto min-w-0 truncate text-zinc-500 dark:text-zinc-400">
              {agent.label}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
