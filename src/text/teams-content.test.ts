import { describe, expect, it } from "vitest";
import {
  parseTeamsPayload,
  teamsAttachments,
  teamsBodyText,
  teamsReactions,
  teamsSystemEvent,
  type TeamsPayload,
} from "./teams-content.js";

// Synthetic payloads only: no real names, ids or content.
const html = (content: string, extra: Partial<TeamsPayload> = {}): TeamsPayload => ({
  body: { contentType: "html", content },
  ...extra,
});

const IMG =
  '<img src="https://graph.microsoft.com/v1.0/chats/c/messages/m/hostedContents/x/$value" alt="image">';

const fileAtt = {
  id: "att-file",
  contentType: "reference",
  name: "Offer.pdf",
  contentUrl: "https://example.test/Offer.pdf",
};

describe("parseTeamsPayload", () => {
  it("parses a JSON object and rejects missing, invalid or non-object input", () => {
    expect(parseTeamsPayload('{"id":"m1"}')).toEqual({ id: "m1" });
    expect(parseTeamsPayload(undefined)).toBeUndefined();
    expect(parseTeamsPayload("not json")).toBeUndefined();
    expect(parseTeamsPayload("[1,2]")).toBeUndefined();
    expect(parseTeamsPayload("null")).toBeUndefined();
    expect(parseTeamsPayload('"text"')).toBeUndefined();
  });
});

describe("teamsBodyText", () => {
  it("renders paragraphs of an html body as plain text", () => {
    expect(teamsBodyText(html("<p>Hello there</p><p>Second line</p>"))).toBe(
      "Hello there\n\nSecond line",
    );
  });

  it("returns text-content bodies unchanged", () => {
    expect(
      teamsBodyText({ body: { contentType: "text", content: "plain <b>as is</b>" } }),
    ).toBe("plain <b>as is</b>");
  });

  it("returns undefined when the payload has no body content", () => {
    expect(teamsBodyText({})).toBeUndefined();
    expect(teamsBodyText({ body: { contentType: "html" } })).toBeUndefined();
  });

  it("renders a hosted-content img as [image]; an image-only body is exactly [image]", () => {
    expect(teamsBodyText(html(`<p>My prompt</p><p>${IMG}</p>`))).toBe(
      "My prompt\n\n[image]",
    );
    expect(teamsBodyText(html(`<p>${IMG}</p>`))).toBe("[image]");
  });

  it("renders an external img as [image]", () => {
    expect(teamsBodyText(html('see <img src="https://example.test/a.png"> here'))).toBe(
      "see [image] here",
    );
  });

  it("renders an inline video as [video] and lists it as kind other", () => {
    const p = html('<div><video src="https://example.test/clip"></video></div>');
    expect(teamsBodyText(p)).toBe("[video]");
    expect(teamsAttachments(p)).toEqual([{ kind: "other" }]);
  });

  it("renders an emoji tag as its alt text and drops an emoji without alt", () => {
    expect(
      teamsBodyText(html('ok <emoji id="smile" alt="🙂" title="Smile"></emoji>!')),
    ).toBe("ok 🙂!");
    expect(teamsBodyText(html('ok<emoji id="x"></emoji>'))).toBe("ok");
  });

  it("resolves <attachment id> to [file: name] for reference attachments", () => {
    expect(
      teamsBodyText(
        html('<p>see file</p><attachment id="att-file"></attachment>', {
          attachments: [fileAtt],
        }),
      ),
    ).toBe("see file\n[file: Offer.pdf]");
  });

  it("renders card, quote, forward, tab, image, unnamed and unknown attachments with their markers", () => {
    const attachments = [
      { id: "a1", contentType: "application/vnd.microsoft.card.adaptive" },
      { id: "a2", contentType: "application/vnd.microsoft.teams.card.o365connector" },
      { id: "a3", contentType: "messageReference" },
      { id: "a4", contentType: "forwardedMessageReference" },
      { id: "a5", contentType: "tabReference", name: "Planner" },
      { id: "a6", contentType: "tabReference" },
      { id: "a7", contentType: "reference" },
      { id: "a8", contentType: "image/png" },
      { id: "a9", contentType: "something/else" },
      { id: "a10" },
    ];
    const tags = attachments
      .map((a) => `<attachment id="${a.id}"></attachment>`)
      .join(" ");
    expect(teamsBodyText(html(tags, { attachments }))).toBe(
      "[card] [card] [quoted message] [forwarded message] [tab: Planner] [tab] [file] [image] [attachment] [attachment]",
    );
  });

  it("appends attachments not referenced in the html on their own line", () => {
    expect(
      teamsBodyText(
        html("<p>card below</p>", {
          attachments: [
            { id: "c1", contentType: "application/vnd.microsoft.card.adaptive" },
            fileAtt,
          ],
        }),
      ),
    ).toBe("card below\n[card]\n[file: Offer.pdf]");
    expect(
      teamsBodyText({
        body: { contentType: "text", content: "text body" },
        attachments: [fileAtt],
      }),
    ).toBe("text body\n[file: Offer.pdf]");
    expect(
      teamsBodyText(html("", { attachments: [fileAtt] })),
    ).toBe("[file: Offer.pdf]");
  });

  it("renders an attachment tag with an unknown id as [attachment]", () => {
    expect(
      teamsBodyText(html('<attachment id="nope"></attachment>', { attachments: [fileAtt] })),
    ).toBe("[attachment]\n[file: Offer.pdf]");
    expect(teamsBodyText(html("<attachment></attachment>"))).toBe("[attachment]");
  });

  it("renders a system event as [system event: <type>] regardless of the html", () => {
    expect(
      teamsBodyText(
        html("<systemEventMessage/>", {
          eventDetail: { "@odata.type": "#microsoft.graph.callEndedEventMessageDetail" },
        }),
      ),
    ).toBe("[system event: callEnded]");
  });

  it("ignores malformed attachment and reaction entries", () => {
    expect(
      teamsBodyText(html("<p>x</p>", { attachments: [null, 3, "s"] as never })),
    ).toBe("x");
  });
});

