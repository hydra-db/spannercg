import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const url = new URL(process.env.MCP_URL || 'http://127.0.0.1:8080/mcp');
assert(process.env.MCP_TOKEN, 'Set MCP_TOKEN');
assert.equal((await fetch(url, { method: 'POST' })).status, 401);
const client = new Client({ name: 'graph-smoke', version: '1' });
const transport = new StreamableHTTPClientTransport(url, {
  requestInit: { headers: { Authorization: `Bearer ${process.env.MCP_TOKEN}` } },
});

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 900_000 });
  assert(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text);
}

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  console.log(tools.map(tool => tool.name));
  if (process.argv.includes('--index')) await call('graph_index');
  const status = await call('graph_status');
  assert(status?.nodes > 0, 'No indexed symbols');
  console.log(status);
  if (process.env.TEST_SYMBOL) {
    const [hit] = await call('graph_search', { text: process.env.TEST_SYMBOL });
    assert(hit, 'Symbol not found');
    for (const direction of ['in', 'out']) {
      const neighbors = await call('graph_neighbors', { symbol: hit.symbol, direction });
      console.log(direction, neighbors.length);
    }
  }
} finally {
  await client.close();
}
