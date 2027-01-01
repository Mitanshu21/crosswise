// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";

afterEach(cleanup);
const draw = (text: string) => render(<Markdown text={text} />).container;

describe("Markdown", () => {
  it("draws bold, code, headings, lists and code blocks", () => {
    const box = draw(
      "## Done\nIt runs at **http://localhost:5299/** as `p3`.\n\n- **First:** `a`\n  goes on\n\n- second\n\n3. third\n\n```js\nconst a = `**x**`;\n\n- b\n```\nAfter",
    );
    expect(box.querySelector("h3")?.textContent).toBe("Done");
    expect(box.querySelector("p strong")?.textContent).toBe("http://localhost:5299/");
    expect(box.querySelector("p code")?.textContent).toBe("p3");
    expect([...box.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "•First: a\ngoes on",
      "•second",
      "3.third",
    ]);
    expect(box.querySelector("pre")?.textContent).toBe("const a = `**x**`;\n\n- b");
    expect(box.lastElementChild?.lastElementChild?.textContent).toBe("After");
  });

  it("leaves plain text, sums, links and HTML as written", () => {
    for (const text of [
      "2 ** 3 and a * b\nnext line",
      "** not bold **",
      "[here](https://example.com) <img src=x onerror=alert(1)>",
      "one ` tick and **half",
    ])
      expect(draw(text).textContent).toBe(text);
    expect(document.querySelector("img, a")).toBeNull();
    expect(draw("`a ** b ** c`").querySelector("strong")).toBeNull();
  });

  it("handles an unclosed code block and a long run of marks", () => {
    expect(draw("```\nstill code").querySelector("pre")?.textContent).toBe("still code");
    const started = Date.now();
    draw("**a".repeat(20_000));
    draw("**a ".repeat(20_000));
    draw("`".repeat(20_001));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
