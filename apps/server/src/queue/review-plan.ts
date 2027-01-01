/**
 * Whether a finished attempt gets an AI review. In the default, Auto, a small change that the
 * tests checked, or a documentation change, skips it; anything larger, riskier or unchecked is
 * reviewed. Every decision comes with the reason shown on the task.
 */

/** Lines changed, added and removed, at most for a code change to skip the review. */
export const SMALL_LINES = 20;
/** Files changed at most for a code change to skip the review. */
export const SMALL_FILES = 3;
/** Lines changed at most for a documentation-only change to skip the review. */
export const DOC_LINES = 200;

const DOCS = [
  /\.(md|mdx|markdown|rst|adoc)$/i,
  /(^|\/)docs?\//i,
  /(^|\/)(LICENSE|CHANGELOG|AUTHORS)[^/]*$/i,
];

/** Paths whose changes always get a review: who gets in, money, data, and what runs or installs. */
const RISKY =
  /(auth|login|logout|session|password|passwd|secret|token|credential|crypt|permission|acl|payment|billing|checkout|invoice|stripe|migrat|schema|security)/i;

export interface ChangeFacts {
  files: number;
  added: number;
  removed: number;
  paths: readonly string[];
  /** Files the change deletes. */
  deleted: number;
  /** Files git can't count lines in, such as images. */
  binary: number;
  /** Paths already flagged for a closer look: CI, secrets files, dependency lists. */
  sensitive: readonly string[];
}

export type ReviewMode = "auto" | "always" | "none";

export interface ReviewPlan {
  review: boolean;
  /** Why, in a few words, as the task shows it. */
  note: string;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function reviewPlan(
  mode: ReviewMode,
  change: ChangeFacts,
  tests: { ok: boolean } | undefined,
): ReviewPlan {
  if (mode === "none")
    return { review: false, note: "Not reviewed: this project is set to no review" };
  if (mode === "always")
    return { review: true, note: "Reviewed: this project reviews every change" };

  const lines = change.added + change.removed;
  const size = `${count(lines, "line")} in ${count(change.files, "file")}`;
  const flagged = change.sensitive[0] ?? change.paths.find((path) => RISKY.test(path));
  if (flagged) return { review: true, note: `Reviewed: it touches ${flagged}` };
  if (change.deleted > 0)
    return { review: true, note: `Reviewed: it deletes ${count(change.deleted, "file")}` };
  if (change.binary > 0)
    return { review: true, note: "Reviewed: it changes a file that isn't text" };
  // The list of paths stops at 200, so a longer change is never taken for docs only.
  const docsOnly =
    change.paths.length === change.files &&
    change.paths.every((path) => DOCS.some((pattern) => pattern.test(path)));
  if (docsOnly && lines <= DOC_LINES) {
    return { review: false, note: `Review skipped: only documentation changed, ${size}` };
  }
  // A review of a change that fails its tests adds little: it goes back with their output.
  if (tests && !tests.ok) {
    return {
      review: false,
      note: "Review skipped: the tests failed, so it went back with their output",
    };
  }
  if (!tests) return { review: true, note: "Reviewed: no tests are set to check it" };
  if (lines <= SMALL_LINES && change.files <= SMALL_FILES) {
    return { review: false, note: `Review skipped: ${size}, tests passed` };
  }
  return { review: true, note: `Reviewed: ${size}` };
}
