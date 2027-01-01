import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef } from "react";
import { streamOutput } from "../api";

const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;

/** Exit line in the terminal's own dim style. */
const exitLine = (code: number | null, signal: string | null) =>
  `\r\n${dim(signal ? `[stopped by ${signal}]` : `[exited with code ${code}]`)}\r\n`;

/**
 * One process's live output in a real terminal, so colours and progress bars look as they would
 * in a shell. Loaded only when the terminal view opens. Nothing typed here reaches the process.
 */
export default function XTerm({ processId }: { processId: string }) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const term = new Terminal({
      convertEol: true,
      disableStdin: true,
      cursorBlink: false,
      cursorInactiveStyle: "none",
      scrollback: 10_000,
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: 13,
      lineHeight: 1.25,
      theme: { background: "#09090b", foreground: "#e4e4e7", cursor: "#09090b" },
      // Links in output come from whatever the command printed, so they open nothing.
      linkHandler: { activate: () => {} },
    });
    // Tab moves focus on through the page, as it would anywhere else; nothing is typed here.
    term.attachCustomKeyEventHandler((event) => event.key !== "Tab");
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    let frame = 0;
    const resize = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => fit.fit());
    });
    resize.observe(element);
    fit.fit();
    const stop = streamOutput(processId, {
      onData: (data, initial, gap) => {
        if (initial) term.reset();
        if (gap)
          term.write(
            initial
              ? `${dim("[earlier output not kept]")}\r\n`
              : `\r\n${dim("[output skipped to catch up]")}\r\n`,
          );
        term.write(data);
      },
      onExit: (process) => term.write(exitLine(process.exitCode, process.signal)),
      onLost: () => term.write(`\r\n${dim("[connection lost, trying again]")}\r\n`),
    });
    return () => {
      stop();
      cancelAnimationFrame(frame);
      resize.disconnect();
      term.dispose();
    };
  }, [processId]);

  return <div ref={host} className="h-full min-h-64 w-full" />;
}
