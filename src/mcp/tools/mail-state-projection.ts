import type { FlagStatus, Importance, MailLocation, Message } from "../../store/types.js";
import { isRemovedLocation } from "../../store/types.js";
import { InvalidParamsError } from "./get-recent-activity.js";

// Jarvis D: Outlook mail state, shared by search, get_thread and
// get_recent_activity. Every key is omitted when absent; the description
// below states what absence means. Never emitted for non-Outlook rows.
export interface ProjectedMailState {
  readonly isRead?: boolean;
  readonly flagStatus?: FlagStatus;
  readonly importance?: Importance;
  readonly categories?: readonly string[];
  readonly location?: MailLocation;
  readonly locationChangedAt?: string;
}

export const MAIL_STATE_FIELDS_DESCRIPTION = [
  "Outlook mail state (Outlook messages only; each field is omitted when absent):",
  "- `isRead`: true = read, false = unread. An absent `isRead` means unknown, never unread.",
  '- `flagStatus`: "notFlagged" | "flagged" | "complete". Absent = unknown.',
  '- `importance`: "low" | "normal" | "high". Absent = unknown.',
  "- `categories`: the Outlook categories, present only when non-empty. When `isRead` is present, an absent `categories` means none; when `isRead` is absent too, unknown.",
  '- `location`: where the mail is now. "inbox" / "sentItems" = in a synced folder (state kept current). Removed mail: "archive", "deletedItems", "junk", "otherFolder" (another folder), "deleted" (no longer in the mailbox), "removed" (left the synced folder, destination unknown). Absent = not an Outlook message.',
  "- `locationChangedAt`: present only on removed mail, ISO 8601: when the lake saw it leave. Its state and content are as of that moment (removed mail keeps its plain-text body).",
].join("\n");

export const INCLUDE_REMOVED_EXCLUDED_DESCRIPTION =
  "If true, also return Outlook mail that left the synced Inbox / Sent Items (archived, moved, deleted), each marked with `location` + `locationChangedAt`. Default false: removed mail is not returned.";

export function projectMailState(m: Message): ProjectedMailState {
  if (m.source !== "outlook") return {};
  return {
    ...(m.isRead !== undefined && { isRead: m.isRead }),
    ...(m.flagStatus !== undefined && { flagStatus: m.flagStatus }),
    ...(m.importance !== undefined && { importance: m.importance }),
    ...(m.categories !== undefined &&
      m.categories.length > 0 && { categories: m.categories }),
    ...(m.location !== undefined && { location: m.location }),
    ...(isRemovedLocation(m.location) &&
      m.locationChangedAt !== undefined && {
        locationChangedAt: m.locationChangedAt.toISOString(),
      }),
  };
}

export function validateIncludeRemoved(value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") {
    throw new InvalidParamsError("include_removed must be a boolean");
  }
  return value;
}
