import { describe, expect, it } from "vitest";
import type { Message } from "../../store/types.js";
import {
  MAX_BODY_CHARS,
  NEW_PART_FIELDS_DESCRIPTION,
  TRUNCATION_SENTINEL,
  plainText,
  projectBody,
  projectNewPart,
  snippetOf,
} from "./body-projection.js";

const mk = (overrides: Partial<Message> = {}): Message => ({
  id: "teams:a@example.test:1",
  source: "teams",
  account: "a@example.test",
  nativeId: "native-1",
  sentAt: new Date("2026-04-13T10:00:00Z"),
  importedAt: new Date("2026-04-13T10:05:00Z"),
  ...overrides,
});

describe("projectBody", () => {
  it("returns nothing when the message has no body", () => {
    const result = projectBody(mk({ body: undefined }), 400_000);
    expect(result).toEqual({ consumed: 0 });
    expect(result).not.toHaveProperty("body");
    expect(result).not.toHaveProperty("bodyTruncated");
  });

  it("returns the full body when it fits within cap and budget", () => {
    const body = "hello world";
    const result = projectBody(mk({ body }), 400_000);
    expect(result.body).toBe(body);
    expect(result.consumed).toBe(body.length);
    expect(result).not.toHaveProperty("bodyTruncated");
  });

  it("truncates a body longer than MAX_BODY_CHARS and marks bodyTruncated", () => {
    const body = "x".repeat(MAX_BODY_CHARS + 500);
    const result = projectBody(mk({ body }), 400_000);
    expect(result.bodyTruncated).toBe(true);
    expect(result.consumed).toBe(MAX_BODY_CHARS);
    expect(result.body).toBeDefined();
    expect(result.body!.endsWith(TRUNCATION_SENTINEL)).toBe(true);
    expect(result.body!.length).toBe(MAX_BODY_CHARS + TRUNCATION_SENTINEL.length);
    expect(result.body!.startsWith("x".repeat(100))).toBe(true);
  });

  it("returns nothing when the budget is already exhausted", () => {
    const result = projectBody(mk({ body: "hello" }), 0);
    expect(result).toEqual({ consumed: 0 });
    expect(result).not.toHaveProperty("body");
  });

  it("returns nothing when the budget cannot fit the full body", () => {
    const body = "a".repeat(1000);
    const result = projectBody(mk({ body }), 500);
    expect(result).toEqual({ consumed: 0 });
    expect(result).not.toHaveProperty("body");
  });
});

describe("plainText / snippetOf (Jarvis C)", () => {
  it("prefers the stored body", () => {
    expect(plainText(mk({ body: "stored", bodyHtml: "<p>html</p>" }))).toBe("stored");
  });

  it("falls back to the Teams converter for a Teams row without body", () => {
    const rawJson = JSON.stringify({
      body: { contentType: "html", content: '<p>x</p><img src="y">' },
    });
    expect(plainText(mk({ bodyHtml: '<p>x</p><img src="y">', rawJson }))).toBe("x\n[image]");
  });

  it("falls back to htmlToText for non-Teams rows or an unusable payload", () => {
    expect(plainText(mk({ source: "outlook", bodyHtml: "<p>mail</p>" }))).toBe("mail");
    expect(plainText(mk({ bodyHtml: "<p>teams</p>", rawJson: "{oops" }))).toBe("teams");
    expect(plainText(mk({ bodyHtml: "<p>teams</p>", rawJson: "{}" }))).toBe("teams");
  });

  it("returns undefined when there is neither body nor bodyHtml", () => {
    expect(plainText(mk())).toBeUndefined();
    expect(snippetOf(mk())).toBeUndefined();
  });

  it("projectBody uses the fallback text", () => {
    expect(projectBody(mk({ bodyHtml: "<p>hi</p>" }), 400_000)).toEqual({ body: "hi", consumed: 2 });
  });

  it("snippetOf cuts the plain text at 280 characters and never returns html", () => {
    expect(snippetOf(mk({ body: "y".repeat(300) }))).toBe("y".repeat(280));
    expect(snippetOf(mk({ bodyHtml: "<p>short</p>" }))).toBe("short");
  });
});

describe("plainText source routing (mutation kills)", () => {
  const rawJson = JSON.stringify({ body: { contentType: "html", content: '<p>x</p><img src="y">' } });
  it("teams-channel rows use the Teams converter", () => {
    expect(plainText(mk({ source: "teams-channel", bodyHtml: '<p>x</p><img src="y">', rawJson }))).toBe("x\n[image]");
  });
  it("non-Teams rows never use the Teams converter, even with a Teams-shaped payload", () => {
    expect(plainText(mk({ source: "outlook", bodyHtml: '<p>x</p><img src="y">', rawJson }))).toBe("x");
  });
});


