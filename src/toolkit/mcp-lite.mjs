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
        const args = validateArgs(tool.inputSchema, m.params?.arguments ?? {}, { tool: tool.name });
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
// Errors name the offending argument and, when `tool` is given, end with a correct example call built from the schema.
export function exampleCall(tool, schema) {
  const props = schema.properties || {};
  const sample = (f) => (f.enum ? f.enum[0] : f.type === 'number' || f.type === 'integer' ? (f.minimum ?? 1) : f.type === 'boolean' ? true
    : f.type === 'array' ? [f.items?.type === 'object' ? exampleObject(f.items) : '<text>'] : f.type === 'object' ? {} : '<text>');
  const exampleObject = (sch) => Object.fromEntries((sch.required || []).filter((k) => sch.properties?.[k]).map((k) => [k, sample(sch.properties[k])]));
  return `${tool} ${JSON.stringify(exampleObject({ ...schema, properties: props }))}`;
}

export function validateArgs(schema, args, { tool = '', path = '' } = {}) {
  try { return check(schema, args, path); } catch (e) {
    if (!tool || /Correct call:/.test(e.message)) throw e;
    const required = (schema.required || []).join(', ');
    throw new Error(`${e.message} Correct call: ${exampleCall(tool, schema)}${required ? ` (required: ${required})` : ' (no arguments)'}`);
  }
}

function check(schema, args, path) {
  const at = (key) => (path ? `${path}.${key}` : key);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error(`${path || 'Arguments'} must be an object.`);
  const props = schema.properties || {};
  const out = {};
  for (const key of Object.keys(args)) {
    if (!props[key]) throw new Error(`Unknown argument: ${at(key)}. Allowed: ${Object.keys(props).join(', ')}.`);
  }
  for (const key of schema.required || []) {
    if (args[key] === undefined || args[key] === null || args[key] === '') throw new Error(`Missing required argument: ${at(key)}.`);
  }
  for (const [key, value] of Object.entries(args)) {
    const field = props[key];
    if (value === undefined || value === null) continue;
    let v = value;
    if (field.type === 'number' || field.type === 'integer') {
      v = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`Argument ${at(key)} must be a number.`);
      if (field.minimum !== undefined) v = Math.max(field.minimum, v);
      if (field.maximum !== undefined) v = Math.min(field.maximum, v);
      if (field.type === 'integer') v = Math.trunc(v);
    } else if (field.type === 'boolean') {
      if (v === 'true') v = true; else if (v === 'false') v = false;
      if (typeof v !== 'boolean') throw new Error(`Argument ${at(key)} must be true or false.`);
    } else if (field.type === 'string') {
      if (typeof v !== 'string') v = String(v);
      if (field.minLength && !v.trim()) throw new Error(`Argument ${at(key)} must not be empty.`);
      if (field.maxLength && Array.from(v).length > field.maxLength) throw new Error(`Argument ${at(key)} is longer than ${field.maxLength} characters.`);
    } else if (field.type === 'array') {
      if (typeof v === 'string') { try { const parsed = JSON.parse(v); v = Array.isArray(parsed) ? parsed : [v]; } catch { v = [v]; } } // "a.txt" or '["a.txt"]'
      if (!Array.isArray(v)) throw new Error(`Argument ${at(key)} must be a list.`);
      if (field.minItems && v.length < field.minItems) throw new Error(`Argument ${at(key)} needs at least ${field.minItems} item(s).`);
      if (field.maxItems && v.length > field.maxItems) throw new Error(`Argument ${at(key)} allows at most ${field.maxItems} item(s).`);
      if (field.items?.type === 'object') v = v.map((item, i) => check(field.items, item, `${at(key)}[${i}]`));
      else if (field.items?.type === 'string') v = v.map((item, i) => { if (typeof item !== 'string') throw new Error(`Argument ${at(key)}[${i}] must be a string.`); return item; });
    } else if (field.type === 'object' && (typeof v !== 'object' || Array.isArray(v))) {
      throw new Error(`Argument ${at(key)} must be an object.`);
    }
    if (field.enum && !field.enum.includes(v)) throw new Error(`Argument ${at(key)} must be one of: ${field.enum.join(', ')}.`);
    out[key] = v;
  }
  return out;
}
