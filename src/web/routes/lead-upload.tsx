import { useQueryClient } from "@tanstack/react-query";
import { FileSpreadsheet } from "lucide-react";
import { useState, type ChangeEvent, type DragEvent } from "react";
import { Button, Card, Field, Notice } from "@/components/ui";
import { api } from "@/lib/api";
import { guessMapping, LEAD_FIELD_LABEL, LEAD_FIELDS, mapRows, slugKey, type ColumnTarget, type LeadField } from "../../core/leads/mapping";
import { parseCsv, parseXlsx, type Sheet } from "../../core/leads/sheet";

const BATCH = 400;
/** D1 refuses a single value over 2 MB, and each batch goes in as one JSON value: cap batches at about 1 MB too. */
const MAX_BATCH_BYTES = 1_000_000;
function batches<T>(rows: T[]): T[][] {
  const out: T[][] = [];
  let current: T[] = [];
  let size = 0;
  for (const row of rows) {
    const bytes = new TextEncoder().encode(JSON.stringify(row)).length;
    if (current.length > 0 && (current.length >= BATCH || size + bytes > MAX_BATCH_BYTES)) {
      out.push(current);
      current = [];
      size = 0;
    }
    current.push(row);
    size += bytes;
  }
  if (current.length > 0) out.push(current);
  return out;
}
type ImportResult = { added: number; updated: number; alreadyThere: number; listId: string | null };
type VerifyResult = { checked: number; remaining: number; stillUnchecked: number };

/**
 * Column choices are remembered per sheet layout (the same headers in the same
 * order), in this browser, so a sheet exported the same way every week maps
 * itself the next time.
 */
const presetKey = (headers: string[]) => `lead-mapping:${headers.map((h) => h.trim().toLowerCase()).join("\u001f")}`;
function loadPreset(headers: string[]): ColumnTarget[] | null {
  try {
    const saved = JSON.parse(localStorage.getItem(presetKey(headers)) ?? "null") as ColumnTarget[] | null;
    return Array.isArray(saved) && saved.length === headers.length ? saved : null;
  } catch {
    return null;
  }
}
function savePreset(headers: string[], mapping: ColumnTarget[]) {
  try {
    localStorage.setItem(presetKey(headers), JSON.stringify(mapping));
  } catch {
    // Private windows can refuse storage; the mapping just is not remembered.
  }
}

function targetValue(target: ColumnTarget): string {
  return target.kind === "field" ? `field:${target.field}` : target.kind;
}

