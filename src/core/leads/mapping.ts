import { isEmailAddress } from "../content/html";

/** The built-in lead fields a spreadsheet column can be mapped to. */
export const LEAD_FIELDS = ["email", "firstName", "lastName", "company", "website", "phone", "city", "state", "country", "timezone"] as const;
export type LeadField = (typeof LEAD_FIELDS)[number];

export const LEAD_FIELD_LABEL: Record<LeadField, string> = {
  email: "Email",
  firstName: "First name",
  lastName: "Last name",
  company: "Company",
  website: "Website",
  phone: "Phone",
  city: "City",
  state: "State / region",
  country: "Country",
  timezone: "Time zone",
};

/** A column goes to a built-in field, to a custom field (used as {{key}} in emails), or is skipped. */
export type ColumnTarget = { kind: "field"; field: LeadField } | { kind: "custom"; key: string } | { kind: "skip" };

export type LeadInput = { email: string; custom: Record<string, string> } & Partial<Record<Exclude<LeadField, "email">, string>>;

const SYNONYMS: Record<LeadField, string[]> = {
  email: ["email", "e_mail", "email_address", "to", "contact_email", "work_email"],
  firstName: ["first_name", "firstname", "first", "owner_first_name", "inbox_first_name", "given_name"],
  lastName: ["last_name", "lastname", "surname", "family_name"],
  company: ["company", "company_name", "business", "business_name", "organisation", "organization", "account"],
  website: ["website", "current_site", "site", "url", "web", "domain", "company_website"],
  phone: ["phone", "phone_number", "telephone", "tel", "mobile"],
  city: ["city", "town"],
  state: ["state", "region", "province", "county"],
  country: ["country", "nation"],
  timezone: ["time_zone", "timezone", "tz"],
};

/** "Owner First Name" → "owner_first_name". Also the merge-tag key for custom columns. */
export function slugKey(header: string): string {
  return header
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
}

/** Best guess for each column. The first column that fits a field wins it; the rest become custom fields. */
export function guessMapping(headers: string[]): ColumnTarget[] {
  const taken = new Set<LeadField>();
  const usedKeys = new Set<string>();
  return headers.map((header) => {
    const slug = slugKey(header);
    for (const field of LEAD_FIELDS) {
      if (!taken.has(field) && SYNONYMS[field].includes(slug)) {
        taken.add(field);
        return { kind: "field", field };
      }
    }
    // A second column that would have matched an already-taken field (two "to" columns) is skipped, not kept twice.
    const repeatsField = LEAD_FIELDS.some((field) => SYNONYMS[field].includes(slug));
    if (!slug || usedKeys.has(slug) || repeatsField) return { kind: "skip" };
    usedKeys.add(slug);
    return { kind: "custom", key: slug };
  });
}

export type MappedRows = { leads: LeadInput[]; noEmail: number; badEmail: number; duplicatesInFile: number };

export function mapRows(rows: string[][], mapping: ColumnTarget[]): MappedRows {
  const seen = new Set<string>();
  const result: MappedRows = { leads: [], noEmail: 0, badEmail: 0, duplicatesInFile: 0 };
  for (const row of rows) {
    const lead: LeadInput = { email: "", custom: {} };
    mapping.forEach((target, i) => {
      const value = (row[i] ?? "").trim();
      if (!value || target.kind === "skip") return;
      if (target.kind === "custom") lead.custom[target.key] = value.slice(0, 20_000);
      else if (target.field === "email") lead.email = value.toLowerCase().replace(/^mailto:/, "");
      else lead[target.field] = value.slice(0, 300);
    });
    if (!lead.email) result.noEmail += 1;
    else if (!isEmailAddress(lead.email)) result.badEmail += 1;
    else if (seen.has(lead.email)) result.duplicatesInFile += 1;
    else {
      seen.add(lead.email);
      result.leads.push(lead);
    }
  }
  return result;
}
