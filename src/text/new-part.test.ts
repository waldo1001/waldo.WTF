// Jarvis E: extractNewPart. All fixtures are synthetic: invented names,
// example.test addresses, lorem text. No real mail fragments.
import { describe, expect, it } from "vitest";
import { extractNewPart } from "./new-part.js";
import { htmlToText } from "./html-to-text.js";

const NEW = "<div>Lorem ipsum new answer.</div>";
const QUOTED = "<div>Dolor sit quoted earlier mail.</div>";
const wrap = (inner: string) => `<html><head><style>p{margin:0}</style></head><body>${inner}</body></html>`;
const full = (html: string) => htmlToText(html);

const fromHtml = (html: string) =>
  extractNewPart({ bodyHtml: html, fullText: full(html) });

describe("extractNewPart: input handling", () => {
  it("returns undefined when neither bodyHtml nor fullText is present", () => {
    expect(extractNewPart({})).toBeUndefined();
  });

  it("returns undefined when only bodyHtml is present without fullText", () => {
    expect(extractNewPart({ bodyHtml: wrap(NEW) })).toBeUndefined();
  });
});

describe("extractNewPart: HTML quote markers", () => {
  it.each([
    ["mail-editor-reference-message-container (new Outlook / mobile)", '<div id="mail-editor-reference-message-container"><hr>'],
    ["divRplyFwdMsg", '<hr style="display:inline-block"><div id="divRplyFwdMsg" dir="ltr">'],
    ["x_divRplyFwdMsg", '<div id="x_divRplyFwdMsg">'],
    ["appendonsend", '<div id="appendonsend"></div><hr>'],
    ["gmail_quote div", '<div class="gmail_quote gmail_quote_container"><div class="gmail_attr">'],
    ["blockquote type=cite (Apple Mail)", '<blockquote type="cite">'],
    ["OLK_SRC_BODY_SECTION", '<div id="OLK_SRC_BODY_SECTION">'],
    ["classic Outlook border-top #E1E1E1", '<div style="border:none;border-top:solid #E1E1E1 1.0pt;padding:3.0pt 0cm 0cm 0cm">'],
    ["older classic Outlook border-top #B5C4DF", "<div style='border:none;border-top:solid #B5C4DF 1.0pt'>"],
    ["hr followed by an English From: header", "<hr><p><b>From:</b> Sender Two</p>"],
    ["hr followed by a Dutch Van: header", '<hr tabindex="-1"><div><span><b>Van:</b> Sender Two</span></div>'],
  ])("cuts at %s", (_name, marker) => {
    const r = fromHtml(wrap(`${NEW}${marker}${QUOTED}</div>`));
    expect(r).toEqual({ text: "Lorem ipsum new answer.", status: "stripped", signatureStripped: false });
  });

  it("is case-insensitive and accepts unquoted attribute values", () => {
    const r = fromHtml(wrap(`${NEW}<DIV ID=divRplyFwdMsg>${QUOTED}</DIV>`));
    expect(r?.status).toBe("stripped");
    expect(r?.text).toBe("Lorem ipsum new answer.");
  });

  it("uses the earliest marker when several are present (nested chain)", () => {
    const html = wrap(
      `${NEW}<div id="appendonsend"></div><div>Between markers.</div>` +
        `<div id="divRplyFwdMsg">${QUOTED}<blockquote type="cite">older</blockquote></div>`,
    );
    expect(fromHtml(html)?.text).toBe("Lorem ipsum new answer.");
  });

  it("does not treat a bare inline blockquote as a quote marker", () => {
    const html = wrap(`${NEW}<blockquote>an inline quote</blockquote><div>More of my answer.</div>`);
    const r = fromHtml(html);
    expect(r?.status).toBe("no_quote_found");
    expect(r?.text).toBe(full(html));
  });

  it("does not treat an hr without a header line as a quote marker", () => {
    const html = wrap(`${NEW}<hr><div>Part two of my answer.</div>`);
    expect(fromHtml(html)?.status).toBe("no_quote_found");
  });

  it("does not treat a style rule naming divRplyFwdMsg as a marker", () => {
    const html = `<html><head><style>#divRplyFwdMsg{color:red}</style></head><body>${NEW}</body></html>`;
    expect(fromHtml(html)?.status).toBe("no_quote_found");
  });
});

