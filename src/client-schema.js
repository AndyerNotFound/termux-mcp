/** Preserve references, bases, definitions and user property names verbatim. */
function sanitizeSchema(schema) {
  if (typeof schema === 'boolean') return schema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('Tool inputSchema must be an object');
  const copy = structuredClone(schema);
  // Only the root dialect marker is unnecessary for the function-tool wrapper.
  // Recursive key filtering would also erase legitimate properties named $id.
  delete copy.$schema;
  return copy;
}

module.exports = { sanitizeSchema };
