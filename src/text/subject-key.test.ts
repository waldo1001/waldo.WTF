import { describe, expect, it } from "vitest";
import { MIN_SUBJECT_KEY_LENGTH, subjectKey } from "./subject-key.js";

describe("subjectKey", () => {
  it("strips stacked reply/forward prefixes in several languages, case-insensitive", () => {
    expect(subjectKey("RE: Fwd: AW: Quarterly planning review")).toBe(
      "quarterly planning review",
    );
    expect(subjectKey("Antw: WG: TR: Quarterly planning review")).toBe(
      "quarterly planning review",
    );
    expect(subjectKey("re:fw:Quarterly planning review")).toBe(
      "quarterly planning review",
    );
    expect(subjectKey("Doorst: SV: VS: RV: Antwoord: Quarterly planning review")).toBe(
      "quarterly planning review",
    );
  });

  it("strips [n] reply counters on a prefix", () => {
    expect(subjectKey("RE[2]: RE [3] : Quarterly planning review")).toBe(
      "quarterly planning review",
    );
  });

  it("treats the original and the reply subject as the same key", () => {
    expect(subjectKey("Urgent - reminder invoice batch")).toBe(
      subjectKey("Re: Urgent - reminder invoice batch"),
    );
  });

  it("strips leading [EXTERNAL] / [EXT] tags but keeps other bracket tags", () => {
    expect(subjectKey("[EXTERNAL] RE: Quarterly planning review")).toBe(
      "quarterly planning review",
    );
    expect(subjectKey("RE: [EXT] Quarterly planning review")).toBe(
      "quarterly planning review",
    );
    expect(subjectKey("[Wiki] Someone mentioned you in Policy")).toBe(
      "[wiki] someone mentioned you in policy",
    );
  });

  it("does not strip a word that only starts like a prefix", () => {
    expect(subjectKey("Review of the quarterly plan")).toBe(
      "review of the quarterly plan",
    );
    expect(subjectKey("Trends in planning")).toBe("trends in planning");
  });

  it("collapses whitespace and applies NFKC", () => {
    expect(subjectKey("  RE:   Quarterly\t planning  review  ")).toBe(
      "quarterly planning review",
    );
    expect(subjectKey("Ｑuarterly planning")).toBe("quarterly planning");
  });

  it("returns undefined for empty, missing and too-short keys", () => {
    expect(subjectKey(undefined)).toBeUndefined();
    expect(subjectKey("")).toBeUndefined();
    expect(subjectKey("RE: FW:")).toBeUndefined();
    expect(subjectKey("RE: hello")).toBeUndefined();
    expect("x".repeat(MIN_SUBJECT_KEY_LENGTH - 1).length).toBe(5);
    expect(subjectKey("x".repeat(MIN_SUBJECT_KEY_LENGTH))).toBe("xxxxxx");
  });

  it("only strips prefixes at the start, never mid-subject", () => {
    expect(subjectKey("Minutes re: budget planning")).toBe("minutes re: budget planning");
  });

  it("handles multi-digit counters and a tag glued to the subject", () => {
    expect(subjectKey("RE[12]: Quarterly planning review")).toBe("quarterly planning review");
    expect(subjectKey("[EXT]Quarterly planning review")).toBe("quarterly planning review");
    expect(subjectKey("Quarterly [EXT] planning review")).toBe("quarterly [ext] planning review");
  });
});
