// Each input is a complete argument object for the same tool.
const { server, tool, inputs, fields = 'id', start = 0 } = mctap.args ?? {};
if (!Object.hasOwn(servers, server) || typeof tool !== 'string' || !tool || !servers[server][tool]) {
  throw new Error('Provide a configured server and a tool name');
}
if (!Array.isArray(inputs) || inputs.some(x => !x || typeof x !== 'object' || Array.isArray(x))) {
  throw new Error('Provide an array of argument objects');
}
mctap.pick({}, fields); // Check the field list before the first call.
await mctap.each(inputs, async (input, index) => {
  const result = await servers[server][tool](input);
  try {
    console.log(JSON.stringify(mctap.pick(result, fields)));
  } catch (cause) {
    throw new Error(`Call succeeded but output failed. Resume with "start":${index + 1}. ${cause.message}`, { cause });
  }
}, start);
