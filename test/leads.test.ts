import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { guessMapping, mapRows, slugKey } from "../src/core/leads/mapping";
import { parseCsv, parseXlsx } from "../src/core/leads/sheet";
import { guessTimezone, isTimezone, observesUsHolidays } from "../src/core/leads/timezone";
import { bounceMeansDomainGone, mxHosts, providerFromMx, syntaxProblem, verifyAddress } from "../src/core/leads/verify";
import { checkAddresses, domainFacts, registrationOf } from "../src/worker/address-check";

describe("CSV reader", () => {
  it("handles quotes, commas and line breaks inside a cell", () => {
    const sheet = parseCsv('﻿id,to,email_1\r\nY1,jo@business.test,"Hey Jo,\nI made a ""site"" for you."\r\n\r\nY2,sam@other.test,Hi\n');
    expect(sheet.headers).toEqual(["id", "to", "email_1"]);
    expect(sheet.rows).toEqual([
      ["Y1", "jo@business.test", 'Hey Jo,\nI made a "site" for you.'],
      ["Y2", "sam@other.test", "Hi"],
    ]);
  });

  it("detects semicolon and tab files and names blank headers", () => {
    expect(parseCsv("a;b\n1;2").rows).toEqual([["1", "2"]]);
    expect(parseCsv("a\tb\n1\t2").rows).toEqual([["1", "2"]]);
    expect(parseCsv("email,,x\na@b.co,1,2").headers).toEqual(["email", "Column 2", "x"]);
  });
});

function xlsx(sheetXml: string, shared: string[] = []): Uint8Array {
  return zipSync({
    "xl/workbook.xml": strToU8("<workbook/>"),
    "xl/sharedStrings.xml": strToU8(`<sst>${shared.map((s) => `<si><t>${s}</t></si>`).join("")}</sst>`),
    "xl/worksheets/sheet1.xml": strToU8(`<worksheet><sheetData>${sheetXml}</sheetData></worksheet>`),
  });
}

describe("XLSX reader", () => {
  it("reads shared strings, inline strings, numbers and skipped cells", () => {
    const bytes = xlsx(
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>3</v></c><c r="C2"><v>42</v></c></row>' +
        '<row r="3"><c r="A3" t="inlineStr"><is><t>sam@other.test</t></is></c><c r="B3" s="1"/><c r="C3" t="str"><v>x</v></c></row>',
      ["email", "company", "n", "jo@business.test"],
    );
    const sheet = parseXlsx(bytes);
    expect(sheet.headers).toEqual(["email", "company", "n"]);
    expect(sheet.rows).toEqual([
      ["jo@business.test", "", "42"],
      ["sam@other.test", "", "x"],
    ]);
  });

  it("decodes entities and joins rich-text runs", () => {
    const bytes = zipSync({
      "xl/sharedStrings.xml": strToU8('<sst><si><r><t>Tom &amp; </t></r><r><t xml:space="preserve">Co &#8212; Ltd</t></r></si><si><t>h</t></si></sst>'),
      "xl/worksheets/sheet1.xml": strToU8('<worksheet><sheetData><row><c t="s"><v>1</v></c></row><row><c t="s"><v>0</v></c></row></sheetData></worksheet>'),
    });
    expect(parseXlsx(bytes).rows).toEqual([["Tom & Co — Ltd"]]);
  });

  it("explains a file that is not a spreadsheet", () => {
    expect(() => parseXlsx(strToU8("not a zip"))).toThrow(/not a readable/);
  });
});

