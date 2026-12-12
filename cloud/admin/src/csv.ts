/**
 * CSV the way spreadsheets open it (#1430): UTF-8 with a byte order mark so
 * Excel reads names in any script, CRLF rows, RFC 4180 quoting, and a cell
 * that a spreadsheet would run as a formula turned back into text.
 */

/** A cell starting with one of these is a formula to Excel, Sheets and Numbers. */
const FORMULA = /^[=+\-@\t\r]/;

export function csvCell(value: string): string {
  const text = FORMULA.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(rows: string[][]): string {
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

/** How long the file's URL outlives the click: WebKit starts the download later. */
const RELEASE_AFTER_MS = 1_000;

/** Save `text` as a file the browser downloads. */
export function downloadCsv(text: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), RELEASE_AFTER_MS);
}
