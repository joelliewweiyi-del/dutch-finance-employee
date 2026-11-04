// CSV as people and spreadsheets write it: quoted fields may hold commas, quotes and line breaks.

/** CSV text to rows of fields. Quoted fields may hold commas, quotes and line breaks. */
export function parseCsv(text) {
  const rows = []
  let row = []
  let cell = ""
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') (cell += '"'), i++
      else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"') quoted = true
    else if (ch === ",") row.push(cell), (cell = "")
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++
      row.push(cell), rows.push(row), (row = []), (cell = "")
    } else cell += ch
  }
  if (cell !== "" || row.length) row.push(cell), rows.push(row)
  return rows.filter((r) => r.some((c) => c.trim() !== ""))
}
