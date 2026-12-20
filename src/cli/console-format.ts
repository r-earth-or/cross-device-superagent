import { stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export function cleanConsoleInput(value: string): string {
  // Control strings include terminal titles, clipboard writes and DCS
  // payloads. Drop the whole sequence before ordinary C0/C1 byte cleanup.
  const withoutControlStrings = value.replace(
    /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])(?:[^\x07\x1b\x9c]|\x1b(?!\\))*(?:\x07|\x1b\\|\x9c|$)/g,
    "",
  );
  const normalized = withoutControlStrings.replace(/\r\n?/g, "\n")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "");
  return stripTerminalSequences(normalized)
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function cleanTerminalText(value: string): string {
  return cleanConsoleInput(value).replace(/\t/g, "    ");
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function wrapConsoleText(value: string, columns: number): string[] {
  const width = Number.isFinite(columns) ? Math.max(1, Math.floor(columns)) : 1;
  return cleanTerminalText(value).split("\n").flatMap(line => {
    // Wide graphemes cannot fit in a one-column terminal. Substitute one cell
    // without splitting a surrogate pair or combining marks.
    const printable = width === 1
      ? Array.from(graphemes.segment(line), ({ segment }) => visibleWidth(segment) > width ? "?" : segment).join("")
      : line;
    return wrapTextWithAnsi(printable, width);
  });
}
