import { Fragment, type ReactNode } from "react";

const FENCE = /^\s*(`{3,}|~{3,})/;
const HEADING = /^#{1,6}\s+(.*?)\s*#*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;

/** `code` and **bold** inside a line; everything else stays as written. */
function inline(text: string): ReactNode[] {
  // Code first, so ** inside it stays as written.
  return text
    .split(/(`[^`\n]+`|\*\*(?=\S)(?:`[^`\n]+`|[^`]){1,1000}?(?<=\S)\*\*)/)
    .map((part, i) => {
      const key = `${i}`;
      if (i % 2 === 0) return <Fragment key={key}>{part}</Fragment>;
      if (part.startsWith("**")) return <strong key={key}>{inline(part.slice(2, -2))}</strong>;
      return (
        <code
          key={key}
          className="rounded bg-zinc-100 px-1 py-0.5 font-mono text-[0.875em] dark:bg-zinc-800"
        >
          {part.slice(1, -1)}
        </code>
      );
    });
}

/**
 * The Markdown models commonly write: headings, lists, code and bold. It builds elements, never
 * HTML, and leaves links as text, so an answer can't hide where one goes or load anything.
 */
export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const key = i;
    const line = lines[i] as string;
    const fence = FENCE.exec(line)?.[1];
    const heading = HEADING.exec(line);
    const item = ITEM.exec(line);
    if (!line.trim()) {
      i++;
    } else if (fence) {
      const code: string[] = [];
      for (i++; i < lines.length && !(lines[i] as string).trim().startsWith(fence); i++)
        code.push(lines[i] as string);
      i++;
      blocks.push(
        <pre
          key={key}
          className="overflow-x-auto rounded-lg bg-zinc-100 p-3 font-mono text-[13px] leading-5 [overflow-wrap:normal] dark:bg-zinc-950"
        >
          <code>{code.join("\n")}</code>
        </pre>,
      );
    } else if (heading) {
      i++;
      blocks.push(
        <h3 key={key} className="font-semibold">
          {inline(heading[1] as string)}
        </h3>,
      );
    } else if (item) {
      const rows: ReactNode[] = [];
      for (let row = ITEM.exec(lines[i] ?? ""); row; row = ITEM.exec(lines[i] ?? "")) {
        const [, indent = "", mark = "", first = ""] = row;
        const at = i++;
        // A line under an item, indented and not one itself, goes on with it.
        const rest: string[] = [first];
        while (
          /^\s+\S/.test(lines[i] ?? "") &&
          !ITEM.test(lines[i] ?? "") &&
          !FENCE.test(lines[i] ?? "")
        )
          rest.push((lines[i++] as string).trim());
        rows.push(
          <li
            key={at}
            className="flex gap-2"
            style={{ paddingLeft: `${Math.min(Math.floor(indent.length / 2), 4)}em` }}
          >
            <span aria-hidden className="shrink-0 text-zinc-500 tabular-nums dark:text-zinc-400">
              {/\d/.test(mark) ? mark : "•"}
            </span>
            <span className="min-w-0 whitespace-pre-wrap">{inline(rest.join("\n"))}</span>
          </li>,
        );
        // Blank lines between items don't end the list.
        let next = i;
        while (next < lines.length && !(lines[next] as string).trim()) next++;
        if (ITEM.test(lines[next] ?? "")) i = next;
      }
      blocks.push(
        <ul key={key} className="space-y-1">
          {rows}
        </ul>,
      );
    } else {
      const words: string[] = [];
      do words.push(lines[i++] as string);
      while (
        lines[i]?.trim() &&
        ![FENCE, HEADING, ITEM].some((pattern) => pattern.test(lines[i] as string))
      );
      blocks.push(
        <p key={key} className="whitespace-pre-wrap">
          {inline(words.join("\n"))}
        </p>,
      );
    }
  }
  return <div className="space-y-3">{blocks}</div>;
}
