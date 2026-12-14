/**
 * 24 — MCP client, Floo: a Deuz loop using a hosted remote MCP server.
 *
 * Floo (https://getfloo.com) runs agents' web apps in production: hosting,
 * Postgres, sign-in for people and agents, scheduled jobs, file storage,
 * secrets and logs. Its MCP server is remote (Streamable HTTP), so there is
 * nothing to install or spawn: `createMcpClient` connects to
 * https://api.getfloo.com/mcp with the user's Floo API key as a Bearer token,
 * `listTools()` shows what the server publishes (list_orgs, list_apps,
 * create_app, plan_deploy, list_deploys, get_logs, set_env_var, and more),
 * and the same live client is handed to `generateText`, which merges its
 * tools into the run under the `floo` namespace. The connection is built by
 * hand, so `close()` is ours: it runs in a `finally`.
 */
import { generateText } from '@deuz-sdk/core';
import { createAnthropic } from '@deuz-sdk/core/anthropic';
import { createMcpClient } from '@deuz-sdk/core/mcp';

const flooKey = process.env.FLOO_KEY;
if (!flooKey) {
  console.error('Set FLOO_KEY in your environment first (a Floo API key: https://getfloo.com/docs/guides/mcp).');
  process.exit(1);
}
const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error('Set ANTHROPIC_API_KEY in your environment first.');
  process.exit(1);
}
const anthropic = createAnthropic({ apiKey }); // app layer owns the keys

// Floo also accepts OAuth instead of a Bearer key; see the OAuth section of
// the MCP module docs. A static key is the short path for a script or a job.
const floo = await createMcpClient({
  transport: {
    type: 'http',
    url: 'https://api.getfloo.com/mcp',
    headers: { Authorization: `Bearer ${flooKey}` },
  },
});

try {
  console.log('1) tools/list: what Floo publishes, as a ToolSet for your own loop');
  for (const [name, served] of Object.entries(await floo.listTools('floo'))) {
    console.log(`   ${name}: ${served.description}`);
  }

  console.log('\n2) generateText: the model calls Floo tools through the live client');
  const result = await generateText({
    model: anthropic('claude-opus-4-8'),
    messages: [
      {
        role: 'user',
        content:
          'List my Floo organizations and the apps in them, then summarize what is deployed. Do not create, change or deploy anything.',
      },
    ],
    maxSteps: 6,
    // A live client is borrowed by the run, not owned by it: the run merges
    // and hot-refreshes its tools, and `close()` below stays ours.
    mcp: [{ client: floo, namespace: 'floo' }],
    onStepFinish: (step) => {
      for (const call of step.toolCalls) {
        console.log(`  -> ${call.toolName}(${JSON.stringify(call.args)})`);
      }
      for (const res of step.toolResults) {
        console.log(`  <- ${res.isError ? 'ERROR' : 'ok'}: ${JSON.stringify(res.result)}`);
      }
    },
  });

  console.log(`\n${result.text}`);
  console.log(`\nsteps=${result.steps?.length ?? 1} tokens=${result.usage.totalTokens}`);
} finally {
  await floo.close();
}
