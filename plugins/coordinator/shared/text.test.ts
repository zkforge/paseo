import { describe, expect, it } from "vitest";
import { firstParagraph } from "./text.js";

describe("firstParagraph", () => {
  it("skips headings and code and flattens the first prose paragraph", () => {
    expect(
      firstParagraph("## Cycle 1\n\n```sh\nnpm test\n```\n\nRewrote the\nhero copy.\n\nMore."),
    ).toBe("Rewrote the hero copy.");
  });

  it("keeps prose that shares a block with a heading", () => {
    expect(firstParagraph("# Result\nAll 12 tests pass.")).toBe("All 12 tests pass.");
  });

  it("truncates long text and returns null when there is no prose", () => {
    expect(firstParagraph("a".repeat(20), 10)).toBe(`${"a".repeat(9)}…`);
    expect(firstParagraph("## Only a heading")).toBeNull();
    expect(firstParagraph(undefined)).toBeNull();
  });
});