describe("teamsSystemEvent", () => {
  it("strips the graph prefix and suffix", () => {
    expect(
      teamsSystemEvent({
        eventDetail: { "@odata.type": "#microsoft.graph.membersAddedEventMessageDetail" },
      }),
    ).toBe("membersAdded");
  });

  it("keeps a type that does not follow the pattern, minus what it can strip", () => {
    expect(teamsSystemEvent({ eventDetail: { "@odata.type": "#microsoft.graph.oddOne" } })).toBe(
      "oddOne",
    );
    expect(teamsSystemEvent({ eventDetail: { "@odata.type": "customType" } })).toBe("customType");
  });

  it("returns unknown when eventDetail has no usable type", () => {
    expect(teamsSystemEvent({ eventDetail: {} })).toBe("unknown");
    expect(teamsSystemEvent({ eventDetail: { "@odata.type": "" } })).toBe("unknown");
    expect(teamsSystemEvent({ eventDetail: { "@odata.type": 7 } })).toBe("unknown");
    expect(
      teamsSystemEvent({ eventDetail: { "@odata.type": "#microsoft.graph.EventMessageDetail" } }),
    ).toBe("unknown");
  });

  it("returns undefined for a normal message (no or null eventDetail)", () => {
    expect(teamsSystemEvent({})).toBeUndefined();
    expect(teamsSystemEvent({ eventDetail: null })).toBeUndefined();
    expect(teamsSystemEvent({ eventDetail: "x" as never })).toBeUndefined();
  });
});

describe("teamsAttachments", () => {
  it("lists items in body order (images and referenced attachments), then unreferenced ones", () => {
    const p = html(
      `<p>${IMG}</p><attachment id="att-file"></attachment>`,
      {
        attachments: [
          { id: "c1", contentType: "application/vnd.microsoft.card.adaptive" },
          fileAtt,
        ],
      },
    );
    expect(teamsAttachments(p)).toStrictEqual([
      { kind: "image" },
      { kind: "file", name: "Offer.pdf", contentType: "reference" },
      { kind: "card", contentType: "application/vnd.microsoft.card.adaptive" },
    ]);
  });

  it("omits absent name and contentType; an empty name counts as absent", () => {
    expect(
      teamsAttachments({
        attachments: [
          { id: "x", name: "" },
          { id: "y", contentType: "tabReference", name: "T" },
          { contentType: "reference", name: "No id.txt" },
        ],
      }),
    ).toStrictEqual([
      { kind: "other" },
      { kind: "tab", name: "T", contentType: "tabReference" },
      { kind: "file", name: "No id.txt", contentType: "reference" },
    ]);
  });

  it("lists an attachment referenced twice only once", () => {
    expect(
      teamsAttachments(
        html('<attachment id="att-file"></attachment><attachment id="att-file"></attachment>', {
          attachments: [fileAtt],
        }),
      ),
    ).toStrictEqual([{ kind: "file", name: "Offer.pdf", contentType: "reference" }]);
  });

  it("returns undefined when there are no attachments and no inline images", () => {
    expect(teamsAttachments(html("<p>just text</p>"))).toBeUndefined();
    expect(teamsAttachments(html("<p>x</p>", { attachments: [] }))).toBeUndefined();
    expect(teamsAttachments({})).toBeUndefined();
  });

  it("returns undefined for a system event", () => {
    expect(
      teamsAttachments(
        html(IMG, { eventDetail: { "@odata.type": "#microsoft.graph.callEndedEventMessageDetail" } }),
      ),
    ).toBeUndefined();
  });
});