describe("column mapping", () => {
  const headers = ["n", "id", "business", "country", "city", "time_zone", "to", "first_name", "subject", "demo", "Email 1", "email_2", "to"];

  it("recognises the columns of an existing send list", () => {
    const mapping = guessMapping(headers);
    expect(mapping[2]).toEqual({ kind: "field", field: "company" });
    expect(mapping[5]).toEqual({ kind: "field", field: "timezone" });
    expect(mapping[6]).toEqual({ kind: "field", field: "email" });
    expect(mapping[7]).toEqual({ kind: "field", field: "firstName" });
    expect(mapping[10]).toEqual({ kind: "custom", key: "email_1" });
    expect(mapping[12]).toEqual({ kind: "skip" }); // a second "to" column
    expect(slugKey("Owner First Name")).toBe("owner_first_name");
    expect(slugKey("ownerFirstName")).toBe("owner_first_name");
  });

  it("maps rows, keeps pre-written emails as custom fields and counts what it drops", () => {
    const mapping = guessMapping(["to", "business", "email_1"]);
    const result = mapRows(
      [
        ["Jo@Business.test", "The Mousa Boat", "Hey Jo"],
        ["", "No Address Ltd", "x"],
        ["not-an-address", "Bad", "x"],
        ["jo@business.test", "Duplicate", "x"],
      ],
      mapping,
    );
    expect(result.leads).toEqual([{ email: "jo@business.test", company: "The Mousa Boat", custom: { email_1: "Hey Jo" } }]);
    expect(result).toMatchObject({ noEmail: 1, badEmail: 1, duplicatesInFile: 1 });
  });
});

describe("time zones", () => {
  it("uses state, country or the sheet's own hint", () => {
    expect(guessTimezone({ country: "United States", state: "TX" })).toBe("America/Chicago");
    expect(guessTimezone({ country: "USA", state: "California" })).toBe("America/Los_Angeles");
    expect(guessTimezone({ country: "Canada", state: "BC" })).toBe("America/Vancouver");
    expect(guessTimezone({ country: "United Kingdom", state: "Shetland" })).toBe("Europe/London");
    expect(guessTimezone({ country: "Australia", state: "WA" })).toBe("Australia/Perth");
    expect(guessTimezone({ hint: "UK (GMT)" })).toBe("Europe/London");
    expect(guessTimezone({ hint: "America/Denver" })).toBe("America/Denver");
    expect(guessTimezone({ state: "FL" })).toBe("America/New_York");
    expect(guessTimezone({ country: "Atlantis" })).toBeNull();
    expect(isTimezone("Mars/Olympus")).toBe(false);
  });

  it("uses the city when the state is missing, within the right country", () => {
    expect(guessTimezone({ country: "US", city: "Austin" })).toBe("America/Chicago");
    expect(guessTimezone({ country: "USA", city: "Salt Lake City" })).toBe("America/Denver");
    expect(guessTimezone({ country: "United States", city: "  San   Diego " })).toBe("America/Los_Angeles");
    expect(guessTimezone({ country: "Canada", city: "Calgary" })).toBe("America/Edmonton");
    expect(guessTimezone({ country: "Australia", city: "Perth" })).toBe("Australia/Perth");
    expect(guessTimezone({ city: "Denver" })).toBe("America/Denver");
    // A state always wins over the city; a city from another country is ignored.
    expect(guessTimezone({ country: "US", state: "NY", city: "Austin" })).toBe("America/New_York");
    expect(guessTimezone({ country: "US", city: "Perth" })).toBe("America/New_York");
    expect(guessTimezone({ country: "UK", city: "Denver" })).toBe("Europe/London");
  });

  it("knows who observes US holidays", () => {
    expect(observesUsHolidays("US", null)).toBe(true);
    expect(observesUsHolidays("United Kingdom", "America/New_York")).toBe(false);
    expect(observesUsHolidays("", "Europe/London")).toBe(false);
    expect(observesUsHolidays("", "America/Chicago")).toBe(true);
    expect(observesUsHolidays("", "America/Toronto")).toBe(false);
    expect(observesUsHolidays(null, null)).toBe(true);
  });
});

