/** Nightly copy of every table to R2 as newline-delimited JSON. Stored credentials stay encrypted in the copy. */
import type { Env } from "./env";

// Login sessions and one-time codes are left out: they are short-lived and useless in a restore.
const TABLES = [
  "user", "account", "two_factor", "settings", "audit_log", "domains", "mailboxes", "messages", "suppressions", "lead_lists", "leads", "lead_list_members",
  "campaigns", "campaign_steps", "step_variants", "campaign_mailboxes", "campaign_leads", "send_jobs", "events",
  "placement_tests", "placement_results", "warmup_messages", "campaign_triggers", "api_keys", "webhooks",
];
const PAGE = 2000;
const ROWS_PER_FILE = 20_000;

export type BackupSummary = { date: string; files: number; rows: number };

export async function runBackup(env: Env, now = Date.now()): Promise<BackupSummary> {
  const date = new Date(now).toISOString().slice(0, 10);
  let files = 0;
  let rows = 0;
  for (const table of TABLES) {
    let after = 0;
    let part = 1;
    let lines: string[] = [];
    const flush = async () => {
      if (lines.length === 0) return;
      await env.RAW.put(`backups/${date}/${table}-${String(part).padStart(4, "0")}.ndjson`, lines.join("\n"), { httpMetadata: { contentType: "application/x-ndjson" } });
      files += 1;
      part += 1;
      lines = [];
    };
    for (;;) {
      // Table names come from the fixed list above, never from input.
      const page = await env.DB.prepare(`SELECT rowid AS _rowid, * FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`).bind(after).all<Record<string, unknown>>();
      if (page.results.length === 0) break;
      for (const row of page.results) {
        after = Number(row._rowid);
        delete row._rowid;
        lines.push(JSON.stringify(row));
      }
      rows += page.results.length;
      if (lines.length >= ROWS_PER_FILE) await flush();
      if (page.results.length < PAGE) break;
    }
    await flush();
  }
  await env.RAW.put(`backups/${date}/_complete.json`, JSON.stringify({ date, files, rows, finishedAt: new Date().toISOString() }), { httpMetadata: { contentType: "application/json" } });
  return { date, files, rows };
}

export async function listBackups(env: Env): Promise<{ date: string; files: number; rows: number; finishedAt: string }[]> {
  const listed = await env.RAW.list({ prefix: "backups/", delimiter: "/" });
  const out = [];
  for (const prefix of listed.delimitedPrefixes.slice(-30)) {
    const marker = await env.RAW.get(`${prefix}_complete.json`);
    if (marker) out.push(await marker.json<{ date: string; files: number; rows: number; finishedAt: string }>());
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}
