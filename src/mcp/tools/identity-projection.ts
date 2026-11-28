import type { Message, Recipient, SenderType } from "../../store/types.js";

export const MAX_RECIPIENTS_PER_LIST = 50;

export interface ProjectedRecipient {
  readonly name?: string;
  readonly email: string;
}

// Additive per-message fields shared by search, get_thread and
// get_recent_activity (Jarvis facts, plan A). Every key is omitted when
// absent; IDENTITY_FIELDS_DESCRIPTION states what absence means.
export interface ProjectedIdentity {
  readonly toRecipients?: readonly ProjectedRecipient[];
  readonly ccRecipients?: readonly ProjectedRecipient[];
  readonly bccRecipients?: readonly ProjectedRecipient[];
  readonly recipientsTruncated?: true;
  readonly byOwner?: boolean;
  readonly senderId?: string;
  readonly senderType?: SenderType;
}

// One paragraph appended to each of the three tool descriptions.
export const IDENTITY_FIELDS_DESCRIPTION = [
  "Recipients and sender identity (each field is omitted when absent):",
  `- \`toRecipients\` / \`ccRecipients\`: Outlook only, arrays of {name?, email}. Absent = recipients unknown (not an Outlook message, or the stored copy has no full mail payload). An empty array means known and empty. \`bccRecipients\` is present only when non-empty (in practice only on mail the owner sent). Each list is capped at ${MAX_RECIPIENTS_PER_LIST} entries; \`recipientsTruncated: true\` marks that a list was cut.`,
  "- `byOwner`: true = sent by the account owner, false = a real \"not the owner\". Absent = unknown (WhatsApp / Viva Engage, an Outlook copy without sender, or a Teams message whose owner could not be determined). Never derived from display names.",
  "- `senderType`: Teams only. \"user\" = a person, \"application\" = bot or connector, \"system\" = a system event (call started/ended, members added, ...). Absent = not a Teams message, or a Teams message without sender and without event (for example deleted).",
  "- `senderId`: Teams only. Entra object id of the user, or the app id of the application. Absent for system events and non-Teams messages. Stable across display-name changes.",
].join("\n");

const capList = (
  list: readonly Recipient[],
): { list: readonly ProjectedRecipient[]; cut: boolean } => {
  const cut = list.length > MAX_RECIPIENTS_PER_LIST;
  const kept = cut ? list.slice(0, MAX_RECIPIENTS_PER_LIST) : list;
  return {
    list: kept.map((r) =>
      r.name !== undefined && r.name !== ""
        ? { name: r.name, email: r.email }
        : { email: r.email },
    ),
    cut,
  };
};

export function projectIdentity(m: Message): ProjectedIdentity {
  const r = m.recipients;
  let recipientFields: Partial<ProjectedIdentity> = {};
  if (r !== undefined) {
    const to = capList(r.to);
    const cc = capList(r.cc);
    const bcc = capList(r.bcc);
    recipientFields = {
      toRecipients: to.list,
      ccRecipients: cc.list,
      ...(bcc.list.length > 0 && { bccRecipients: bcc.list }),
      ...((to.cut || cc.cut || bcc.cut) && { recipientsTruncated: true as const }),
    };
  }
  return {
    ...recipientFields,
    ...(m.byOwner !== undefined && { byOwner: m.byOwner }),
    ...(m.senderId !== undefined && { senderId: m.senderId }),
    ...(m.senderType !== undefined && { senderType: m.senderType }),
  };
}