describe("address checks", () => {
  it("knows the big providers and corporate filters from mail servers", () => {
    expect(providerFromMx(["aspmx.l.google.com", "alt1.aspmx.l.google.com"])).toBe("google");
    expect(providerFromMx(["business-test.mail.protection.outlook.com"])).toBe("microsoft");
    expect(providerFromMx(["mxa-00123.gslb.pphosted.com"])).toBe("gateway");
    expect(providerFromMx(["mx.zoho.com"])).toBe("other");
    expect(mxHosts(["10 aspmx.l.google.com.", "0 ."])).toEqual(["aspmx.l.google.com"]);
  });

  it("sorts addresses into valid, risky and invalid", () => {
    expect(verifyAddress("jordan.lee@gmail.com", null)).toMatchObject({ status: "valid", provider: "google" });
    expect(verifyAddress("jo@business.test", ["aspmx.l.google.com"])).toMatchObject({ status: "valid", provider: "google" });
    expect(verifyAddress("info@business.test", ["mx.zoho.com"])).toMatchObject({ status: "valid", provider: "other" });
    expect(verifyAddress("jo@bigcorp.test", ["mxa.pphosted.com"])).toMatchObject({ status: "risky", provider: "gateway" });
    expect(verifyAddress("jo@nomail.test", []).status).toBe("invalid");
    expect(verifyAddress("jo@mailinator.com", ["mx.mailinator.com"]).status).toBe("invalid");
    expect(verifyAddress("noreply@business.test", ["mx.zoho.com"]).status).toBe("invalid");
    expect(verifyAddress("broken@", ["mx"]).status).toBe("invalid");
    expect(verifyAddress("jo@business.test", null).status).toBe("unchecked");
  });
});

