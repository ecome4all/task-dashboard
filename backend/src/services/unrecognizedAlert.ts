import { employeeRepository } from "../repositories/employeeRepository";
import { WhatsAppChannels } from "../whatsapp/resolveAdapter";

export interface UnrecognizedMessageInfo {
  chatId: string;
  chatName?: string | null;
  text: string;
}

// How the group is named in the alert. Periskope usually supplies a name; when
// it doesn't, the tail of the id is the only thing that tells one unnamed
// group from another on the Unrecognized Senders panel — same convention as
// the Reports send-via picker.
function describeChat(info: UnrecognizedMessageInfo): string {
  if (info.chatName?.trim()) return info.chatName.trim();
  const digits = info.chatId.replace(/@.*$/, "").replace(/\D/g, "");
  const kind = info.chatId.endsWith("@g.us") ? "Unnamed group" : "Unsaved number";
  return `${kind} (…${digits.slice(-4)})`;
}

// The alert an admin gets when a task: message arrives from a chat that isn't
// linked to any client. Until this existed that message went to the
// Unrecognized Senders panel in silence: no task, no reply to the client, and
// nobody on our side knew to look — so from the client's side the dashboard
// simply ignored them. Seen in practice on 11 Nov 2026.
//
// The message text is quoted in full, because the task it should have been
// has to be added by hand: linking the group fixes the next message, not this
// one.
//
// Must never start with "task:" — this goes out on the same connected number
// the groups use and comes straight back through the webhook. The warning
// sign in front is what keeps a quoted "task: …" from re-parsing. See
// parser/noLoop.test.ts.
export function composeUnrecognizedAlert(employeeName: string, info: UnrecognizedMessageInfo): string {
  return [
    `⚠️ Hi ${employeeName}, a task message came in from a chat that isn't linked to any client, so *no task was created*.`,
    "",
    `From: ${describeChat(info)}`,
    `Message: "${info.text}"`,
    "",
    "Open the Clients screen and find it under Unrecognized Senders. Pick its client and press Link, or choose \"+ New client…\" if this is somebody new. Messages after that become tasks on their own; this one has to be added by hand.",
    "",
    "— Task Dashboard",
  ].join("\n");
}

// The roles that can act on the alert: the Unrecognized Senders panel, Link
// and creating a client are all MANAGE_ROLES in routes/clients.ts. Telling
// anyone else would be telling them about something they can't fix.
const ALERT_ROLES = ["admin", "manager"];

// Tells every active admin and manager with a WhatsApp number that a task:
// message was turned away. Returns how many messages went out, for logging.
//
// Never throws: the message is already saved to UnrecognizedMessage by the
// time this runs, and a WhatsApp failure must not fail the webhook. One
// admin's send failing doesn't stop the others.
export async function alertAdminsOfUnrecognized(
  info: UnrecognizedMessageInfo,
  channels: WhatsAppChannels
): Promise<number> {
  let admins;
  try {
    admins = (await employeeRepository.list()).filter((e) => ALERT_ROLES.includes(e.role) && e.active && e.phone);
  } catch (err) {
    console.error("[unrecognized alert] could not read employees:", err);
    return 0;
  }

  if (admins.length === 0) {
    console.log("[unrecognized alert] no active admin or manager has a WhatsApp number saved — nothing sent");
    return 0;
  }

  let sent = 0;
  for (const admin of admins) {
    try {
      await channels.periskope.sendMessage(admin.phone!, composeUnrecognizedAlert(admin.name, info));
      sent++;
    } catch (err) {
      console.error(`[unrecognized alert] failed to message ${admin.name}:`, err);
    }
  }
  return sent;
}
