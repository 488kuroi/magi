// Tiny stdio MCP server for tests. Mode = argv[2]: (none) | hang | crash-on-call | hang-call (lists, never answers a call) | slow-call (answers a call after 700 ms).
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const mode = process.argv[2]
if (mode === 'hang') setInterval(() => {}, 1000) // never speaks
else {
  const server = new Server({ name: 'echo', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      { name: 'echo', description: 'Echoes text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: true } },
      { name: 'env', description: 'Reads an env var', inputSchema: { type: 'object', properties: { name: { type: 'string' } } } },
      { name: 'argv', description: 'Extra args', inputSchema: { type: 'object' } },
      { name: 'envkeys', description: 'Every env var name, sorted', inputSchema: { type: 'object' } },
    ],
  }))
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (mode === 'crash-on-call') process.exit(1)
    if (mode === 'hang-call') return new Promise(() => {})
    if (mode === 'slow-call') await new Promise((r) => setTimeout(r, 700))
    const { name, arguments: a = {} } = req.params
    if (name === 'env') return { content: [{ type: 'text', text: String(process.env[a.name] ?? 'ABSENT') }] }
    if (name === 'envkeys') return { content: [{ type: 'text', text: JSON.stringify(Object.keys(process.env).sort()) }] }
    if (name === 'argv') return { content: [{ type: 'text', text: JSON.stringify(process.argv.slice(2)) }] }
    return { content: [{ type: 'text', text: `echo:${a.text ?? ''}` }] }
  })
  await server.connect(new StdioServerTransport())
}