describe("projectNewPart (Jarvis E)", () => {
  const outlook = (o: Partial<Message> = {}): Message =>
    mk({ id: "outlook:a@example.test:1", source: "outlook", ...o });
  const REPLY_HTML =
    '<div>Lorem new.</div><div id="Signature">Sender One</div><div id="divRplyFwdMsg">Quoted.</div>';

  it("is empty and not skipped for non-outlook sources", () => {
    expect(projectNewPart(mk({ body: "teams text" }), 400_000)).toEqual({
      fields: {},
      consumed: 0,
      skipped: false,
    });
  });

  it("is empty and not skipped for an outlook row without any body", () => {
    expect(projectNewPart(outlook(), 400_000)).toEqual({ fields: {}, consumed: 0, skipped: false });
  });

  it("projects newPart, newPartStatus and newPartSignatureStripped, consuming the newPart length", () => {
    const r = projectNewPart(outlook({ body: "Lorem new.\nSender One\nQuoted.", bodyHtml: REPLY_HTML }), 400_000);
    expect(r).toEqual({
      fields: { newPart: "Lorem new.", newPartStatus: "stripped", newPartSignatureStripped: true },
      consumed: "Lorem new.".length,
      skipped: false,
    });
  });

  it("omits newPartSignatureStripped and newPartTruncated when false", () => {
    const r = projectNewPart(outlook({ body: "plain original" }), 400_000);
    expect(r.fields).toEqual({ newPart: "plain original", newPartStatus: "no_quote_found" });
  });

  it("uses plainText (bodyHtml rendered) as the fallback when body is not stored", () => {
    const r = projectNewPart(outlook({ bodyHtml: "<div>Only html.</div>" }), 400_000);
    expect(r.fields).toEqual({ newPart: "Only html.", newPartStatus: "no_quote_found" });
  });

  it("head-truncates above MAX_BODY_CHARS and sets newPartTruncated", () => {
    const long = "y".repeat(MAX_BODY_CHARS + 5);
    const r = projectNewPart(outlook({ body: long }), 400_000);
    expect(r.fields.newPart).toBe("y".repeat(MAX_BODY_CHARS) + TRUNCATION_SENTINEL);
    expect(r.fields.newPartTruncated).toBe(true);
    expect(r.consumed).toBe(MAX_BODY_CHARS);
  });

  it("is skipped when the budget cannot hold the newPart", () => {
    expect(projectNewPart(outlook({ body: "0123456789" }), 9)).toEqual({ fields: {}, consumed: 0, skipped: true });
    expect(projectNewPart(outlook({ body: "x" }), 0)).toEqual({ fields: {}, consumed: 0, skipped: true });
    const long = "y".repeat(MAX_BODY_CHARS + 5);
    expect(projectNewPart(outlook({ body: long }), MAX_BODY_CHARS - 1).skipped).toBe(true);
  });

  it("fits exactly at the budget boundary", () => {
    expect(projectNewPart(outlook({ body: "0123456789" }), 10)).toMatchObject({ consumed: 10, skipped: false });
  });
});

describe("NEW_PART_FIELDS_DESCRIPTION (Jarvis E)", () => {
  it("names the fields, the three statuses and what absence means", () => {
    for (const s of [
      "include_new_part",
      "`newPart`",
      "`newPartStatus`",
      "`newPartTruncated`",
      "`newPartSignatureStripped`",
      "stripped",
      "no_quote_found",
      "undetermined",
      "not computed",
      "Outlook",
    ]) {
      expect(NEW_PART_FIELDS_DESCRIPTION).toContain(s);
    }
  });
});

describe("shared budget rule boundaries (Jarvis E fitText)", () => {
  const outlook = (body: string): Message =>
    mk({ id: "outlook:a@example.test:1", source: "outlook", body });

  it("an empty body is omitted at budget 0 and projected at budget 1", () => {
    expect(projectBody(mk({ body: "" }), 0)).toEqual({ consumed: 0 });
    expect(projectBody(mk({ body: "" }), 1)).toEqual({ body: "", consumed: 0 });
  });

  it("a newPart of exactly MAX_BODY_CHARS is not truncated", () => {
    const r = projectNewPart(outlook("q".repeat(MAX_BODY_CHARS)), 400_000);
    expect(r.fields.newPart).toHaveLength(MAX_BODY_CHARS);
    expect(r.fields).not.toHaveProperty("newPartTruncated");
  });

  it("a long newPart fits when the budget is exactly MAX_BODY_CHARS", () => {
    const r = projectNewPart(outlook("q".repeat(MAX_BODY_CHARS + 1)), MAX_BODY_CHARS);
    expect(r).toMatchObject({ consumed: MAX_BODY_CHARS, skipped: false });
  });

  it("the description ends with the body-unchanged line on its own line", () => {
    expect(NEW_PART_FIELDS_DESCRIPTION.split("\n").at(-1)).toBe(
      "`body` is unchanged: it is always the full plain-text body, quotes included.",
    );
  });
});

describe("snippetOf boundary", () => {
  it("keeps a 280-char text whole and cuts a 281-char text to 280", () => {
    expect(snippetOf(mk({ body: "s".repeat(280) }))).toHaveLength(280);
    expect(snippetOf(mk({ body: "s".repeat(281) }))).toHaveLength(280);
  });
});

describe("truncation sentinel", () => {
  it("is the documented marker appended to head-truncated text", () => {
    expect(TRUNCATION_SENTINEL).toBe("\n\n\u2026 [truncated]");
  });
});
