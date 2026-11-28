import { describe, expect, it } from "vitest";
import {
  outlookByOwner,
  outlookRecipientsFrom,
  ownerObjectIdFrom,
  teamsByOwner,
  teamsSenderFrom,
} from "./owner-identity.js";

const OID = "00000000-0000-0000-0000-00000000000a";
const TID = "00000000-0000-0000-0000-0000000000f1";
const OTHER = "00000000-0000-0000-0000-00000000000b";

describe("ownerObjectIdFrom", () => {
  it("returns the oid part of a valid homeAccountId", () => {
    expect(ownerObjectIdFrom({ homeAccountId: `${OID}.${TID}` })).toBe(OID);
  });

  it("lower-cases the oid so it compares equal to Graph ids", () => {
    expect(ownerObjectIdFrom({ homeAccountId: `${OID.toUpperCase()}.${TID}` })).toBe(OID);
  });

  it.each([
    ["no dot", OID],
    ["not a guid", "home-alice.tenant"],
    ["empty", ""],
    ["three parts", `${OID}.${TID}.x`],
    ["tenant part not a guid", `${OID}.tenant`],
    ["oid part not a guid", `oid.${TID}`],
  ])("returns undefined otherwise (%s)", (_label, homeAccountId) => {
    expect(ownerObjectIdFrom({ homeAccountId })).toBeUndefined();
  });
});

describe("teamsSenderFrom", () => {
  it("maps from.user to senderType user with the Entra object id", () => {
    expect(
      teamsSenderFrom({ from: { user: { id: OTHER, displayName: "Bob Example" } } }),
    ).toEqual({ senderType: "user", senderId: OTHER });
  });

  it("maps from.application to senderType application with app id and display name", () => {
    expect(
      teamsSenderFrom({ from: { application: { id: "app-1", displayName: "Build Bot" } } }),
    ).toEqual({ senderType: "application", senderId: "app-1", senderName: "Build Bot" });
  });

  it("omits senderName for an application without a display name", () => {
    expect(teamsSenderFrom({ from: { application: { id: "app-1" } } })).toEqual({
      senderType: "application",
      senderId: "app-1",
    });
  });

  it("maps a row with eventDetail to senderType system without id, even when from is set", () => {
    expect(teamsSenderFrom({ from: null, eventDetail: { "@odata.type": "x" } })).toEqual({
      senderType: "system",
    });
    expect(
      teamsSenderFrom({ from: { user: { id: OTHER } }, eventDetail: { "@odata.type": "x" } }),
    ).toEqual({ senderType: "system" });
  });

  it("falls through a null user to the application, and a null application to nothing", () => {
    expect(
      teamsSenderFrom({ from: { user: null, application: { id: "app-1" } } }),
    ).toEqual({ senderType: "application", senderId: "app-1" });
    expect(teamsSenderFrom({ from: { user: null, application: null } })).toEqual({});
  });

  it("returns nothing for from null without eventDetail (deleted message)", () => {
    expect(teamsSenderFrom({ from: null, eventDetail: null })).toEqual({});
    expect(teamsSenderFrom({})).toEqual({});
  });
});

describe("teamsByOwner", () => {
  it("is true for the owner, false for another user, undefined when the owner id is unknown", () => {
    expect(teamsByOwner({ senderType: "user", senderId: OID }, OID)).toBe(true);
    expect(teamsByOwner({ senderType: "user", senderId: OTHER }, OID)).toBe(false);
    expect(teamsByOwner({ senderType: "user", senderId: OID }, undefined)).toBeUndefined();
  });

  it("is false for application and system senders, undefined without a sender", () => {
    expect(teamsByOwner({ senderType: "application", senderId: "app" }, OID)).toBe(false);
    expect(teamsByOwner({ senderType: "system" }, undefined)).toBe(false);
    expect(teamsByOwner({}, OID)).toBeUndefined();
  });

  it("is undefined for a user sender without id, or an unknown sender kind, even when the owner id is known", () => {
    expect(teamsByOwner({ senderType: "user" }, OID)).toBeUndefined();
    expect(teamsByOwner({ senderId: OID }, OID)).toBeUndefined();
  });

  it("compares ids case-insensitively", () => {
    expect(teamsByOwner({ senderType: "user", senderId: OID.toUpperCase() }, OID)).toBe(true);
  });
});

describe("outlookRecipientsFrom", () => {
  it("maps to/cc/bcc, drops empty names and entries without an address", () => {
    expect(
      outlookRecipientsFrom({
        toRecipients: [
          { emailAddress: { name: "Bob Example", address: "bob@example.test" } },
          { emailAddress: { name: "", address: "carol@example.test" } },
          { emailAddress: { name: "No Address" } },
          {},
        ],
        ccRecipients: [{ emailAddress: { address: "dan@example.test" } }],
        bccRecipients: [{ emailAddress: { name: "Erin Example", address: "erin@example.test" } }],
      }),
    ).toEqual({
      to: [{ name: "Bob Example", email: "bob@example.test" }, { email: "carol@example.test" }],
      cc: [{ email: "dan@example.test" }],
      bcc: [{ name: "Erin Example", email: "erin@example.test" }],
    });
  });

  it("returns empty lists when toRecipients is present but empty and cc/bcc are missing", () => {
    expect(outlookRecipientsFrom({ toRecipients: [] })).toEqual({ to: [], cc: [], bcc: [] });
  });

  it("returns undefined when the payload carries no toRecipients (minimal delta)", () => {
    expect(outlookRecipientsFrom({})).toBeUndefined();
  });
});

describe("outlookByOwner", () => {
  it("is true when the sender address equals the account username (case-insensitive)", () => {
    expect(outlookByOwner("A@Example.Test", "a@example.test")).toBe(true);
  });

  it("is false for another sender and undefined without a sender", () => {
    expect(outlookByOwner("alice@example.test", "a@example.test")).toBe(false);
    expect(outlookByOwner(undefined, "a@example.test")).toBeUndefined();
  });
});
