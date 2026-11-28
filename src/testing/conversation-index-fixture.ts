// Synthetic Outlook conversationIndex values for tests (MS-OXOMSG 2.2.1.3):
// 0x01, the top 5 bytes of the FILETIME of the conversation start, a 16-byte
// GUID, then 5 bytes per reply level. Never use real header values.

const EPOCH_DIFF_MS = 11_644_473_600_000n;

export function syntheticConversationIndex(
  rootTime: Date,
  depth = 0,
  guidByte = 0xab,
): string {
  const ft = (BigInt(rootTime.getTime()) + EPOCH_DIFF_MS) * 10_000n;
  const top = ft >> 24n;
  const header = Buffer.alloc(22);
  header[0] = 0x01;
  for (let i = 0; i < 5; i++) {
    header[1 + i] = Number((top >> BigInt(8 * (4 - i))) & 0xffn);
  }
  header.fill(guidByte, 6, 22);
  return Buffer.concat([header, Buffer.alloc(5 * depth, 0x07)]).toString(
    "base64",
  );
}
