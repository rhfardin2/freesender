import { describe, expect, it } from "vitest";
import { guessCategory, isOptOut, parseBounce, returnDate, stripQuoted } from "../src/core/inbound/classify";

const DSN = [
  "From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>",
  "To: hello@example.com",
  "Subject: Delivery Status Notification (Failure)",
  'Content-Type: multipart/report; report-type=delivery-status; boundary="b1"',
  "",
  "--b1",
  "Content-Type: text/plain",
  "",
  "Address not found. Your message wasn't delivered to gone@nowhere.test because the address couldn't be found.",
  "--b1",
  "Content-Type: message/delivery-status",
  "",
  "Reporting-MTA: dns; googlemail.com",
  "",
  "Final-Recipient: rfc822; Gone@Nowhere.test",
  "Action: failed",
  "Status: 5.1.1",
  "Diagnostic-Code: smtp; 550-5.1.1 The email account that you tried to reach does not exist.",
  "--b1--",
].join("\r\n");

describe("bounce reports", () => {
  it("reads the failed address, the code and whether it is permanent", () => {
    expect(parseBounce(DSN, {})).toEqual({
      recipient: "gone@nowhere.test",
      recipients: ["gone@nowhere.test"],
      type: "hard",
      status: "5.1.1",
      diagnostic: "550-5.1.1 The email account that you tried to reach does not exist.",
      notice: false,
    });
  });

  it("treats a 'delivery delayed' report as news, not a bounce", () => {
    const delayed = "Subject: Delivery Status Notification (Delay)\n\nFinal-Recipient: rfc822; slow@b.test\nAction: delayed\nStatus: 4.4.7\nDiagnostic-Code: smtp; 451 try again later";
    expect(parseBounce(delayed, { subject: "Delivery Status Notification (Delay)" })).toMatchObject({ notice: true, type: "soft" });
    expect(parseBounce("Final-Recipient: rfc822; a@b.test\nAction: failed\nStatus: 5.1.1", {}).notice).toBe(false);
    // No machine-readable part, but the wording says the server keeps trying.
    expect(parseBounce("Subject: Delayed Mail (still being retried)\n\nWe will keep trying to deliver your message to x@y.test.", { subject: "Delayed Mail" }).notice).toBe(true);
  });

  it("names the address that was emailed first, before the one it was forwarded to", () => {
    const r = parseBounce("Final-Recipient: rfc822; john@biz.test\nOriginal-Recipient: rfc822; info@biz.test\nAction: failed\nStatus: 5.1.1", {});
    expect(r.recipient).toBe("info@biz.test");
    expect(r.recipients).toEqual(["info@biz.test", "john@biz.test"]);
  });

  it("never reads an IP address in the headers as a status code", () => {
    const raw = "Received: from relay ([5.9.120.4])\nSubject: Undeliverable\n\nThe mailbox is full. Please try again later.";
    expect(parseBounce(raw, {})).toMatchObject({ status: null, type: "soft" });
    expect(parseBounce("Subject: x\n\nRemote server said: 550 5.1.1 user unknown <a@b.test>", {})).toMatchObject({ status: "5.1.1", type: "hard" });
  });

  it("treats a full mailbox and a temporary failure as soft", () => {
    expect(parseBounce("Final-Recipient: rfc822; a@b.test\nStatus: 5.2.2\nDiagnostic-Code: smtp; 552 mailbox full", {}).type).toBe("soft");
    expect(parseBounce("Final-Recipient: rfc822; a@b.test\nStatus: 4.4.1", {}).type).toBe("soft");
    expect(parseBounce("Final-Recipient: rfc822; a@b.test\nStatus: 5.7.1\nDiagnostic-Code: smtp; 550 blocked by policy", {}).type).toBe("soft");
  });

  it("falls back to the header or the wording when there is no machine-readable part", () => {
    expect(parseBounce("Sorry, delivery failed.", { "x-failed-recipients": "x@y.test" }).recipient).toBe("x@y.test");
    expect(parseBounce("Your message could not be delivered to <old@gone.test>. No such user here.", {})).toMatchObject({ recipient: "old@gone.test", type: "hard" });
    expect(parseBounce("Something went wrong", {}).recipient).toBeNull();
  });
});

