import { describe, expect, it } from "vitest";
import {
  FolderIdCache,
  isFullPayload,
  mailStateFrom,
} from "./outlook-mail-state.js";
import { FakeGraphClient } from "../testing/fake-graph-client.js";
import type { GraphMessage } from "../sources/graph.js";

const g = (extra: Record<string, unknown>): GraphMessage =>
  ({ id: "g", ...extra }) as unknown as GraphMessage;

describe("isFullPayload", () => {
  it("is true iff receivedDateTime is a string", () => {
    expect(isFullPayload(g({ receivedDateTime: "2026-04-01T09:00:00Z" }))).toBe(true);
    expect(isFullPayload(g({ parentFolderId: "f", isRead: true }))).toBe(false);
    expect(isFullPayload(g({ receivedDateTime: null }))).toBe(false);
  });
});

describe("mailStateFrom", () => {
  it("maps the four state fields when present and valid", () => {
    expect(
      mailStateFrom(
        g({
          isRead: false,
          flag: { flagStatus: "complete" },
          importance: "low",
          categories: ["Red category", "Blue category"],
        }),
      ),
    ).toEqual({
      isRead: false,
      flagStatus: "complete",
      importance: "low",
      categories: ["Red category", "Blue category"],
    });
  });

  it("omits keys the payload does not carry (unknown stays unknown)", () => {
    expect(mailStateFrom(g({ isRead: true }))).toEqual({ isRead: true });
    expect(mailStateFrom(g({ importance: "normal", flag: { flagStatus: "notFlagged" } }))).toEqual({
      importance: "normal",
      flagStatus: "notFlagged",
    });
    expect(mailStateFrom(g({}))).toEqual({});
  });

  it("drops values outside the documented enums or of the wrong type", () => {
    expect(
      mailStateFrom(
        g({
          isRead: "yes",
          flag: { flagStatus: "maybe" },
          importance: "urgent",
          categories: ["ok", 3],
        }),
      ),
    ).toEqual({});
    expect(mailStateFrom(g({ flag: null, categories: "x" }))).toEqual({});
  });

  it("keeps an empty categories array (known none)", () => {
    expect(mailStateFrom(g({ categories: [] }))).toEqual({ categories: [] });
  });
});

describe("FolderIdCache", () => {
  const graph = () =>
    new FakeGraphClient({
      steps: [],
      wellKnownFolders: {
        inbox: "f-in",
        sentitems: "f-sent",
        deleteditems: "f-del",
        junkemail: "f-junk",
        // no archive folder in this mailbox
      },
    });

  it("maps well-known folder ids to locations and anything else to otherFolder", async () => {
    const cache = new FolderIdCache();
    const gr = graph();
    const loc = (id: string) => cache.locationOf("a@example.test", id, gr, "tok");
    expect(await loc("f-in")).toBe("inbox");
    expect(await loc("f-sent")).toBe("sentItems");
    expect(await loc("f-del")).toBe("deletedItems");
    expect(await loc("f-junk")).toBe("junk");
    expect(await loc("f-custom")).toBe("otherFolder");
  });

  it("maps the archive folder when the mailbox has one", async () => {
    const cache = new FolderIdCache();
    const gr = new FakeGraphClient({ steps: [], wellKnownFolders: { archive: "f-arch" } });
    expect(await cache.locationOf("a@example.test", "f-arch", gr, "tok")).toBe("archive");
  });

  it("resolves the folder ids once per account, a missing folder included", async () => {
    const cache = new FolderIdCache();
    const gr = graph();
    await cache.locationOf("a@example.test", "f-custom", gr, "tok");
    await cache.locationOf("a@example.test", "f-del", gr, "tok");
    expect(gr.lookups).toHaveLength(5);
    await cache.locationOf("b@example.test", "f-del", gr, "tok");
    expect(gr.lookups).toHaveLength(10);
  });

  it("does not cache a failed resolution", async () => {
    const cache = new FolderIdCache();
    const boom = new FakeGraphClient({ steps: [], wellKnownFolders: { inbox: new Error("x") } });
    await expect(cache.locationOf("a@example.test", "f", boom, "tok")).rejects.toThrow("x");
    const gr = graph();
    expect(await cache.locationOf("a@example.test", "f-del", gr, "tok")).toBe("deletedItems");
  });
});
