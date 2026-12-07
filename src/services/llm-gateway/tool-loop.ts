/**
 * A small agent loop: ask the model, run the tools it calls, feed results back, repeat.
 * Capped at maxSteps; after that the model must answer without tools.
 */
import { z } from 'zod';
import type { LlmGateway } from './index';
import type { ChatMessage, ToolSpec } from './types';

export interface AgentTool<A = any> {
  name: string;
  description: string;
  input: z.ZodType<A>;
  run(args: A): Promise<unknown>;
}

export interface ToolLoopResult {
  reply: string;
  steps: number;
  toolsUsed: string[];
}

export async function runToolLoop(
  llm: LlmGateway,
  opts: { task: string; messages: ChatMessage[]; tools: AgentTool[]; maxSteps: number },
): Promise<ToolLoopResult> {
  const specs: ToolSpec[] = opts.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: toolSchema(t.input),
  }));
  const convo = [...opts.messages];
  const toolsUsed: string[] = [];

  for (let step = 0; step < opts.maxSteps; step++) {
    const res = await llm.chat({ task: opts.task, messages: convo, tools: specs });
    if (!res.toolCalls.length) return { reply: res.text.trim(), steps: step, toolsUsed };

    convo.push({ role: 'assistant', content: res.text || null, toolCalls: res.toolCalls });
    for (const call of res.toolCalls) {
      toolsUsed.push(call.name);
      const result = await runOne(opts.tools, call.name, call.args);
      convo.push({ role: 'tool', toolCallId: call.id, name: call.name, content: JSON.stringify(result ?? { ok: true }) });
    }
  }
  const final = await llm.chat({ task: opts.task, messages: convo, tools: specs, toolChoice: 'none' });
  return { reply: final.text.trim(), steps: opts.maxSteps, toolsUsed };
}

async function runOne(tools: AgentTool[], name: string, args: unknown): Promise<unknown> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return { error: `Unknown tool "${name}". Available: ${tools.map((t) => t.name).join(', ')}` };
  const parsed = tool.input.safeParse(args ?? {});
  if (!parsed.success) return { error: `Invalid arguments for ${name}: ${z.prettifyError(parsed.error)}` };
  try {
    return await tool.run(parsed.data);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function toolSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  return rest;
}
