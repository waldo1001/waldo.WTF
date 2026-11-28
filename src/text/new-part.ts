import { htmlToText } from "./html-to-text.js";

// Jarvis E: the part of a mail its sender actually wrote, without the
// quoted chain and without a recognised signature. Pure and source-agnostic;
// the caller passes the stored HTML (when any) and the plain text it would
// otherwise show (`fullText`). Rule: in doubt, return the full text.

export type NewPartStatus = "stripped" | "no_quote_found" | "undetermined";

export interface NewPartResult {
  readonly text: string;
  readonly status: NewPartStatus;
  readonly signatureStripped: boolean;
}

export interface NewPartInput {
  readonly bodyHtml?: string | undefined;
  readonly fullText?: string | undefined;
}

// Each pattern matches from the `<` of the tag that starts the quoted chain.
// Measured on the live lake (2026-11-28): these cover ~99.5% of human replies.
const QUOTE_MARKERS: readonly RegExp[] = [
  // new Outlook / OWA / Outlook mobile / Outlook for Mac
  /<[a-z][^>]*?\bid\s*=\s*["']?(?:x_)?(?:mail-editor-reference-message-container|divRplyFwdMsg|appendonsend|OLK_SRC_BODY_SECTION)\b/i,
  // Gmail
  /<[a-z][^>]*?\bclass\s*=\s*["']?[^"'>]*?\bgmail_quote\b/i,
  // Apple Mail
  /<blockquote\b[^>]*?\btype\s*=\s*["']?cite\b/i,
  // classic Outlook desktop reply header block
  /<div\b[^>]*?\bstyle\s*=\s*["'][^"']*?border-top\s*:\s*solid\s+#(?:E1E1E1|B5C4DF)\b/i,
  // a rule directly followed by a From/Van/De/Von header line
  /<hr\b[^>]*>(?:\s*<[^>]+>){0,8}\s*(?:From|Van|De|Von)\s?:/i,
];

const SIGNATURE_MARKERS: readonly RegExp[] = [
  /<[a-z][^>]*?\bid\s*=\s*["']?(?:x_)?(?:Signature|ms-outlook-mobile-signature)\b/i,
  /<[a-z][^>]*?\bclass\s*=\s*["']?[^"'>]*?\bgmail_signature\b/i,
];

const HEADER_FIRST = /^\s*\*?(?:From|Van|De|Von)\s?:\*?\s*\S/i;
const HEADER_SECOND =
  /^\s*\*?(?:Sent|Date|Verzonden|Ontvangen op|Datum|Envoy[ée]|Gesendet)\s?:/i;
const ATTRIBUTION: readonly RegExp[] = [
  /^On\s.{5,200}\swrote:\s*$/,
  /^Op\s.{5,200}\sschreef\s.{0,200}:\s*$/,
  /^Le\s.{5,200}\sa écrit\s?:\s*$/,
];
const ORIGINAL_MESSAGE =
  /^\s*-{2,}\s*(?:Original Message|Oorspronkelijk bericht|Message d'origine|Ursprüngliche Nachricht)\s*-{2,}\s*$/i;
const SIGNATURE_DELIMITER = /^--\s?$/;

function earliest(patterns: readonly RegExp[], html: string): number | undefined {
  let best: number | undefined;
  for (const p of patterns) {
    const i = html.search(p);
    if (i >= 0 && (best === undefined || i < best)) best = i;
  }
  return best;
}

// A header block is a From-type line followed by a date-type line,
// optionally with one blank line between them.
function isQuoteStart(lines: readonly string[], i: number): boolean {
  const line = lines[i] ?? "";
  if (ORIGINAL_MESSAGE.test(line)) return true;
  if (ATTRIBUTION.some((p) => p.test(line))) return true;
  if (!HEADER_FIRST.test(line)) return false;
  const next = lines[i + 1] ?? "";
  if (HEADER_SECOND.test(next)) return true;
  return next.trim() === "" && HEADER_SECOND.test(lines[i + 2] ?? "");
}

const textBefore = (lines: readonly string[], i: number): string =>
  lines.slice(0, i).join("\n").trim();

// Text before the first quote-start line. `undefined` = no quote line found.
function cutAtTextQuote(text: string): string | undefined {
  const lines = text.split("\n");
  const i = lines.findIndex((_, k) => isQuoteStart(lines, k));
  return i < 0 ? undefined : textBefore(lines, i);
}

// Text above an RFC 3676 "-- " line; `undefined` when nothing is above it.
function cutAtSignatureDelimiter(text: string): string | undefined {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => SIGNATURE_DELIMITER.test(l));
  if (i < 1) return undefined;
  const before = textBefore(lines, i);
  return before === "" ? undefined : before;
}

const undetermined = (fullText: string): NewPartResult => ({
  text: fullText,
  status: "undetermined",
  signatureStripped: false,
});

function fromText(fullText: string): NewPartResult {
  if (fullText.trim() === "") return undetermined(fullText);
  const quoteCut = cutAtTextQuote(fullText);
  if (quoteCut === "") return undetermined(fullText);
  const status: NewPartStatus = quoteCut === undefined ? "no_quote_found" : "stripped";
  const text = quoteCut ?? fullText;
  const sigCut = cutAtSignatureDelimiter(text);
  return sigCut === undefined
    ? { text, status, signatureStripped: false }
    : { text: sigCut, status, signatureStripped: true };
}

function htmlPrefixText(html: string, end: number): string {
  const text = htmlToText(html.slice(0, end));
  return cutAtTextQuote(text) ?? text;
}

function fromHtml(html: string, fullText: string): NewPartResult {
  const quoteAt = earliest(QUOTE_MARKERS, html);
  let result: NewPartResult;
  if (quoteAt === undefined) {
    result = fromText(fullText);
    if (result.status === "undetermined") return result;
  } else {
    const text = htmlPrefixText(html, quoteAt);
    if (text === "") return undetermined(fullText);
    result = { text, status: "stripped", signatureStripped: false };
  }
  // A signature block counts only when cutting there shortens the result,
  // so a signature inside the quoted part (after quoteAt) never applies.
  const sigAt = earliest(SIGNATURE_MARKERS, html);
  if (sigAt === undefined) return result;
  const beforeSig = htmlPrefixText(html, sigAt);
  if (beforeSig === "" || beforeSig.length >= result.text.length) return result;
  return { text: beforeSig, status: result.status, signatureStripped: true };
}

export function extractNewPart(input: NewPartInput): NewPartResult | undefined {
  const { bodyHtml, fullText } = input;
  if (fullText === undefined) return undefined;
  return bodyHtml === undefined ? fromText(fullText) : fromHtml(bodyHtml, fullText);
}
