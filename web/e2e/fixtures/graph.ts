import { fileURLToPath } from 'node:url'
import type { APIRequestContext } from '@playwright/test'
import { e2eAuthHeaders } from './e2e-environment'

let providerID: string | undefined

export async function graphFixtureProvider(request: APIRequestContext) {
  if (providerID) return providerID
  const fixture = fileURLToPath(new URL('./timer-ai-provider.cjs', import.meta.url))
  const response = await request.post('/api/v1/ai-provider/custom', {
    headers: e2eAuthHeaders(),
    data: {
      display_name: `Graph test ACP ${process.pid}`,
      definition: { bin: process.execPath, acp_program: process.execPath, acp_args: [fixture, `--graph-fixture=${process.pid}`] },
    },
  })
  if (!response.ok()) {
    throw new Error(`Graph test ACP creation failed: ${response.status()} ${await response.text()}`)
  }
  const { aiProvider } = await response.json() as { aiProvider: { ai_provider_id: string } }
  providerID = aiProvider.ai_provider_id
  return providerID
}

type GraphFixture = {
  nodes: Array<Record<string, unknown>>
  edges: Array<Record<string, unknown>>
}

// Give Shell fixtures a Prompt Agent through a separate path from Start to End.
export function withGraphPrompt<Config extends GraphFixture>(config: Config, agentId: string): Config {
  const start = config.nodes.find(node => node.type === 'start' && !node.parentId)
  const end = config.nodes.find(node => node.type === 'end' && !node.parentId)
  if (!start || !end) throw new Error('A Graph test fixture needs a top-level Start and End')
  const prompt = {
    id: 'fixture-prompt',
    type: 'prompt',
    title: 'Fixture Prompt',
    config: { agentId, prompt: 'Confirm the test workspace is ready.' },
    layout: { x: 80, y: 350 },
  }
  return {
    ...config,
    nodes: [...config.nodes, prompt],
    edges: [
      ...config.edges,
      { id: 'fixture-start-prompt', sourceNodeId: start.id, targetNodeId: prompt.id },
      { id: 'fixture-prompt-end', sourceNodeId: prompt.id, targetNodeId: end.id },
    ],
  }
}
