import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { isInsideVSCode } from '../discovery';
import { loadInstructions } from '../instructions';
import { Link } from './link';
import { applyTool, createQuestion, describeAnswer, INSTRUCTIONS, TOOLS } from './tools';

/** Right after VSCode starts, the extension may not be ready yet, so wait only for that long */
const STARTUP_WAIT_MS = 5000;
/** During a long wait, the interval for sending progress so Claude Code does not treat us as unresponsive */
const KEEPALIVE_MS = 60_000;
const CLOSED = 'The pane is not open right now. Carry on without it.';

/** esbuild replaces this with the version in package.json */
declare const VERSION: string;

async function main(): Promise<void> {
  const cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const insideVSCode = isInsideVSCode();

  // Standard input closes when Claude Code exits
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('close', () => process.exit(0));

  const link = new Link(cwd, insideVSCode);
  const deadline = Date.now() + (insideVSCode ? STARTUP_WAIT_MS : 0);
  while (!(await link.connect()) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  const server = new Server(
    { name: 'side-panel', version: VERSION },
    {
      capabilities: { tools: { listChanged: true } },
      // Say nothing if the extension is not running
      instructions: link.connected ? loadInstructions(INSTRUCTIONS) : undefined,
    },
  );

  // Once the tools are available, do not withdraw them even if a window reload briefly drops the connection
  let available = link.connected;
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: available ? TOOLS : [] }));

  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal, sendNotification }) => {
    const args = params.arguments ?? {};

    const ask = async (): Promise<string> => {
      const question = createQuestion(link.state, args);
      link.state.questions.push(question);
      if (!(await link.publish())) {
        link.state.questions = link.state.questions.filter((q) => q !== question);
        return 'The pane is not open right now. Ask in the chat instead.';
      }
      const progressToken = params._meta?.progressToken;
      let progress = 0;
      const keepalive = setInterval(() => {
        if (progressToken === undefined) return;
        const notification = { progressToken, progress: ++progress, message: 'Waiting for the user to answer' };
        void sendNotification({ method: 'notifications/progress', params: notification }).catch(() => {});
      }, KEEPALIVE_MS);
      try {
        const answer = await link.waitForAnswer(question.id, signal);
        if (answer === 'gone') return 'The pane was closed before an answer arrived. Ask in the chat instead.';
        // Never reaches Claude: the SDK drops responses to cancelled requests. The instructions cover timeouts instead.
        if (signal.aborted && answer) link.answeredLate(question, answer); // so an answer that raced with the cancel is not lost
        return answer ? describeAnswer(answer) : 'No answer yet.';
      } finally {
        clearInterval(keepalive);
      }
    };

    try {
      let result: string;
      if (params.name === 'ask_user') {
        result = await ask();
      } else {
        result = applyTool(link.state, params.name, args, cwd);
        if (!(await link.publish())) result = CLOSED;
      }
      const messages = signal.aborted ? [] : link.takeMessages();
      if (messages.length) void link.publish(); // Show in the pane what was delivered
      return { content: [{ type: 'text', text: [result, ...messages].join('\n\n') }] };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: (e as Error).message }] };
    }
  });

  link.onConnectedChange = (connected) => {
    if (!connected || available) return;
    available = true;
    void server.sendToolListChanged().catch(() => {});
  };

  await server.connect(new StdioServerTransport());
  if (insideVSCode) link.keepConnected(); // Outside VS Code there is nothing to connect to, and nothing to wait for
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
