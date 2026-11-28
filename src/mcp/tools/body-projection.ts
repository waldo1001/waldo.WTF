import type { Message } from "../../store/types.js";
import { htmlToText } from "../../text/html-to-text.js";
import { parseTeamsPayload, teamsBodyText } from "../../text/teams-content.js";
import { extractNewPart, type NewPartStatus } from "../../text/new-part.js";

export const MAX_BODY_CHARS = 50_000;
export const MAX_TOTAL_BODY_CHARS = 400_000;
export const TRUNCATION_SENTINEL = "\n\n… [truncated]";
export const SNIPPET_MAX = 280;

export interface BodyProjection {
  readonly body?: string;
  readonly bodyTruncated?: true;
  readonly consumed: number;
}

// Plain text of a message: the stored body, or (for a row not yet
// backfilled) text derived from body_html at read time. Never HTML.
export function plainText(m: Message): string | undefined {
  if (m.body !== undefined) return m.body;
  if (m.bodyHtml === undefined) return undefined;
  if (m.source === "teams" || m.source === "teams-channel") {
    const payload = parseTeamsPayload(m.rawJson);
    const text = payload !== undefined ? teamsBodyText(payload) : undefined;
    if (text !== undefined) return text;
  }
  return htmlToText(m.bodyHtml);
}

export function snippetOf(m: Message): string | undefined {
  const text = plainText(m);
  if (text === undefined) return undefined;
  return text.length > SNIPPET_MAX ? text.slice(0, SNIPPET_MAX) : text;
}

interface FittedText {
  readonly text: string;
  readonly truncated: boolean;
  readonly consumed: number;
}

// Shared per-message cap + per-call budget rule for body and newPart:
// head-truncate above MAX_BODY_CHARS, skip (undefined) when it does not fit.
function fitText(text: string, budget: number): FittedText | undefined {
  if (budget <= 0) return undefined;
  if (text.length > MAX_BODY_CHARS) {
    if (MAX_BODY_CHARS > budget) return undefined;
    return {
      text: text.slice(0, MAX_BODY_CHARS) + TRUNCATION_SENTINEL,
      truncated: true,
      consumed: MAX_BODY_CHARS,
    };
  }
  if (text.length > budget) return undefined;
  return { text, truncated: false, consumed: text.length };
}

export function projectBody(m: Message, budget: number): BodyProjection {
  const text = plainText(m);
  if (text === undefined) return { consumed: 0 };
  const fitted = fitText(text, budget);
  if (fitted === undefined) return { consumed: 0 };
  return {
    body: fitted.text,
    ...(fitted.truncated && { bodyTruncated: true as const }),
    consumed: fitted.consumed,
  };
}

// Jarvis E: only the part the sender wrote (opt-in via include_new_part).
// Outlook only; every key is omitted when absent.
export interface ProjectedNewPart {
  readonly newPart?: string;
  readonly newPartStatus?: NewPartStatus;
  readonly newPartTruncated?: true;
  readonly newPartSignatureStripped?: true;
}

export interface NewPartProjection {
  readonly fields: ProjectedNewPart;
  readonly consumed: number;
  // true when a newPart exists but the per-call budget could not hold it.
  readonly skipped: boolean;
}

const NO_NEW_PART: NewPartProjection = { fields: {}, consumed: 0, skipped: false };

export function projectNewPart(m: Message, budget: number): NewPartProjection {
  if (m.source !== "outlook") return NO_NEW_PART;
  const fullText = plainText(m);
  const result = extractNewPart({
    ...(m.bodyHtml !== undefined && { bodyHtml: m.bodyHtml }),
    ...(fullText !== undefined && { fullText }),
  });
  if (result === undefined) return NO_NEW_PART;
  const fitted = fitText(result.text, budget);
  if (fitted === undefined) return { fields: {}, consumed: 0, skipped: true };
  return {
    fields: {
      newPart: fitted.text,
      newPartStatus: result.status,
      ...(fitted.truncated && { newPartTruncated: true as const }),
      ...(result.signatureStripped && { newPartSignatureStripped: true as const }),
    },
    consumed: fitted.consumed,
    skipped: false,
  };
}

export const NEW_PART_FIELDS_DESCRIPTION = [
  "Only the new part of a mail (Outlook only; requested with `include_new_part: true`; each field is omitted when absent):",
  "- `newPart`: what the sender wrote in this message, without the quoted earlier mails and without a recognised signature block. Absent = not requested, not an Outlook message (not computed: use `body`), no body stored, or the per-call body budget was exhausted (then `bodyBudgetExhausted: true`). Never means an empty reply.",
  '- `newPartStatus`: "stripped" = a quoted chain was found and removed; "no_quote_found" = no quoted chain recognised, newPart is the full body (minus a recognised signature); "undetermined" = the new part could not be determined, newPart is the full body.',
  "- `newPartTruncated`: true when newPart was head-truncated like a long body.",
  "- `newPartSignatureStripped`: true when a recognised signature block was removed. Absent = none recognised; newPart may still end in a signature or sign-off.",
  "`body` is unchanged: it is always the full plain-text body, quotes included.",
].join("\n");
