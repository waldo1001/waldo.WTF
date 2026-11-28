import { describe, expect, it } from "vitest";
import type { Message } from "../../store/types.js";
import {
  MAX_BODY_CHARS,
  TRUNCATION_SENTINEL,
  plainText,
  projectBody,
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

