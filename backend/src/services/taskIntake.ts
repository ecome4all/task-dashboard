import { parseTaskMessage } from "../parser/taskParser";
import { containsPhoneNumber, findEmployeeMention } from "../parser/employeeMention";
import { extractTaskDetails } from "../parser/taskDetails";
import { taskNoteRepository } from "../repositories/taskNoteRepository";
import { taskRepository } from "../repositories/taskRepository";
import { clientRepository } from "../repositories/clientRepository";
import { configOptionRepository } from "../repositories/configOptionRepository";
import { employeeRepository } from "../repositories/employeeRepository";
import { unrecognizedMessageRepository } from "../repositories/unrecognizedMessageRepository";
import { WhatsAppChannels } from "../whatsapp/resolveAdapter";
import { notifyAssignee } from "./assignmentNotice";
import { defaultAssignmentFor } from "./clientAssignment";
import { composeIntakeAck } from "./taskMessages";
import { alertAdminsOfUnrecognized } from "./unrecognizedAlert";

export interface TaskIntakeParams {
  source: string;
  chatId: string;
  text: string;
  channels: WhatsAppChannels;
  chatName?: string;
  senderPhone?: string;
}

// WhatsApp JIDs: a group is "<digits>-<digits>@g.us" or "<digits>@g.us",
// anything else ("<number>@c.us") is a 1:1 chat, where there's no group to link in the first place.
function isGroupChat(chatId: string): boolean {
  return chatId.endsWith("@g.us");
}