describe("extractNewPart: signatures", () => {
  it.each([
    ["Signature", '<div id="Signature"><p>Sender One</p><p>Example Corp</p></div>'],
    ["x_Signature", '<div id="x_Signature"><p>Sender One</p></div>'],
    ["ms-outlook-mobile-signature", '<div id="ms-outlook-mobile-signature"><table><tr><td>Sender One</td></tr></table></div>'],
    ["gmail_signature", '<div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">Sender One</div>'],
  ])("strips a %s block before the quote and flags signatureStripped", (_n, sig) => {
    const r = fromHtml(wrap(`${NEW}${sig}<div id="divRplyFwdMsg">${QUOTED}</div>`));
    expect(r).toEqual({ text: "Lorem ipsum new answer.", status: "stripped", signatureStripped: true });
  });

  it("strips a recognised signature in a mail without a quote (status no_quote_found)", () => {
    const html = wrap(`${NEW}<div id="Signature">Sender One</div>`);
    expect(fromHtml(html)).toEqual({
      text: "Lorem ipsum new answer.",
      status: "no_quote_found",
      signatureStripped: true,
    });
  });

  it("keeps the signature when nothing precedes it (signature-only reply)", () => {
    const html = wrap(`<div>&nbsp;</div><div id="ms-outlook-mobile-signature">Sender One</div><div id="mail-editor-reference-message-container">${QUOTED}</div>`);
    expect(fromHtml(html)).toEqual({ text: "Sender One", status: "stripped", signatureStripped: false });
  });

  it("does not strip a signature that sits inside the quoted part", () => {
    const html = wrap(`${NEW}<div id="divRplyFwdMsg">${QUOTED}<div id="Signature">Sender Two</div></div>`);
    expect(fromHtml(html)?.signatureStripped).toBe(false);
  });
});

describe("extractNewPart: never lose the answer", () => {
  it("marker at the very top -> undetermined with the full body (forward with nothing typed)", () => {
    const html = wrap(`<div>&nbsp;</div><div id="divRplyFwdMsg">${QUOTED}</div>`);
    expect(fromHtml(html)).toEqual({ text: full(html), status: "undetermined", signatureStripped: false });
  });

  it("no marker in a plain original mail -> no_quote_found with the full body", () => {
    const html = wrap(`${NEW}<div>Second paragraph.</div>`);
    expect(fromHtml(html)).toEqual({ text: full(html), status: "no_quote_found", signatureStripped: false });
  });

  it("the fallback text is the fullText input, not a re-render of bodyHtml", () => {
    const r = extractNewPart({ bodyHtml: wrap(NEW), fullText: "stored plain text" });
    expect(r).toEqual({ text: "stored plain text", status: "no_quote_found", signatureStripped: false });
  });

  it("empty fullText with no html -> undetermined with the empty text", () => {
    expect(extractNewPart({ fullText: "" })).toEqual({ text: "", status: "undetermined", signatureStripped: false });
  });
});

describe("extractNewPart: text path (no bodyHtml, e.g. text-only mail or a tombstone)", () => {
  const text = (fullText: string) => extractNewPart({ fullText });

  it.each([
    ["English From/Sent", "From: Sender Two <two@example.test>\nSent: Monday 1 January 2026 10:00\nTo: Sender One"],
    ["English From/Date", "From: Sender Two\nDate: Mon, 1 Jan 2026 10:00\nSubject: Budget"],
    ["Dutch Van/Verzonden", "Van: Sender Two <two@example.test>\nVerzonden: maandag 1 januari 2026 10:00\nAan: Sender One"],
    ["Dutch Van/Ontvangen op", "Van: Sender Two\nOntvangen op: maandag 1 januari 2026 10:00\nAan: Sender One\nOnderwerp: Budget"],
    ["Dutch Van/Datum", "Van: Sender Two\nDatum: 1 januari 2026\nOnderwerp: Budget"],
    ["French De/Envoyé", "De : Sender Two\nEnvoyé : lundi 1 janvier 2026 10:00\nÀ : Sender One"],
    ["German Von/Gesendet", "Von: Sender Two\nGesendet: Montag, 1. Januar 2026 10:00\nAn: Sender One"],
    ["bold-marked English header", "*From:* Sender Two\n*Sent:* Monday 1 January 2026"],
    ["header with a blank line between", "From: Sender Two\n\nSent: Monday 1 January 2026"],
    ["On ... wrote:", "On Mon, 1 Jan 2026 at 10:00, Sender Two <two@example.test> wrote:"],
    ["Op ... schreef ...:", "Op ma 1 jan 2026 om 10:00 schreef Sender Two <two@example.test>:"],
    ["Le ... a écrit :", "Le lun. 1 janv. 2026 à 10:00, Sender Two a écrit :"],
    ["-----Original Message-----", "-----Original Message-----\nFrom: Sender Two"],
    ["-----Oorspronkelijk bericht-----", "-----Oorspronkelijk bericht-----"],
  ])("cuts at %s", (_n, header) => {
    expect(text(`Lorem ipsum new answer.\n\n${header}\nDolor sit quoted text.`)).toEqual({
      text: "Lorem ipsum new answer.",
      status: "stripped",
      signatureStripped: false,
    });
  });

  it("header block at offset 0 -> undetermined with the full text", () => {
    const t = "From: Sender Two\nSent: Monday\nDolor sit quoted text.";
    expect(text(t)).toEqual({ text: t, status: "undetermined", signatureStripped: false });
  });

  it("a lone From: line without a date line is not a header block", () => {
    const t = "Lorem ipsum.\nFrom: the finance team we need a figure.\nMore text.";
    expect(text(t)?.status).toBe("no_quote_found");
  });

  it("strips the '-- ' signature delimiter only when text remains above it", () => {
    expect(text("Lorem ipsum new answer.\n-- \nSender One\nExample Corp")).toEqual({
      text: "Lorem ipsum new answer.",
      status: "no_quote_found",
      signatureStripped: true,
    });
    expect(text("-- \nSender One")).toEqual({
      text: "-- \nSender One",
      status: "no_quote_found",
      signatureStripped: false,
    });
  });

  it("strips the '-- ' signature above a header block", () => {
    expect(text("Lorem ipsum.\n-- \nSender One\nFrom: Sender Two\nSent: Monday\nquoted")).toEqual({
      text: "Lorem ipsum.",
      status: "stripped",
      signatureStripped: true,
    });
  });
});

