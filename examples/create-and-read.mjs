// Both tools must use a top-level id. Call the create tool exactly once.
const { server, create, read, input, fields = 'id' } = mctap.args ?? {};
if (!Object.hasOwn(servers, server) || [create, read].some(t => typeof t !== 'string' || !t || !servers[server][t]) || create === read) {
  throw new Error('Provide a configured server and distinct create and read tools');
}
if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Provide a create argument object');
mctap.pick({}, fields);
const { id } = await servers[server][create](input) ?? {};
if (id == null || id === '') throw new Error('Create returned no ID. Check the result before attempting another write.');
console.log(JSON.stringify({ id }));
try {
  const result = await servers[server][read]({ id });
  console.log(JSON.stringify(mctap.pick(result, fields)));
} catch (cause) {
  throw new Error(`Create succeeded. Retry only the read with ${JSON.stringify({ id })}. ${cause.message}`, { cause });
}