/** A fake DNS-over-HTTPS and RDAP service. `zone` maps "name TYPE" to answers; a missing name is NXDOMAIN unless listed in `exists`. */
function fakeNet(zone: Record<string, string[]>, opts: { exists?: string[]; failing?: string[]; rdap?: Record<string, unknown> } = {}) {
  const calls: string[] = [];
  const codes: Record<string, number> = { A: 1, AAAA: 28, MX: 15 };
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname !== "cloudflare-dns.com") {
      calls.push(`rdap ${url.pathname}`);
      const name = url.pathname.split("/").pop()!;
      const body = opts.rdap?.[name];
      return body ? Response.json(body) : new Response("not found", { status: 404 });
    }
    const name = url.searchParams.get("name")!;
    const type = url.searchParams.get("type")!;
    calls.push(`${name} ${type}`);
    if (opts.failing?.includes(name)) return Response.json({ Status: 2 });
    const answers = zone[`${name} ${type}`];
    const known = answers || opts.exists?.includes(name) || Object.keys(zone).some((k) => k.startsWith(`${name} `));
    return Response.json({ Status: known ? 0 : 3, Answer: (answers ?? []).map((data) => ({ type: codes[type], data })) });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("bounce checker (2026-12-01)", () => {
  it("catches addresses that are written wrong", () => {
    expect(syntaxProblem("jo..smith@business.test")).toMatch(/misplaced dot/);
    expect(syntaxProblem(".jo@business.test")).toMatch(/misplaced dot/);
    expect(syntaxProblem("jo@business.con")).toMatch(/typo/);
    expect(syntaxProblem("jo@-business.test")).toMatch(/not written correctly/);
    expect(syntaxProblem(`${"a".repeat(65)}@business.test`)).toMatch(/longer/);
    expect(syntaxProblem("jo.smith+news@business.test")).toBeNull();
    expect(verifyAddress("sam@gmial.com", null)).toMatchObject({ status: "invalid", detail: "Looks like a typo for gmail.com." });
    expect(verifyAddress("sam@yopmail.fr", null).status).toBe("invalid");
  });

  it("knows the big providers' own name rules", () => {
    expect(verifyAddress("red-barn@gmail.com", null).status).toBe("invalid");
    expect(verifyAddress("a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p.q.r.s.t.u.v.w.x.y.z.aa.bb.cc@gmail.com", null).status).toBe("invalid");
    expect(verifyAddress("jo@gmail.com", null).status).toBe("risky");
    expect(verifyAddress("red.barn.weddings+events@gmail.com", null).status).toBe("valid");
    expect(verifyAddress("9lives@yahoo.com", null).status).toBe("invalid");
    expect(verifyAddress("venue_events@yahoo.com", null).status).toBe("valid");
    expect(verifyAddress(".venue@outlook.com", null).status).toBe("invalid");
  });

  it("reads what DNS says about the domain", async () => {
    const { fetchImpl } = fakeNet(
      {
        "good.test MX": ["10 mx.good.test."],
        "mx.good.test A": ["192.0.2.1"],
        "nullmx.test MX": ["0 ."],
        "webonly.test A": ["192.0.2.9"],
        "deadmx.test MX": ["10 mail.gone-host.test."],
        "local.test MX": ["10 localhost."],
        "parked.test MX": ["10 mail.parkingcrew.net."],
        "mail.parkingcrew.net A": ["192.0.2.7"],
      },
      { exists: ["nomail.test", "deadmx.test", "local.test", "webonly.test"] },
    );
    const results = await checkAddresses(
      fetchImpl,
      ["jo@good.test", "jo@nosuchdomain.test", "jo@nullmx.test", "jo@webonly.test", "jo@nomail.test", "jo@deadmx.test", "jo@local.test", "jo@parked.test", "jordan.lee@gmail.com"].map((email, i) => ({ id: String(i), email })),
      { registry: false },
    );
    expect(results.map((r) => r.status)).toEqual(["valid", "invalid", "invalid", "risky", "invalid", "invalid", "invalid", "invalid", "valid"]);
    expect(results[1]!.detail).toMatch(/does not exist/);
    expect(results[2]!.detail).toMatch(/accepts no email/);
    expect(results[5]!.detail).toMatch(/mail server does not exist/);
    expect(results[7]!.detail).toMatch(/parked/);
  });

  it("never calls a failed lookup a bad address", async () => {
    const { fetchImpl } = fakeNet({ "flaky.test MX": ["10 mx.flaky.test."] }, { failing: ["flaky.test", "mx.flaky.test", "down.test"] });
    expect(await domainFacts(fetchImpl, "down.test")).toEqual({ mx: null });
    const [r] = await checkAddresses(fetchImpl, [{ id: "1", email: "jo@down.test" }], { registry: false });
    expect(r!.status).toBe("unchecked");
  });

  it("asks the registry whether the domain lapsed, only when DNS looks fine", async () => {
    const now = Date.parse("2026-12-01T00:00:00Z");
    const zone = { "old.com MX": ["10 mx.old.com."], "mx.old.com A": ["192.0.2.3"], "fine.org MX": ["10 mx.fine.org."], "mx.fine.org A": ["192.0.2.4"] };
    const { fetchImpl, calls } = fakeNet(zone, {
      rdap: {
        "old.com": { status: ["active"], events: [{ eventAction: "expiration", eventDate: "2026-09-01T00:00:00Z" }] },
        "held.com": { status: ["client hold"], events: [] },
        "fine.org": { status: ["active"], events: [{ eventAction: "expiration", eventDate: "2027-05-01T00:00:00Z" }] },
      },
    });
    expect(await registrationOf(fetchImpl, "old.com", now)).toMatchObject({ expired: true });
    expect(await registrationOf(fetchImpl, "held.com", now)).toMatchObject({ onHold: true });
    expect(await registrationOf(fetchImpl, "fine.org", now)).toEqual({ expired: false, onHold: false, detail: "" });
    expect(await registrationOf(fetchImpl, "unknown.com", now)).toBeNull();
    expect(calls).toContain("rdap /com/v1/domain/old.com");
    expect(verifyAddress("jo@old.com", { mx: ["mx.old.com"], mxResolves: true, registration: { expired: true, onHold: false, detail: "expired 2026-09-01" } }).status).toBe("invalid");
    const before = calls.length;
    await domainFacts(fetchImpl, "nosuch.com");
    expect(calls.slice(before).some((c) => c.startsWith("rdap"))).toBe(false);
  });

  it("tells a dead domain from a dead mailbox in a bounce", () => {
    expect(bounceMeansDomainGone("5.1.2 Domain not found")).toBe(true);
    expect(bounceMeansDomainGone("550 5.4.4 Unrouteable address")).toBe(true);
    expect(bounceMeansDomainGone("550 5.1.1 The email account that you tried to reach does not exist")).toBe(false);
    expect(bounceMeansDomainGone(null)).toBe(false);
  });
});