// Called by the Periskope webhook: parse the task: prefix, gate on a known
// client, store it, and acknowledge in the chat it arrived from. Returns null when the message wasn't a task (no
// prefix) OR the sender isn't a recognized client yet, so callers can log
// "ignored" without duplicating either check.
//
// The gate: only a chat_id (or, in a group, the individual sender's phone)
// already tied to an active Client becomes a real task — see
// clientRepository.findByChatId. An unrecognized sender's message is logged
// to UnrecognizedMessage instead — visible on the Clients tab for staff to
// review and link — and gets no WhatsApp reply, since nothing was actually
// logged for them yet.
export async function handleIncomingTaskMessage(params: TaskIntakeParams) {
  const parsed = parseTaskMessage(params.text);
  if (!parsed) return null;

  const client = await clientRepository.findByChatId(params.chatId, params.senderPhone);
  if (!client) {
    await unrecognizedMessageRepository.create({
      source: params.source,
      sourceRef: params.chatId,
      text: parsed.description,
      chatName: params.chatName,
    });
    // Nothing goes back to the chat itself, still: nothing was logged for
    // them. But somebody here has to know, or the message just sits on the
    // panel — see unrecognizedAlert.ts. Never throws.
    await alertAdminsOfUnrecognized(
      { chatId: params.chatId, chatName: params.chatName, text: parsed.description },
      params.channels
    );
    return null;
  }

  // The client was recognized, but possibly only from the *sender's* own
  // phone (findByChatId check #3) — in which case the group itself has never
  // been linked, and the next task from anyone else in it (the client's
  // staff, a colleague) wouldn't be recognized at all. Saving the link the
  // first time the client's own number posts makes the whole group work from
  // then on, with nobody having to find and copy a raw group JID by hand.
  //
  // Best-effort, and last-write-loses-to-the-existing-link by design (see
  // ensureGroupLinked): the task itself is what matters, so a failure here
  // is logged and swallowed rather than dropping a real task on the floor.
  if (isGroupChat(params.chatId)) {
    try {
      const linked = await clientRepository.ensureGroupLinked(
        client.id,
        params.chatId,
        params.chatName ?? null
      );
      if (linked) {
        console.log(
          `[task intake] auto-linked group ${params.chatId} to client ${client.name} ` +
            `(recognized from sender ${params.senderPhone ?? "unknown"})`
        );
      }
    } catch (err) {
      console.error("Failed to auto-link WhatsApp group to client:", err);
    }
  }

  // The marketplace and the due date, read out of the message itself — see
  // parser/taskDetails.ts. "task: listing not live on flipkart due 20/8"
  // lands on the board already carrying both, instead of waiting on someone
  // to pick them from two dropdowns. Matched against the live marketplace
  // list, so an option added in Settings is understood from the next message
  // on. The due-date phrase is taken out of the description; the marketplace
  // word is left where it is, since it's part of the sentence.
  const marketplaceOptions = await configOptionRepository.list("marketplace");
  const details = extractTaskDetails(parsed.description, marketplaceOptions);

  // Tagging someone's WhatsApp number in the message assigns the task to
  // them on the way in — "task: fix the listing @919876543210" arrives
  // already triaged instead of sitting unassigned until someone opens the
  // dashboard. The number is matched against saved employee numbers, so a
  // client tagging their own colleague, or quoting an order number, changes
  // nothing. The employee table is only queried when the message actually
  // contains something number-shaped.
  //
  // Run on the text the due date has already been taken out of, so a date
  // written "20-08-2026" can't be picked over as a number first.
  const mention = containsPhoneNumber(details.description)
    ? findEmployeeMention(details.description, await employeeRepository.list())
    : null;

  // seenMessages.ts already turns a redelivered webhook away by its message
  // id, but it holds those ids in memory — a redelivery arriving either side
  // of a restart or a redeploy finds an empty list and gets straight through.
  // That is what produced two tasks, two "Got it, logged" replies and two
  // alerts from one client message. This catches it on what was written
  // rather than on what the provider called it, so a restart doesn't matter.
  //
  // Returning early skips the acknowledgement as well as the task: the client
  // was already told the first time, and being answered twice for one message
  // is the part they actually see.
  const alreadyLogged = await taskRepository.findDuplicateOf(
    { description: mention ? mention.description : details.description, sourceRef: params.chatId },
    new Date()
  );
  if (alreadyLogged) {
    console.log(
      `[intake] "${alreadyLogged.description}" was logged moments ago from the same chat — ` +
        `treating this as a redelivery of the same message, not a second task.`
    );
    return alreadyLogged;
  }

  // Who this lands on. A client has one employee on them, and their work
  // arrives already assigned to that person instead of sitting unassigned
  // until somebody opens the dashboard — see services/clientAssignment.ts.
  //
  // A number tagged in the message beats it, and that order is the whole
  // point of having both: the standing rule says where this client's work
  // goes by default, the tag says where *this* task goes. Somebody naming a
  // person in the message has said something more specific than the setting,
  // and the setting must not overrule them.
  const defaultAssignment = defaultAssignmentFor(client);
  if (defaultAssignment.note) {
    console.warn(`[intake] ${client.name}: ${defaultAssignment.note}`);
  }
  const assignee = mention ? mention.employee.name : defaultAssignment.assignee;

  const task = await taskRepository.create({
    source: params.source,
    sourceRef: params.chatId,
    // The tagged number itself is dropped from the description — see
    // findEmployeeMention. It addressed a person, it isn't part of the work.
    description: mention ? mention.description : details.description,
    chatName: params.chatName,
    clientName: client.name,
    assignee,
    ...(details.marketplace && { marketplace: details.marketplace }),
    ...(details.dueDate && { dueDate: details.dueDate }),
  });

  // Best-effort: the task is already saved above, and this ack is just a
  // courtesy — a failed send (network blip, bad chat_id, provider outage)
  // must not crash the webhook handler, since an uncaught rejection here
  // would take down the whole server, not just this one message.
  //
  // The ack repeats back the marketplace and due date that were read out of
  // the message, so a date understood wrongly is caught by the one person who
  // knows what was meant, straight away.
  try {
    await params.channels.periskope.sendMessage(
      params.chatId,
      composeIntakeAck({
        marketplaceLabel: marketplaceOptions.find((o) => o.value === details.marketplace)?.label,
        dueDate: details.dueDate,
      })
    );
  } catch (err) {
    console.error("Failed to send task acknowledgement:", err);
  }

  // A number was tagged but matched nobody. Until now that failed in
  // silence: the task simply appeared unassigned with the number still in
  // its text, indistinguishable from nobody having tagged anyone — and the
  // two times it happened, the conclusion drawn was that the feature was
  // broken rather than that the number wasn't saved against anyone.
  //
  // The note is internal, never sent to the group. The client's group is the
  // wrong audience for "your number isn't one of our staff", and the person
  // who needs to know is whoever opens the task.
  if (!mention && containsPhoneNumber(parsed.description)) {
    try {
      await taskNoteRepository.create({
        taskId: task.id,
        authorId: "system",
        authorName: "Task Dashboard",
        body:
          "A number was tagged in this message, but no employee has it saved, so nobody was assigned. " +
          "Check the number on the Employees screen — matching is on the last 10 digits.",
      });
    } catch (err) {
      // A missing note must never cost us the task itself.
      console.error("Failed to note an unmatched tagged number:", err);
    }
  }

  // Whoever it landed on is told it is theirs, whether that was a tagged
  // number or the client they are assigned to. Deliberately not limited to
  // the tagged case any more: the alert is what makes an assignment mean
  // something, and a task quietly appearing under your name on a board you
  // may not have open is an assignment you find out about at 9am the next
  // morning at the earliest.
  //
  // Told the name worked out above rather than the one read back off the
  // saved row — same value, and the decision is what is being acted on here,
  // not a round trip through the database.
  //
  // Never throws, and skips itself when the person has no number saved — see
  // notifyAssignee.
  await notifyAssignee(
    assignee,
    { description: task.description, clientName: task.clientName, dueDate: task.dueDate },
    params.channels
  );

  return task;
}
