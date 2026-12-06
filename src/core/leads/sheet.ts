/**
 * Reads lead spreadsheets (CSV and XLSX) into a plain table of strings.
 * Runs in the browser, so a 20 MB file never has to fit inside a Worker.
 */
import { strFromU8, unzipSync } from "fflate";

export type Sheet = { headers: string[]; rows: string[][] };

function finish(table: string[][]): Sheet {
  const cleaned = table.filter((row) => row.some((cell) => cell.trim() !== ""));
  const first = cleaned[0];
  if (!first) return { headers: [], rows: [] };
  // A loop, not Math.max(...rows): spreading 150k+ rows overflows the call stack.
  let width = 0;
  for (const row of cleaned) if (row.length > width) width = row.length;
  const headers = Array.from({ length: width }, (_, i) => (first[i] ?? "").trim() || `Column ${i + 1}`);
  const rows = cleaned.slice(1).map((r) => Array.from({ length: width }, (_, i) => (r[i] ?? "").trim()));
  return { headers, rows };
}

/** RFC 4180 CSV: quoted fields, doubled quotes, line breaks inside quotes. Also accepts ; and tab. */
export function parseCsv(input: string): Sheet {
  const text = input.replace(/^﻿/, "");
  const firstLine = text.slice(0, text.search(/\r?\n/) === -1 ? text.length : text.search(/\r?\n/));
  const count = (ch: string) => firstLine.split(ch).length - 1;
  const delimiter = count("\t") > count(",") ? "\t" : count(";") > count(",") ? ";" : ",";

  const table: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === "") {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      table.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    table.push(row);
  }
  return finish(table);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1]?.toLowerCase() === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** All <t> text inside a fragment, joined (rich text is split into runs). */
function textRuns(fragment: string): string {
  let out = "";
  for (const m of fragment.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) out += decodeXml(m[1] ?? "");
  return out;
}

function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    const code = ch.charCodeAt(0);
    if (code < 65 || code > 90) break;
    n = n * 26 + (code - 64);
  }
  return n - 1;
}

/** The first worksheet of an .xlsx file. Formulas give their last saved value. */
export function parseXlsx(bytes: Uint8Array): Sheet {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (f) => f.name === "xl/sharedStrings.xml" || f.name === "xl/workbook.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(f.name),
    });
  } catch {
    throw new Error("This file is not a readable .xlsx spreadsheet.");
  }
  const sheetName = Object.keys(files)
    .filter((n) => n.startsWith("xl/worksheets/"))
    .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]))[0];
  if (!sheetName) throw new Error("This spreadsheet has no worksheet in it.");

  const shared: string[] = [];
  const sharedXml = files["xl/sharedStrings.xml"];
  if (sharedXml) {
    for (const m of strFromU8(sharedXml).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push(textRuns(m[1] ?? ""));
  }

  const table: string[][] = [];
  const xml = strFromU8(files[sheetName]!);
  for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    let next = 0;
    for (const c of (rowMatch[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1] ?? "";
      const inner = c[2] ?? "";
      const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1];
      const index = ref ? columnIndex(ref) : next;
      next = index + 1;
      const type = /\bt="(\w+)"/.exec(attrs)?.[1];
      const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let value = "";
      if (type === "s") value = shared[Number(v)] ?? "";
      else if (type === "inlineStr") value = textRuns(inner);
      else if (type === "b") value = v === "1" ? "TRUE" : "FALSE";
      else if (v !== undefined) value = decodeXml(v);
      while (row.length < index) row.push("");
      row[index] = value;
    }
    table.push(row);
  }
  return finish(table);
}