describe("teamsReactions", () => {
  const OWNER = "00000000-0000-0000-0000-00000000000A";
  const reaction = (over: Record<string, unknown> = {}) => ({
    reactionType: "👍",
    displayName: "Like",
    createdDateTime: "2026-04-13T10:00:00Z",
    user: { user: { id: "00000000-0000-0000-0000-00000000000b", displayName: null } },
    ...over,
  });

  it("maps type, name, userId and at, and resolves userName from the names map", () => {
    const names = new Map([["00000000-0000-0000-0000-00000000000b", "Bob Example"]]);
    expect(teamsReactions({ reactions: [reaction()] }, { names })).toEqual([
      {
        type: "👍",
        name: "Like",
        userId: "00000000-0000-0000-0000-00000000000b",
        userName: "Bob Example",
        at: "2026-04-13T10:00:00Z",
      },
    ]);
  });

  it("omits absent name, userId and userName", () => {
    expect(
      teamsReactions(
        { reactions: [reaction({ displayName: "", user: null })] },
        { names: new Map() },
      ),
    ).toEqual([{ type: "👍", at: "2026-04-13T10:00:00Z" }]);
    expect(
      teamsReactions({ reactions: [reaction({ user: { user: { id: 5 } } })] }, {}),
    ).toEqual([{ type: "👍", name: "Like", at: "2026-04-13T10:00:00Z" }]);
  });

  it("sets byOwner true for the owner, false for others when the owner id is known, and omits it when unknown", () => {
    const mine = reaction({ user: { user: { id: OWNER.toLowerCase() } } });
    const theirs = reaction();
    const noUser = reaction({ user: {} });
    const known = teamsReactions({ reactions: [mine, theirs, noUser] }, { ownerId: OWNER });
    expect(known?.map((r) => r.byOwner)).toEqual([true, false, undefined]);
    expect(known?.[2] !== undefined && "byOwner" in known[2]).toBe(false);
    const unknown = teamsReactions({ reactions: [mine, theirs] }, {});
    expect(unknown?.every((r) => !("byOwner" in r))).toBe(true);
  });

  it("skips entries without a reactionType or createdDateTime", () => {
    expect(
      teamsReactions(
        {
          reactions: [
            reaction({ reactionType: undefined }),
            reaction({ createdDateTime: 3 }),
            null,
            reaction({ reactionType: "❤️", displayName: "Heart" }),
          ] as never,
        },
        {},
      ),
    ).toEqual([
      {
        type: "❤️",
        name: "Heart",
        userId: "00000000-0000-0000-0000-00000000000b",
        at: "2026-04-13T10:00:00Z",
      },
    ]);
  });

  it("returns undefined for an empty or missing reactions array", () => {
    expect(teamsReactions({ reactions: [] }, {})).toBeUndefined();
    expect(teamsReactions({}, {})).toBeUndefined();
    expect(teamsReactions({ reactions: [null] as never }, {})).toBeUndefined();
  });
});

describe("teams-content edge cases (mutation kills)", () => {
  it("an attachment without an id is never resolved by an id-less <attachment> tag", () => {
    const p = html("<attachment></attachment>", {
      attachments: [{ contentType: "reference", name: "Loose.txt" }],
    });
    expect(teamsBodyText(p)).toBe("[attachment]\n[file: Loose.txt]");
    expect(teamsAttachments(p)).toStrictEqual([
      { kind: "file", name: "Loose.txt", contentType: "reference" },
    ]);
  });

  it("ignores non-array attachments and reactions", () => {
    const p = { body: { contentType: "text", content: "t" }, attachments: "x", reactions: { a: 1 } } as never;
    expect(teamsBodyText(p)).toBe("t");
    expect(teamsAttachments(p)).toBeUndefined();
    expect(teamsReactions(p, {})).toBeUndefined();
  });

  it("a payload without body but with attachments is just the markers", () => {
    expect(teamsBodyText({ attachments: [fileAtt] })).toBe("[file: Offer.pdf]");
  });
});

