import { describe, expect, it } from "vitest";
import type { Message } from "../../store/types.js";
import { MAX_RECIPIENTS_PER_LIST, projectIdentity } from "./identity-projection.js";

const base: Message = {
  id: "m",
  source: "outlook",
  account: "a@example.test",
  nativeId: "m",
  sentAt: new Date(0),
  importedAt: new Date(0),
};

const addr = (i: number) => ({ email: `user${i}@example.test` });

describe("projectIdentity", () => {
  it("returns no keys for a row without any identity data", () => {
    expect(projectIdentity(base)).toStrictEqual({});
  });

  it("identity-projection caps each list at 50 and sets recipientsTruncated", () => {
    expect(MAX_RECIPIENTS_PER_LIST).toBe(50);
    const to = Array.from({ length: 51 }, (_, i) => addr(i));
    const out = projectIdentity({
      ...base,
      recipients: { to, cc: [addr(900)], bcc: [] },
    });
    expect(out.toRecipients).toHaveLength(50);
    expect(out.toRecipients?.[49]).toEqual(addr(49));
    expect(out.ccRecipients).toEqual([addr(900)]);
    expect(out.recipientsTruncated).toBe(true);
  });

  it("does not flag truncation at exactly 50 entries", () => {
    const to = Array.from({ length: 50 }, (_, i) => addr(i));
    const out = projectIdentity({ ...base, recipients: { to, cc: [], bcc: [] } });
    expect(out.toRecipients).toHaveLength(50);
    expect("recipientsTruncated" in out).toBe(false);
  });

  it("caps cc and bcc too", () => {
    const many = Array.from({ length: 60 }, (_, i) => addr(i));
    const out = projectIdentity({ ...base, recipients: { to: [], cc: many, bcc: many } });
    expect(out.ccRecipients).toHaveLength(50);
    expect(out.bccRecipients).toHaveLength(50);
    expect(out.recipientsTruncated).toBe(true);
  });

  it("identity-projection omits name when empty, omits bccRecipients when empty, emits [] for known-empty to/cc", () => {
    const out = projectIdentity({
      ...base,
      recipients: {
        to: [],
        cc: [],
        bcc: [],
      },
    });
    expect(out).toStrictEqual({ toRecipients: [], ccRecipients: [] });
    const named = projectIdentity({
      ...base,
      recipients: { to: [{ name: "", email: "x@example.test" }], cc: [], bcc: [] },
    });
    expect(named.toRecipients).toStrictEqual([{ email: "x@example.test" }]);
    const unnamed = projectIdentity({
      ...base,
      recipients: { to: [{ email: "y@example.test" }], cc: [], bcc: [] },
    });
    expect(unnamed.toRecipients).toStrictEqual([{ email: "y@example.test" }]);
  });

  it("projects byOwner true and false, and omits it when unknown", () => {
    expect(projectIdentity({ ...base, byOwner: true })).toStrictEqual({ byOwner: true });
    expect(projectIdentity({ ...base, byOwner: false })).toStrictEqual({ byOwner: false });
  });

  it("projects senderId and senderType for Teams rows", () => {
    expect(
      projectIdentity({ ...base, source: "teams", senderId: "id-1", senderType: "user" }),
    ).toStrictEqual({ senderId: "id-1", senderType: "user" });
    expect(projectIdentity({ ...base, source: "teams", senderType: "system" })).toStrictEqual({
      senderType: "system",
    });
  });
});