export function LeadUpload() {
  const queryClient = useQueryClient();
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [mapping, setMapping] = useState<ColumnTarget[]>([]);
  const [listName, setListName] = useState("");
  const [updateExisting, setUpdateExisting] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [unchecked, setUnchecked] = useState(0);

  const [fromPreset, setFromPreset] = useState(false);
  const [dragging, setDragging] = useState(false);

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) await readFile(file);
  }

  async function onDrop(e: DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file && busy === null) await readFile(file);
  }

  async function readFile(file: File) {
    setError(null);
    setDone(null);
    try {
      const isXlsx = /\.xlsx$/i.test(file.name);
      if (/\.xls$/i.test(file.name)) throw new Error("Old .xls files are not supported. Save the sheet as .xlsx or .csv first.");
      const parsed = isXlsx ? parseXlsx(new Uint8Array(await file.arrayBuffer())) : parseCsv(await file.text());
      if (parsed.rows.length === 0) throw new Error("That file has a header row but no leads under it.");
      setSheet(parsed);
      const preset = loadPreset(parsed.headers);
      setFromPreset(preset !== null);
      setMapping(preset ?? guessMapping(parsed.headers));
      setListName(file.name.replace(/\.[a-z0-9]+$/i, ""));
    } catch (err) {
      setSheet(null);
      setError(err instanceof Error ? err.message : "Could not read that file.");
    }
  }

  function setTarget(index: number, value: string) {
    const header = sheet!.headers[index]!;
    const next: ColumnTarget =
      value === "skip" ? { kind: "skip" } : value === "custom" ? { kind: "custom", key: slugKey(header) || `column_${index + 1}` } : { kind: "field", field: value.slice(6) as LeadField };
    setMapping(
      mapping.map((current, i) => {
        if (i === index) return next;
        // A built-in field can only come from one column.
        if (next.kind === "field" && current.kind === "field" && current.field === next.field) return { kind: "skip" };
        return current;
      }),
    );
  }

  const hasEmail = mapping.some((m) => m.kind === "field" && m.field === "email");
  const preview = sheet && hasEmail ? mapRows(sheet.rows, mapping) : null;

  async function runImport() {
    if (!preview || preview.leads.length === 0) return;
    setError(null);
    setDone(null);
    try {
      let listId: string | null = null;
      const totals = { added: 0, updated: 0, alreadyThere: 0 };
      let done = 0;
      for (const batch of batches(preview.leads)) {
        setBusy(`Importing… ${done.toLocaleString()} of ${preview.leads.length.toLocaleString()}`);
        const r: ImportResult = await api<ImportResult>("/leads/import", {
          method: "POST",
          body: { listId, listName: listId ? undefined : listName, updateExisting, leads: batch },
        });
        done += batch.length;
        listId = r.listId;
        totals.added += r.added;
        totals.updated += r.updated;
        totals.alreadyThere += r.alreadyThere;
      }
      if (sheet) savePreset(sheet.headers, mapping);
      setDone(
        `Imported. ${totals.added.toLocaleString()} new, ${totals.updated.toLocaleString()} updated, ${totals.alreadyThere.toLocaleString()} already here and left as they were.`,
      );
      setSheet(null);
      await verify();
    } catch (err) {
      setError(err instanceof Error ? err.message : "The import stopped.");
    } finally {
      setBusy(null);
      await queryClient.invalidateQueries({ queryKey: ["leads"] });
      await queryClient.invalidateQueries({ queryKey: ["lead-counts"] });
      await queryClient.invalidateQueries({ queryKey: ["lead-lists"] });
    }
  }

  async function verify() {
    let total = 0;
    let idle = 0;
    for (let round = 0; round < 500; round++) {
      setBusy(`Checking addresses for bounces… ${total.toLocaleString()} done`);
      const r = await api<VerifyResult>("/leads/verify", { method: "POST", body: {} });
      total += r.checked;
      setUnchecked(r.stillUnchecked);
      // Failed lookups go to the back of the queue; stop once a few rounds in a row get nowhere.
      idle = r.checked === 0 ? idle + 1 : 0;
      if (r.remaining === 0 || idle >= 3) break;
    }
    setBusy(null);
    await queryClient.invalidateQueries({ queryKey: ["leads"] });
    await queryClient.invalidateQueries({ queryKey: ["lead-counts"] });
  }

  return (
    <Card
      title="Upload leads"
      description={
        <>
          A .xlsx or .csv file, one lead per row.{" "}
          <details className="group inline">
            <summary className="inline cursor-pointer font-medium text-brand marker:hidden [&::-webkit-details-marker]:hidden">
              <span className="group-open:hidden">How it works</span>
              <span className="hidden group-open:inline">Hide</span>
            </summary>
            <span className="mt-1 block">
              The file is read in your browser; only the rows go to the app. Columns that are not a standard field become merge tags, so a column called email_1 can hold each lead's full pre-written email. Every address is checked for bounces right after the upload (domain, mail server, registration, provider rules), and again before its first email; one that would bounce is never sent to.
            </span>
          </details>
        </>
      }
    >
      {!sheet ? (
        <label
          htmlFor="lead-file"
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={`grid cursor-pointer place-items-center gap-2 rounded-xl border border-dashed px-6 py-10 text-center transition-colors hover:bg-accent/50 ${dragging ? "border-brand bg-brand/5" : "bg-muted/30"}`}
        >
          <span className="grid size-10 place-items-center rounded-full bg-card text-muted-foreground shadow-xs ring-1 ring-border">
            <FileSpreadsheet className="size-5" aria-hidden />
          </span>
          <span className="text-sm font-medium">Drop a spreadsheet here, or tap to choose one</span>
          <span className="text-xs text-muted-foreground">.xlsx or .csv, one lead per row</span>
          <input id="lead-file" type="file" accept=".xlsx,.csv,.tsv,text/csv" onChange={onFile} disabled={busy !== null} className="sr-only" />
        </label>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <p>
              {sheet.rows.length.toLocaleString()} rows, {sheet.headers.length} columns. Check where each column goes.
            </p>
            {fromPreset ? (
              <span className="flex items-center gap-2 text-muted-foreground">
                Using your choices from last time.
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setMapping(guessMapping(sheet.headers));
                    setFromPreset(false);
                  }}
                >
                  Start over
                </Button>
              </span>
            ) : null}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-muted-foreground">
                <tr>
                  <th className="py-1 pr-4 font-medium">Column in your file</th>
                  <th className="py-1 pr-4 font-medium">First value</th>
                  <th className="py-1 font-medium">Goes to</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {sheet.headers.map((header, i) => {
                  const target = mapping[i]!;
                  const sample = sheet.rows.find((r) => r[i])?.[i] ?? "";
                  return (
                    <tr key={i}>
                      <td className="py-1.5 pr-4 font-medium">{header}</td>
                      <td className="max-w-48 truncate py-1.5 pr-4 text-muted-foreground">{sample}</td>
                      <td className="py-1.5">
                        <select
                          aria-label={`Where the column ${header} goes`}
                          className="h-8 border px-2 text-sm"
                          value={targetValue(target)}
                          onChange={(e) => setTarget(i, e.target.value)}
                        >
                          {LEAD_FIELDS.map((f) => (
                            <option key={f} value={`field:${f}`}>
                              {LEAD_FIELD_LABEL[f]}
                            </option>
                          ))}
                          <option value="custom">Merge tag {`{{${target.kind === "custom" ? target.key : slugKey(header)}}}`}</option>
                          <option value="skip">Leave out</option>
                        </select>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!hasEmail ? <Notice>Pick the column that holds the email address.</Notice> : null}
          {preview ? (
            <p className="text-sm">
              {preview.leads.length.toLocaleString()} leads ready.
              {preview.noEmail + preview.badEmail + preview.duplicatesInFile > 0
                ? ` Left out: ${preview.noEmail} with no address, ${preview.badEmail} with a broken address, ${preview.duplicatesInFile} repeated in the file.`
                : ""}
            </p>
          ) : null}
          <Field label="List name" value={listName} onChange={(e) => setListName(e.target.value)} required />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={updateExisting} onChange={(e) => setUpdateExisting(e.target.checked)} />
            Update leads that are already in the app with this file's values
          </label>
          <div className="flex gap-2">
            <Button onClick={runImport} disabled={busy !== null || !preview || preview.leads.length === 0 || !listName.trim()}>
              Import {preview ? preview.leads.length.toLocaleString() : ""} leads
            </Button>
            <Button variant="ghost" onClick={() => setSheet(null)} disabled={busy !== null}>
              Cancel
            </Button>
          </div>
        </>
      )}
      {busy ? <Notice tone="info">{busy}</Notice> : null}
      {done ? <Notice tone="info">{done}</Notice> : null}
      {error ? <Notice>{error}</Notice> : null}
      {!busy && unchecked > 0 ? (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span>{unchecked.toLocaleString()} addresses could not be checked yet. The app keeps trying in the background every minute.</span>
          <Button variant="outline" onClick={verify}>
            Try the check again
          </Button>
        </div>
      ) : null}
    </Card>
  );
}
