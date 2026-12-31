import type { CSSProperties } from "react";
import { t } from "./i18n";
import "./ghost.css";

/** Widths of the lines, in order, so the rows don't look like a table. */
const WIDTHS = [58, 42, 66, 36, 52, 47, 61, 39];
const CODE_WIDTHS = [46, 72, 64, 0, 38, 81, 57, 69, 30, 0, 52, 76, 44, 60];

/** What stands in for content still on its way from the computer, in its shape: `files` (the Files page's card of rows),
 * `rows` (compact lists and trees; `indent` in px lines them up with their folder) or `code` (a file, a diff, a text). */
export function Ghost({ kind, count, indent }: { kind: "files" | "rows" | "code"; count?: number; indent?: number }) {
  const widths = kind === "code" ? CODE_WIDTHS : WIDTHS;
  return (
    <div className={`ghost is-${kind}`} role="status" aria-busy="true" aria-label={t("loading")} style={indent === undefined ? undefined : { paddingLeft: indent }}>
      {Array.from({ length: count ?? (kind === "code" ? 14 : 8) }, (_, i) => (
        <div key={i} className="ghost-row" aria-hidden="true" style={{ "--i": i } as CSSProperties}>
          {kind !== "code" && <span className="ghost-block ghost-icon" />}
          <span className="ghost-block ghost-line" style={{ width: `${widths[i % widths.length]}%` }} />
        </div>
      ))}
    </div>
  );
}