describe("extractNewPart: HTML without a marker falls back to the text path", () => {
  it("cuts at a text header block that the HTML carries without a known marker", () => {
    const html = wrap(`${NEW}<p>From: Sender Two<br>Sent: Monday 1 January 2026</p>${QUOTED}`);
    expect(fromHtml(html)).toEqual({ text: "Lorem ipsum new answer.", status: "stripped", signatureStripped: false });
  });

  it("also cuts a header block left inside the text before an HTML marker", () => {
    const html = wrap(
      `${NEW}<p>Van: Sender Two<br>Verzonden: maandag</p><div>Older.</div><div id="divRplyFwdMsg">${QUOTED}</div>`,
    );
    expect(fromHtml(html)?.text).toBe("Lorem ipsum new answer.");
  });
});

describe("extractNewPart: HTML without a marker, header block at the top of the text", () => {
  it("is undetermined and returns the full text, without looking for a signature", () => {
    const html = wrap(`<p>From: Sender Two<br>Sent: Monday</p><div id="Signature">Sender Two</div>`);
    expect(fromHtml(html)).toEqual({ text: full(html), status: "undetermined", signatureStripped: false });
  });
});

describe("extractNewPart: evidence-shaped fixture", () => {
  it("short reply + sign-off + mobile signature + reference container with nested blockquote and table -> only the reply and its sign-off", () => {
    const html = wrap(
      '<div style="font-family:Aptos">Lorem ipsum dolor.</div><div style="font-family:Aptos"><br></div>' +
        '<div style="font-family:Aptos">vale,</div>' +
        '<div id="ms-outlook-mobile-body-separator-line"><div>&nbsp;</div></div>' +
        '<div id="ms-outlook-mobile-signature"><div class="MsoNormal">Sender One</div>' +
        '<table class="MsoNormalTable"><tr><td>Example Corp</td><td>+00 000</td></tr></table></div>' +
        '<div id="mail-editor-reference-message-container"><hr><div><b>From:</b> Sender Two<br><b>Date:</b> Monday</div>' +
        '<div id="mail-editor-reference-message-body"><div class="ms-outlook-mobile-reference-message">Quoted one.</div>' +
        '<blockquote style="border-left:1px solid #ccc"><p>Van: Sender Three</p><p>Ontvangen op: maandag</p>' +
        "<table><tr><td>Item</td><td>100.00</td></tr></table></blockquote></div></div>",
    );
    expect(fromHtml(html)).toEqual({ text: "Lorem ipsum dolor.\n\nvale,", status: "stripped", signatureStripped: true });
  });
});

describe("extractNewPart: performance", () => {
  it("large html (>1 MB) with an early marker returns quickly", () => {
    const filler = "<div>" + "x".repeat(200) + "</div>";
    const html = wrap(`${NEW}<div id="divRplyFwdMsg">${filler.repeat(6000)}</div>`);
    expect(html.length).toBeGreaterThan(1_000_000);
    const t0 = performance.now();
    const r = extractNewPart({ bodyHtml: html, fullText: "unused" });
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(r?.text).toBe("Lorem ipsum new answer.");
  });

  it("large html without any marker and many tags completes quickly", () => {
    const html = wrap("<hr><div><span><i><b>".repeat(20000) + NEW);
    const t0 = performance.now();
    const r = extractNewPart({ bodyHtml: html, fullText: "plain" });
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(r?.status).toBe("no_quote_found");
  });
});
