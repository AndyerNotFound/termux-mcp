const { parentPort, workerData } = require('node:worker_threads');

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

try {
  const { text, action, searchPattern, replaceWith, useRegex, maxResults, maxBytes } = workerData;
  const pattern = useRegex || action === 'select_lines' ? searchPattern : escapeRegex(searchPattern);
  let result;
  if (action === 'select_lines') {
    result = require('./selected-lines').selectLines(text, workerData.selector, maxBytes);
  } else if (action === 'replace') {
    const re = new RegExp(pattern, 'g');
    let count = 0;
    const textBytes = Buffer.byteLength(text);
    const replacementBytes = Buffer.byteLength(replaceWith);
    // Preflight expansion before native replace allocates its result. Each
    // capture/context substitution can contribute at most the whole input.
    let expansions = 0;
    if (useRegex) for (const _token of replaceWith.matchAll(/\$(?:&|`|'|[0-9]|<)/g)) expansions += 1;
    const upperBound = replacementBytes + expansions * textBytes;
    let projectedBytes = textBytes;
    for (const match of text.matchAll(re)) {
      count += 1;
      if (count > maxResults) throw new Error('Replacement match limit exceeded');
      projectedBytes += upperBound - Buffer.byteLength(match[0]);
    }
    if (projectedBytes > maxBytes) throw new Error('Replacement expansion exceeds file size limit');
    const replacement = useRegex ? replaceWith : () => replaceWith;
    const updated = text.replace(re, replacement);
    if (Buffer.byteLength(updated) > maxBytes) throw new Error('Replacement exceeds file size limit');
    result = { updated, count };
  } else {
    // No global flag: RegExp.test must not carry lastIndex across lines.
    const re = new RegExp(pattern);
    const matches = [];
    for (const [index, line] of text.split('\n').entries()) {
      if (!re.test(line)) continue;
      matches.push(action === 'search' ? { line: index + 1, text: line } : line);
      if (matches.length > maxResults) throw new Error('Search result limit exceeded');
    }
    result = action === 'search' ? JSON.stringify(matches, null, 2) : matches.join('\n') || '(none)';
    if (Buffer.byteLength(result) > maxBytes) throw new Error('Search output limit exceeded');
  }
  parentPort.postMessage({ result });
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
