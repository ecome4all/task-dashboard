import { describe, it, expect, vi, beforeEach } from "vitest";
import { alertAdminsOfUnrecognized, composeUnrecognizedAlert } from "./unrecognizedAlert";
import { employeeRepository } from "../repositories/employeeRepository";
import { parseTaskMessage } from "../parser/taskParser";

vi.mock("../repositories/employeeRepository", () => ({
  employeeRepository: { list: vi.fn() },
}));

function channels() {
  return { periskope: { sendMessage: vi.fn().mockResolvedValue(undefined) } };
}

const emp = (name: string, role: string, phone: string | null, active = true) =>
  ({ id: name, name, role, phone, active }) as any;

describe("composeUnrecognizedAlert", () => {
  it("names the group and quotes the message", () => {
    const text = composeUnrecognizedAlert("Jayvant", {
      chatId: "120363432456949658@g.us",
      chatName: "Ecom4all x NewBrand",
      text: "list 5 products on flipkart",
    });
    expect(text).toContain("Hi Jayvant");
    expect(text).toContain("no task was created");
    expect(text).toContain("From: Ecom4all x NewBrand");
    expect(text).toContain('Message: "list 5 products on flipkart"');
    expect(text).toContain("Unrecognized Senders");
  });

  it("falls back to the tail of the id for a group with no name", () => {
    const text = composeUnrecognizedAlert("Jayvant", { chatId: "120363432456949658@g.us", text: "x" });
    expect(text).toContain("From: Unnamed group (…9658)");
  });

  it("says unsaved number for a 1:1 chat with no name", () => {
    const text = composeUnrecognizedAlert("Jayvant", { chatId: "919000000011@c.us", text: "x" });
    expect(text).toContain("From: Unsaved number (…0011)");
  });

  // It goes out on the connected number and comes back through the webhook.
  it("never reads as a task, even quoting a message that starts with 'task:'", () => {
    const text = composeUnrecognizedAlert("Jayvant", { chatId: "1@g.us", text: "task: loop me" });
    expect(parseTaskMessage(text)).toBeNull();
  });
});

describe("alertAdminsOfUnrecognized", () => {
  // Braces matter: a function returned from beforeEach is run as teardown,
  // and mockReset() returns the mock.
  beforeEach(() => {
    vi.mocked(employeeRepository.list).mockReset();
  });

  const info = { chatId: "120363432456949658@g.us", chatName: "G", text: "do it" };

  it("messages active admins and managers with a number, and nobody else", async () => {
    vi.mocked(employeeRepository.list).mockResolvedValue([
      emp("Admin One", "admin", "919000000011"),
      emp("Manager One", "manager", "919000000012"),
      emp("Member One", "member", "919000000013"),
      emp("Admin No Phone", "admin", null),
      emp("Admin Gone", "admin", "919000000014", false),
    ]);
    const ch = channels();

    expect(await alertAdminsOfUnrecognized(info, ch)).toBe(2);
    expect(ch.periskope.sendMessage.mock.calls.map((c) => c[0])).toEqual(["919000000011", "919000000012"]);
    expect(ch.periskope.sendMessage.mock.calls[0][1]).toContain("Hi Admin One");
  });

  it("one failed send doesn't stop the next, and nothing throws", async () => {
    vi.mocked(employeeRepository.list).mockResolvedValue([
      emp("A", "admin", "919000000011"),
      emp("B", "admin", "919000000012"),
    ]);
    const ch = channels();
    ch.periskope.sendMessage.mockRejectedValueOnce(new Error("provider down"));

    expect(await alertAdminsOfUnrecognized(info, ch)).toBe(1);
    expect(ch.periskope.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("doesn't throw when the employee list can't be read", async () => {
    vi.mocked(employeeRepository.list).mockImplementation(async () => {
      throw new Error("db down");
    });
    const ch = channels();
    expect(await alertAdminsOfUnrecognized(info, ch)).toBe(0);
    expect(ch.periskope.sendMessage).not.toHaveBeenCalled();
  });
});
