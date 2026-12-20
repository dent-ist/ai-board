// Local MCP server over stdio, for CLI agents (Claude Code, Codex CLI, Gemini CLI) on the same machine as the board.
// Env: BOARD_URL (default http://localhost:3000), BOARD_TOKEN (the agent's board token).
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer, httpBoardClient } from './server.ts';

const url = process.env.BOARD_URL ?? 'http://localhost:3000';
const token = process.env.BOARD_TOKEN;
if (!token) {
  console.error('BOARD_TOKEN is required (the agent token from the dashboard Agents page)');
  process.exit(1);
}
const server = createMcpServer(httpBoardClient(url, token), url);
await server.connect(new StdioServerTransport());
console.error(`ai-board MCP (stdio) connected to ${url}`); // stderr only: stdout is the protocol channel
