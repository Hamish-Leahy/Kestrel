const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Limits stay in UTF-16 units to match the zod .max() checks. The cut moves back
// to the start of the character that crosses the limit.
export function truncate(text: string, max: number) {
  if (text.length <= max) return text;
  const index = segmenter.segment(text).containing(max)?.index;
  if (index) return text.slice(0, index);
  // A single cluster exceeds the limit. Keep whole code points.
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

// Prefer a line boundary, and close code left open by the cut so it cannot
// swallow the Markdown that follows.
export function truncateMarkdown(text: string, max: number) {
  if (text.length <= max) return text;
  let cut = truncate(text, max - 100);
  const line = cut.lastIndexOf("\n");
  if (line > cut.length / 2) cut = cut.slice(0, line);
  // Drop a trailing, possibly partial, backtick run. It is closed again below.
  cut = cut.trimEnd().replace(/`+$/, "").trimEnd();

  let fence: { indent: string; marker: string } | undefined;
  let paragraph = "";
  for (const row of cut.split(/\r?\n/)) {
    const [, prefix = "", marker = "", rest = ""] =
      row.match(/^(\s*(?:(?:[-*+]|\d+[.)])\s+)?)(`{3,}|~{3,})(.*)$/) ?? [];
    if (fence) {
      if (marker.startsWith(fence.marker) && !prefix.trim() && !rest.trim()) fence = undefined;
    } else if (marker && !(marker.startsWith("`") && rest.includes("`"))) {
      fence = { indent: prefix.replace(/\S/g, " "), marker };
      paragraph = "";
    } else paragraph = row.trim() ? `${paragraph}${row}\n` : "";
  }
  if (fence) cut += `\n${fence.indent}${fence.marker}`;
  else {
    let open = "";
    for (const [, escaped, run] of paragraph.matchAll(/(\\?)(`+)/g)) {
      if (!open) open = escaped ? run.slice(1) : run;
      else if (run === open) open = "";
    }
    cut += open;
  }
  return `${cut}\n\n_Truncated._`;
}
