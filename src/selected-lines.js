// This module is loaded inside the bounded text worker. Keep it independent of
// the SDK and never split a large input into millions of individual JS strings.
function selectLines(text, selector, maxBytes) {
  const { mode, offset = 0, limit = 10000, context_before = 0, context_after = 0 } = selector;
  const flags = selector.ignore_case ? 'i' : '';
  const regex = selector.regex !== undefined ? new RegExp(selector.regex, flags) : undefined;
  const needle = selector.ignore_case ? selector.field?.toLowerCase() : selector.field;
  const ranges = selector.ranges || [[selector.start_line, selector.end_line]];
  let total = 0;
  if (text.length) {
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) total++;
    if (!text.endsWith('\n')) total++;
  }
  const rows = [];
  let last = 0, selected = 0, bytes = 0, after = 0;
  const before = [];
  function append(n, line) {
    if (n <= last) return;
    last = n;
    if (++selected <= offset || rows.length >= limit) return;
    const row = selector.show_line_numbers ? `${n}: ${line}` : line;
    bytes += Buffer.byteLength(row) + (rows.length ? 1 : 0);
    if (bytes > maxBytes) throw new Error('Selection exceeds output limit');
    rows.push(row);
  }
  let start = 0;
  for (let n = 1; n <= total; n++) {
    const end = text.indexOf('\n', start);
    const line = text.slice(start, end === -1 ? undefined : end).replace(/\r$/, '');
    start = end + 1;
    if (mode === 'line_match') {
      const match = regex ? regex.test(line) : (selector.ignore_case ? line.toLowerCase() : line).includes(needle);
      if (match) {
        for (const row of before) append(row.n, row.line);
        after = n + context_after;
      }
      if (n <= after) append(n, line);
      if (context_before) {
        before.push({ n, line });
        if (before.length > context_before) before.shift();
      }
    } else if ((mode === 'head' && n <= selector.lines) || (mode === 'tail' && n > total - selector.lines) ||
        (mode === 'line_range' && ranges.some(([first, final]) => n >= first && n <= final))) append(n, line);
  }
  return { text: rows.join('\n'), total_lines: total, returned_lines: rows.length, truncated: rows.length < selected,
    ...(offset + rows.length < selected ? { next_offset: offset + rows.length } : {}) };
}

module.exports = { selectLines };
