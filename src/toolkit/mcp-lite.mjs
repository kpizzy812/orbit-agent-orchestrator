// Minimal stdio MCP server (JSON-RPC, newline-delimited). No dependencies.
import readline from 'node:readline';

export function serveMcp({ name, version = '1.0.0', tools, input = process.stdin, output = process.stdout }) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const send = (msg) => output.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  async function handle(m) {
    if (!m || m.jsonrpc !== '2.0' || !('id' in m)) return;
    if (m.method === 'initialize') {
      return send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion || '2024-11-05', capabilities: { tools: { listChanged: false } }, serverInfo: { name, version } } });
    }
    if (m.method === 'ping') return send({ id: m.id, result: {} });
    if (m.method === 'tools/list') {
      return send({ id: m.id, result: { tools: tools.map(({ name: n, description, inputSchema }) => ({ name: n, description, inputSchema })) } });
    }
    if (m.method === 'tools/call') {
      const tool = byName.get(m.params?.name);
      if (!tool) return send({ id: m.id, result: { content: [{ type: 'text', text: `Unknown tool: ${m.params?.name}` }], isError: true } });
      try {
        const args = validateArgs(tool.inputSchema, m.params?.arguments ?? {});
        const text = await tool.run(args);
        return send({ id: m.id, result: { content: [{ type: 'text', text: String(text) }], isError: false } });
      } catch (e) {
        return send({ id: m.id, result: { content: [{ type: 'text', text: `Error: ${e?.message || e}` }], isError: true } });
      }
    }
    send({ id: m.id, error: { code: -32601, message: 'Method not found.' } });
  }
  readline.createInterface({ input, crlfDelay: Infinity }).on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    void handle(msg);
  });
}

// Strict-but-forgiving validation: open models often send "5" for 5 or "true" for true — coerce, don't fail.
export function validateArgs(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Arguments must be an object.');
  const props = schema.properties || {};
  const out = {};
  for (const key of Object.keys(args)) {
    if (!props[key]) throw new Error(`Unknown argument: ${key}. Allowed: ${Object.keys(props).join(', ')}`);
  }
  for (const key of schema.required || []) {
    if (args[key] === undefined || args[key] === null || args[key] === '') throw new Error(`Missing required argument: ${key}`);
  }
  for (const [key, value] of Object.entries(args)) {
    const field = props[key];
    if (!field) throw new Error(`Unknown argument: ${key}. Allowed: ${Object.keys(props).join(', ')}`);
    if (value === undefined || value === null) continue;
    let v = value;
    if (field.type === 'number' || field.type === 'integer') {
      v = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`Argument ${key} must be a number.`);
      if (field.minimum !== undefined) v = Math.max(field.minimum, v);
      if (field.maximum !== undefined) v = Math.min(field.maximum, v);
      if (field.type === 'integer') v = Math.trunc(v);
    } else if (field.type === 'boolean') {
      if (v === 'true') v = true; else if (v === 'false') v = false;
      if (typeof v !== 'boolean') throw new Error(`Argument ${key} must be true or false.`);
    } else if (field.type === 'string') {
      if (typeof v !== 'string') v = String(v);
      if (field.maxLength && v.length > field.maxLength) throw new Error(`Argument ${key} is longer than ${field.maxLength} characters.`);
    }
    if (field.enum && !field.enum.includes(v)) throw new Error(`Argument ${key} must be one of: ${field.enum.join(', ')}`);
    out[key] = v;
  }
  return out;
}
