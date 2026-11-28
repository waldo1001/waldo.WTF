// Normalised subject key for Outlook mail (find_related, jarvis B).
//
// Exchange gives a forward-from-the-sender a NEW conversationId, so a reply
// to it lands in a different thread than the mail it is really about. The
// only stored link left is the subject: strip reply/forward prefixes (in the
// languages the owner's mail uses) and compare what remains.
//
// Keys shorter than MIN_SUBJECT_KEY_LENGTH return undefined: generic
// subjects ("test", "vraag") would otherwise relate everything to everything.

export const MIN_SUBJECT_KEY_LENGTH = 6;

// One reply/forward prefix, optional "[n]" counter, then a colon.
// Word list: en (re, fw, fwd), de (aw, wg), nl (antw, antwoord, doorst),
// fr (tr), nordic (sv, vs), es/pt (rv), bare "r".
const PREFIX =
  /^(?:re|fwd?|aw|wg|antw(?:oord)?|doorst|tr|sv|vs|rv|r)\s*(?:\[\d+\])?\s*:\s*/i;
// Mail-gateway tags only; other bracket tags (tool names) carry meaning.
const EXTERNAL_TAG = /^\[(?:external|ext)\]\s*/i;

export function subjectKey(subject: string | undefined): string | undefined {
  if (subject === undefined) return undefined;
  let s = subject.normalize("NFKC").replace(/\s+/g, " ").trim();
  for (;;) {
    const next = s.replace(PREFIX, "").replace(EXTERNAL_TAG, "");
    if (next === s) break;
    s = next;
  }
  const key = s.toLowerCase();
  return key.length >= MIN_SUBJECT_KEY_LENGTH ? key : undefined;
}
