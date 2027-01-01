import { describe, expect, it } from "vitest";
import { type ChangeFacts, reviewPlan } from "./review-plan.js";

const change = (patch: Partial<ChangeFacts> = {}): ChangeFacts => ({
  files: 1,
  added: 3,
  removed: 1,
  paths: ["src/header.ts"],
  deleted: 0,
  binary: 0,
  sensitive: [],
  ...patch,
});
const passed = { ok: true };

describe("reviewPlan", () => {
  it("skips a small change the tests passed", () => {
    expect(reviewPlan("auto", change(), passed)).toEqual({
      review: false,
      note: "Review skipped: 4 lines in 1 file, tests passed",
    });
    const edge = change({ files: 3, added: 15, removed: 5, paths: ["a.ts", "b.ts", "c.ts"] });
    expect(reviewPlan("auto", edge, passed).review).toBe(false);
  });

  it("reviews a change past the size limits", () => {
    expect(reviewPlan("auto", change({ added: 20, removed: 1 }), passed)).toEqual({
      review: true,
      note: "Reviewed: 21 lines in 1 file",
    });
    const wide = change({ files: 4, paths: ["a.ts", "b.ts", "c.ts", "d.ts"] });
    expect(reviewPlan("auto", wide, passed).review).toBe(true);
  });

  it("reviews a change with no tests, and sends failing tests back without a review", () => {
    expect(reviewPlan("auto", change(), undefined).note).toBe(
      "Reviewed: no tests are set to check it",
    );
    expect(reviewPlan("auto", change({ added: 300 }), { ok: false })).toEqual({
      review: false,
      note: "Review skipped: the tests failed, so it went back with their output",
    });
    // A risky path is still reviewed, failing tests or not.
    expect(reviewPlan("auto", change({ paths: ["auth.ts"] }), { ok: false }).review).toBe(true);
  });

  it("always reviews risky paths, deletes, files that aren't text and flagged files", () => {
    for (const path of ["src/auth/login.ts", "api/payments.ts", "db/migrations/001.sql"]) {
      expect(reviewPlan("auto", change({ paths: [path] }), passed)).toEqual({
        review: true,
        note: `Reviewed: it touches ${path}`,
      });
    }
    expect(reviewPlan("auto", change({ deleted: 1 }), passed).note).toBe(
      "Reviewed: it deletes 1 file",
    );
    expect(reviewPlan("auto", change({ binary: 1 }), passed).review).toBe(true);
    expect(
      reviewPlan("auto", change({ paths: ["package.json"], sensitive: ["package.json"] }), passed)
        .note,
    ).toBe("Reviewed: it touches package.json");
  });

  it("skips documentation up to its own limit, with or without tests", () => {
    const docs = change({
      files: 2,
      added: 150,
      removed: 30,
      paths: ["README.md", "docs/setup.md"],
    });
    expect(reviewPlan("auto", docs, undefined)).toEqual({
      review: false,
      note: "Review skipped: only documentation changed, 180 lines in 2 files",
    });
    expect(reviewPlan("auto", change({ ...docs, added: 250 }), undefined).review).toBe(true);
    // A docs folder with code in it isn't documentation only.
    expect(
      reviewPlan("auto", change({ paths: ["README.md", "src/a.ts"], files: 2 }), undefined).review,
    ).toBe(true);
  });

  it("follows the project's setting over the size", () => {
    expect(reviewPlan("always", change(), passed)).toEqual({
      review: true,
      note: "Reviewed: this project reviews every change",
    });
    expect(reviewPlan("none", change({ added: 900 }), undefined)).toEqual({
      review: false,
      note: "Not reviewed: this project is set to no review",
    });
  });
});
