import { describe, expect, it } from "vitest";
import {
  conversationIndexFromRawJson,
  decodeConversationIndex,
} from "./conversation-index.js";
import { syntheticConversationIndex } from "../testing/conversation-index-fixture.js";

// Header bytes built locally so the malformed cases can be cut from them.
const header = (at: Date, guidByte: number): Buffer =>
  Buffer.from(syntheticConversationIndex(at, 0, guidByte), "base64");
const encode = (b: Buffer): string => b.toString("base64");

describe("decodeConversationIndex", () => {
  const root = new Date("2026-01-15T08:30:00Z");

  it("decodes a 22-byte root header: time, guid, depth 0", () => {
    const out = decodeConversationIndex(encode(header(root, 0xab)));
    expect(out).toBeDefined();
    expect(Math.abs(out!.rootTime.getTime() - root.getTime())).toBeLessThan(2000);
    expect(out!.rootTime.getTime() % 1000).toBe(0);
    expect(out!.rootGuid).toBe("ab".repeat(16));
    expect(out!.depth).toBe(0);
  });

  it("decodes a 27-byte reply: same root time, depth 1", () => {
    const reply = Buffer.concat([header(root, 0x11), Buffer.alloc(5, 0x07)]);
    const out = decodeConversationIndex(encode(reply));
    expect(Math.abs(out!.rootTime.getTime() - root.getTime())).toBeLessThan(2000);
    expect(out!.rootGuid).toBe("11".repeat(16));
    expect(out!.depth).toBe(1);
  });

  it("returns undefined for malformed input", () => {
    expect(decodeConversationIndex(undefined)).toBeUndefined();
    expect(decodeConversationIndex("")).toBeUndefined();
    expect(decodeConversationIndex("AQ==")).toBeUndefined();
    expect(decodeConversationIndex("not base64 at all!!")).toBeUndefined();
    const odd = Buffer.concat([header(root, 1), Buffer.alloc(3)]);
    expect(decodeConversationIndex(encode(odd))).toBeUndefined();
    // 17 bytes: (17 - 22) % 5 is -0, so only the explicit length check rejects it
    expect(decodeConversationIndex(encode(header(root, 1).subarray(0, 17)))).toBeUndefined();
    // junk before valid base64 must not be skipped
    expect(decodeConversationIndex("!!" + encode(header(root, 1)))).toBeUndefined();
    expect(decodeConversationIndex(encode(header(root, 1)) + "!!")).toBeUndefined();
    const zeroTime = Buffer.alloc(22);
    expect(decodeConversationIndex(encode(zeroTime))).toBeUndefined();
  });
});

describe("conversationIndexFromRawJson", () => {
  it("returns the string field when present", () => {
    expect(conversationIndexFromRawJson(JSON.stringify({ conversationIndex: "AQID" }))).toBe("AQID");
  });

  it("returns undefined for missing, non-string, non-JSON and null-JSON input", () => {
    expect(conversationIndexFromRawJson(undefined)).toBeUndefined();
    expect(conversationIndexFromRawJson(null)).toBeUndefined();
    expect(conversationIndexFromRawJson("not json")).toBeUndefined();
    expect(conversationIndexFromRawJson("null")).toBeUndefined();
    expect(conversationIndexFromRawJson(JSON.stringify({ conversationIndex: 5 }))).toBeUndefined();
    expect(conversationIndexFromRawJson(JSON.stringify({ id: "x" }))).toBeUndefined();
  });
});