describe("reading a reply", () => {
  it("drops the quoted email and mobile footers", () => {
    const text = "Yes please, send it over.\n\nSent from my iPhone\n\nOn Tue, 24 Nov 2026 at 10:00, Fardin <hello@example.com> wrote:\n> Hey Jo, I made a website\n> Reply \"stop\" and I won't email again";
    expect(stripQuoted(text)).toBe("Yes please, send it over.");
    expect(stripQuoted("Thanks\n\n-----Original Message-----\nFrom: x")).toBe("Thanks");
  });

  it("recognises a request to stop, but not our own quoted opt-out line", () => {
    for (const text of ["stop", "STOP.", "Please stop emailing me", "unsubscribe", "Remove me from your list", "take me off this", "Do not contact us again"]) {
      expect(isOptOut(text), text).toBe(true);
    }
    const quoted = 'Sounds great, call me.\n\nOn Tue, Fardin wrote:\n> Reply "stop" and I won\'t email again';
    expect(isOptOut(quoted)).toBe(false);
    expect(isOptOut("We can't stop thinking about the new site!")).toBe(false);
    expect(isOptOut("")).toBe(false);
  });

  it("guesses the mood of a reply", () => {
    expect(guessCategory("yes")).toBe("interested");
    expect(guessCategory("This looks great, how much would it cost?")).toBe("interested");
    expect(guessCategory("Not interested, thanks.")).toBe("not_interested");
    expect(guessCategory("We already have a web designer")).toBe("not_interested");
    expect(guessCategory("I'm not the owner, you want Sam")).toBe("wrong_person");
    expect(guessCategory("Sam no longer works here")).toBe("wrong_person");
    expect(guessCategory("stop")).toBe("do_not_contact");
    expect(guessCategory("Who is this?")).toBeNull();
  });

  it("finds the return date in an out-of-office note", () => {
    const now = Date.parse("2026-11-24T10:00:00Z");
    expect(returnDate("I am out of the office until December 3rd with limited email.", now)).toBe(Date.UTC(2026, 11, 3, 12));
    expect(returnDate("Back on 7 January.", now)).toBe(Date.UTC(2027, 0, 7, 12));
    expect(returnDate("I will return on 2026-12-01.", now)).toBe(Date.UTC(2026, 11, 1, 12));
    expect(returnDate("I'm away for a while.", now)).toBeNull();
    expect(returnDate("Away until March 2030", now)).toBeNull();
  });
});

describe("what goes on to the owner's mailbox (2026-12-07)", () => {
  it("is only mail a person wrote", async () => {
    const { forwardToOwner } = await import("../src/core/inbound/classify");
    expect(forwardToOwner({ kind: "reply", fromAddress: "tess@farm.test" })).toBe(true);
    expect(forwardToOwner({ kind: "reply", fromAddress: "postmaster@smallco.test" })).toBe(true);
    expect(forwardToOwner({ kind: "other", fromAddress: "owner@newlead.test" })).toBe(true);
    expect(forwardToOwner({ kind: "auto_reply", fromAddress: "info@venue.test" })).toBe(false);
    expect(forwardToOwner({ kind: "bounce", fromAddress: "mailer-daemon@googlemail.com" })).toBe(false);
    expect(forwardToOwner({ kind: "other", fromAddress: "mailer-daemon@googlemail.com", deliveryNotice: true })).toBe(false);
    expect(forwardToOwner({ kind: "other", fromAddress: "no-reply@tool.test" })).toBe(false);
    expect(forwardToOwner({ kind: "other", fromAddress: "MAILER-DAEMON@mx.test" })).toBe(false);
    expect(forwardToOwner({ kind: "probe_reply", fromAddress: "a@b.test" })).toBe(false);
  });
});
