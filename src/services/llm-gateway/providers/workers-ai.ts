/** Cloudflare Workers AI, used only as the free fallback for speech-to-text. */
import { Buffer } from 'node:buffer';
import { ProviderError, type TranscribeProvider } from '../types';

export class WorkersAiProvider implements TranscribeProvider {
  constructor(private ai: Ai) {}

  async transcribe(input: { model: string; audio: ArrayBuffer; language?: string }): Promise<{ text: string }> {
    try {
      const run = this.ai.run as unknown as (model: string, inputs: Record<string, unknown>) => Promise<{ text?: string }>;
      const out = await run(input.model, {
        audio: Buffer.from(input.audio).toString('base64'),
        ...(input.language ? { language: input.language } : {}),
      });
      return { text: (out.text ?? '').trim() };
    } catch (err) {
      throw new ProviderError(`workers-ai: ${err instanceof Error ? err.message : String(err)}`, 502);
    }
  }
}
