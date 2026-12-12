/** Quoted-CSV reader for the pinned ECDICT download: commas inside double quotes stay in one field. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  const endField = () => { row.push(field); field = ""; };
  const endRow = () => { endField(); rows.push(row); row = []; };
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') { field += '"'; index++; }
        else quoted = false;
      } else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") endField();
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index++;
      endRow();
    } else field += char;
  }
  if (field !== "" || row.length > 0) endRow();
  const header = rows.shift() ?? [];
  const table = rows.filter(fields => fields.some(field => field !== "")).map(fields => {
    const record = {};
    header.forEach((name, index) => { record[name] = fields[index]; });
    return record;
  });
  return table;
}
