// Decoder for the Outlook `conversationIndex` (MS-OXOMSG 2.2.1.3), stored
// in raw_json on every full Outlook row (jarvis B).
//
// Layout: 1 reserved byte, the top 5 bytes of a FILETIME (100 ns ticks
// since 1601-01-01, low 3 bytes dropped), a 16-byte GUID, then 5 bytes per
// reply level. The header is fixed when a conversation starts, so a reply
// carries the start time of its conversation even when the mail that
// started it is not in the lake. That is what lets find_related say
// "the start of this conversation is missing".

export interface ConversationIndexInfo {
  /** Start of the conversation, truncated to whole seconds. */
  readonly rootTime: Date;
  /** Header GUID, lowercase hex. */
  readonly rootGuid: string;
  /** Reply levels after the header (0 = this message started it). */
  readonly depth: number;
}

const HEADER_BYTES = 22;
const CHILD_BYTES = 5;
const EPOCH_DIFF_MS = 11_644_473_600_000n;
// Anything earlier is a zeroed or garbage header, not a real mail.
const MIN_PLAUSIBLE_MS = Date.UTC(1990, 0, 1);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function decodeConversationIndex(
  value: string | undefined,
): ConversationIndexInfo | undefined {
  if (value === undefined || !BASE64.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length < HEADER_BYTES) return undefined;
  if ((bytes.length - HEADER_BYTES) % CHILD_BYTES !== 0) return undefined;

  let top = 0n;
  for (let i = 1; i <= 5; i++) top = (top << 8n) | BigInt(bytes[i]!);
  const ms = (top << 24n) / 10_000n - EPOCH_DIFF_MS;
  const seconds = Number(ms / 1000n) * 1000;
  if (seconds < MIN_PLAUSIBLE_MS) return undefined;

  return {
    rootTime: new Date(seconds),
    rootGuid: bytes.subarray(6, HEADER_BYTES).toString("hex"),
    depth: (bytes.length - HEADER_BYTES) / CHILD_BYTES,
  };
}

// The raw `conversationIndex` string from a stored Outlook raw_json, or
// undefined when raw_json is absent, not JSON (WhatsApp rows), or lacks it.
export function conversationIndexFromRawJson(
  rawJson: string | undefined | null,
): string | undefined {
  // Guard and catch-return are belt and braces: JSON.parse throws (and is
  // caught) for undefined/null input anyway, so their mutants are equivalent.
  if (rawJson === undefined || rawJson === null) return undefined;
  try {
    const v = (JSON.parse(rawJson) as { conversationIndex?: unknown })
      .conversationIndex;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}
