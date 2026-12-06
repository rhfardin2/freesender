/**
 * Reads a sheet of Google Workspace / Gmail inboxes (address + app password, optionally a
 * name) the way inbox sellers hand them over, e.g. "Email Accounts | Password | App Passwords".
 * Runs in the browser: the app passwords go from the owner's file straight to the API.
 */
import type { Sheet } from "../leads/sheet";

export type SheetInbox = { address: string; fromName: string; appPassword: string };
export type InboxSheetResult = { inboxes: SheetInbox[]; problems: string[] };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Google shows app passwords as four groups of four letters. */
export function normalizeAppPassword(value: string): string | null {
  const squeezed = value.replace(/\s+/g, "").toLowerCase();
  return /^[a-z]{16}$/.test(squeezed) ? squeezed : null;
}

/** "patrick.o-neil@x" → "Patrick". The first part of the address, capitalised. */
export function nameFromAddress(address: string): string {
  const first = address.split("@")[0]!.split(/[._+-]/)[0] ?? "";
  return first ? first[0]!.toUpperCase() + first.slice(1).toLowerCase() : "";
}

function columnWhere(sheet: Sheet, test: (value: string) => boolean): number {
  let best = -1;
  let bestCount = 0;
  sheet.headers.forEach((_, i) => {
    const count = sheet.rows.filter((row) => test((row[i] ?? "").trim())).length;
    if (count > bestCount) [best, bestCount] = [i, count];
  });
  return best;
}

export function readInboxSheet(sheet: Sheet): InboxSheetResult {
  const headers = sheet.headers.map((h) => h.trim().toLowerCase());
  const byHeader = (re: RegExp, not?: RegExp) => headers.findIndex((h) => re.test(h) && !(not && not.test(h)));

  let emailCol = byHeader(/e-?mail|address|account|inbox/, /pass|name/);
  if (emailCol < 0) emailCol = columnWhere(sheet, (v) => EMAIL.test(v));
  // A header that says "app password" wins; otherwise the column whose values look like one,
  // so a plain "Password" column (the Google login) is never taken for the app password.
  let appCol = byHeader(/app\s*-?\s*pass/);
  if (appCol < 0) appCol = columnWhere(sheet, (v) => normalizeAppPassword(v) !== null);
  const nameCol = byHeader(/name|sender/, /e-?mail|address|account|user/);

  const problems: string[] = [];
  if (emailCol < 0) return { inboxes: [], problems: ["No column of email addresses found."] };
  if (appCol < 0) return { inboxes: [], problems: ["No app passwords found. Add a column with each inbox's 16-letter app password from Google."] };

  const seen = new Set<string>();
  const inboxes: SheetInbox[] = [];
  sheet.rows.forEach((row, i) => {
    const line = i + 2;
    const address = (row[emailCol] ?? "").trim().toLowerCase();
    if (!address) return;
    if (!EMAIL.test(address)) return void problems.push(`Row ${line}: "${address}" is not an email address.`);
    if (seen.has(address)) return void problems.push(`Row ${line}: ${address} is listed twice.`);
    const appPassword = normalizeAppPassword(row[appCol] ?? "");
    if (!appPassword) return void problems.push(`Row ${line}: ${address} has no 16-letter app password.`);
    seen.add(address);
    const name = nameCol >= 0 ? (row[nameCol] ?? "").replace(/\s+/g, " ").trim() : "";
    inboxes.push({ address, fromName: name || nameFromAddress(address), appPassword });
  });
  return { inboxes, problems };
}
