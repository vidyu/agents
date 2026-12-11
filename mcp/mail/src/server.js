// MCP stdio server: exposes the tools from tools.js. Logs go to stderr only.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { closeAll } from './mail.js';
import { toolByName, tools } from './tools.js';

const kindOf = value => (Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value);

/**
 * The MCP SDK forwards tool arguments unchecked, so `ids: "abc"` would be iterated character by
 * character and `to: "x"` would spread into letters. A shape check against the declared schema
 * turns that into one clear message instead.
 */
function checkValue(label, value, spec) {
  const kind = kindOf(value);
  if (spec.type === 'integer') {
    if (kind !== 'number' || !Number.isInteger(value)) throw new Error(`"${label}" muss eine ganze Zahl sein (war: ${kind}).`);
    if (spec.minimum !== undefined && value < spec.minimum) throw new Error(`"${label}" muss mindestens ${spec.minimum} sein.`);
    if (spec.maximum !== undefined && value > spec.maximum) throw new Error(`"${label}" darf höchstens ${spec.maximum} sein.`);
  } else if (spec.type === 'array') {
    if (kind !== 'array') throw new Error(`"${label}" muss eine Liste sein (war: ${kind}).`);
    if (spec.minItems !== undefined && value.length < spec.minItems) {
      throw new Error(`"${label}" braucht mindestens ${spec.minItems} Eintrag/Einträge.`);
    }
    if (spec.items) value.forEach((entry, index) => checkValue(`${label}[${index}]`, entry, spec.items));
  } else if (spec.type === 'object') {
    if (kind !== 'object') throw new Error(`"${label}" muss ein Objekt sein (war: ${kind}).`);
    checkObject(label, value, spec);
  } else if (spec.type && kind !== spec.type) {
    throw new Error(`"${label}" muss vom Typ ${spec.type} sein (war: ${kind}).`);
  }
  if (spec.enum && !spec.enum.includes(value)) throw new Error(`"${label}" muss einer von: ${spec.enum.join(', ')} sein.`);
}

function checkObject(label, args, schema) {
  const prefix = label ? `${label}.` : '';
  for (const name of schema.required || []) {
    if (args[name] === undefined) throw new Error(`Pflichtfeld "${prefix}${name}" fehlt.`);
  }
  for (const [name, value] of Object.entries(args)) {
    const spec = schema.properties?.[name];
    if (!spec) {
      if (schema.additionalProperties === false) {
        throw new Error(`Unbekanntes Argument "${prefix}${name}". Erlaubt: ${Object.keys(schema.properties || {}).join(', ') || '(keine)'}`);
      }
      continue;
    }
    if (value !== undefined) checkValue(`${prefix}${name}`, value, spec);
  }
}

/** Validates tool arguments against the tool's own JSON schema (shapes, enums, required). */
export function validateArgs(tool, args) {
  if (kindOf(args) !== 'object') throw new Error('Argumente müssen ein Objekt sein.');
  checkObject('', args, tool.inputSchema);
  return args;
}

export function createServer() {
  const server = new Server(
    { name: 'mail-mcp', version: '1.0.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
  }));

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const tool = toolByName.get(request.params.name);
    if (!tool) {
      return { isError: true, content: [{ type: 'text', text: `Unbekanntes Tool: ${request.params.name}` }] };
    }
    try {
      const result = await tool.handler(validateArgs(tool, request.params.arguments || {}));
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (err) {
      console.error(`[mail-mcp] ${tool.name}: ${err.stack || err.message}`);
      return { isError: true, content: [{ type: 'text', text: err.message || String(err) }] };
    }
  });

  return server;
}

export async function serve() {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  console.error('[mail-mcp] bereit (stdio)');

  const shutdown = async () => {
    // closeAll() sends LOGOUT; an unresponsive server must not delay the exit beyond this.
    const cap = Number(process.env.MAIL_MCP_SHUTDOWN_MS) || 3000;
    await Promise.race([closeAll().catch(() => {}), new Promise(resolve => setTimeout(resolve, cap + 500).unref?.())]);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('unhandledRejection', err => console.error('[mail-mcp] unhandledRejection:', err));
}
