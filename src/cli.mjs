#!/usr/bin/env node
import { createLocalBoardServer } from './local-board.mjs';
import { SERVER_INFO, handleJsonRpcMessageAsync, startStdioMcpServer } from './mcp-server.mjs';
import { createPassOnStore } from './store.mjs';

const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(
    [
      `${SERVER_INFO.name} v${SERVER_INFO.version}`,
      'Zero-dependency local working memory & hot session handoff MCP server (stdio JSON-RPC 2.0).',
      '',
      'Usage:',
      '  pass-on-mcp                  Start MCP server over stdio',
      '  pass-on-mcp --board          Open Pass On visual board in local browser',
      '  pass-on-mcp --board --no-open  Start local board server without opening browser',
      '  pass-on-mcp --project=<path> Optional initial project filter for --board',
      '  pass-on-mcp --help           Show this help message',
      '  pass-on-mcp --version        Show version',
      '',
      'Environment:',
      '  PASS_ON_HOME                 Override storage root directory (default: ~/.local/share/pass-on)',
      '  PASS_ON_APP_HTML             Override MCP App HTML resource path',
      '  PASS_ON_BOARD_MODE           Override board mode: auto | embedded | browser',
      '  MEDIA_MEMORY_HOME            Optional Seen It storage root for cross-references',
      '',
    ].join('\n')
  );
  process.exit(0);
}

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(`${SERVER_INFO.version}\n`);
  process.exit(0);
}

const store = createPassOnStore();

if (args.includes('--board')) {
  const projectArg = args.find((a) => a.startsWith('--project='));
  const board = createLocalBoardServer({
    store,
    handleRpcAsync: handleJsonRpcMessageAsync,
    rpcOptions: { enableAutoScan: true },
    autoOpen: !args.includes('--no-open'),
  });
  board
    .openBoard(projectArg ? { project: projectArg.slice('--project='.length) } : {})
    .then((info) => {
      process.stdout.write(`Pass On board running at ${info.url}\nPress Ctrl+C to stop.\n`);
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      store.close();
      process.exit(1);
    });
  const stopBoard = () => {
    board.close();
    store.close();
    process.exit(0);
  };
  process.on('SIGINT', stopBoard);
  process.on('SIGTERM', stopBoard);
} else {
  const server = startStdioMcpServer({
    store,
    enableLocalBoard: true,
    enableAutoScan: true,
    onClose: () => {
      process.exit(0);
    },
  });

  const handleSignal = () => {
    server.close();
    process.exit(0);
  };

  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
}
