import type { Message } from "../../store/types.js";
import { htmlToText } from "../../text/html-to-text.js";
import { parseTeamsPayload, teamsBodyText } from "../../text/teams-content.js";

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

export function projectBody(m: Message, budget: number): BodyProjection {
  const text = plainText(m);
  if (text === undefined) return { consumed: 0 };
  if (budget <= 0) return { consumed: 0 };
  if (text.length > MAX_BODY_CHARS) {
    if (MAX_BODY_CHARS > budget) return { consumed: 0 };
    return {
      body: text.slice(0, MAX_BODY_CHARS) + TRUNCATION_SENTINEL,
      bodyTruncated: true,
      consumed: MAX_BODY_CHARS,
    };
  }
  if (text.length > budget) return { consumed: 0 };
  return { body: text, consumed: text.length };
}
