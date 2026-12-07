/** Cloudflare Workers AI, used only as the free fallback for speech-to-text. */
import { Buffer } from 'node:buffer';
import { ProviderError, type ProviderTranscribeInput, type ProviderTranscribeOutput, type TranscribeProvider } from '../types';

export class WorkersAiProvider implements TranscribeProvider {
  constructor(private ai: Ai) {}

  async transcribe(input: ProviderTranscribeInput): Promise<ProviderTranscribeOutput> {
    type Out = {
      text?: string;
      transcription_info?: { duration?: number };
      segments?: { start: number; end: number; text: string; words?: { word: string; start: number; end: number }[] }[];
    };
    try {
      const run = this.ai.run as unknown as (model: string, inputs: Record<string, unknown>) => Promise<Out>;
      const out = await run(input.model, {
        audio: Buffer.from(input.audio).toString('base64'),
        ...(input.language ? { language: input.language } : {}),
      });
      const result: ProviderTranscribeOutput = { text: (out.text ?? '').trim() };
      if (input.timestamps) {
        result.segments = (out.segments ?? []).map((s) => ({ start: s.start, end: s.end, text: s.text.trim() }));
        result.words = (out.segments ?? []).flatMap((s) => s.words ?? []).map((w) => ({ word: w.word.trim(), start: w.start, end: w.end })).filter((w) => w.word);
        if (typeof out.transcription_info?.duration === 'number') result.duration = out.transcription_info.duration;
      }
      return result;
    } catch (err) {
      throw new ProviderError(`workers-ai: ${err instanceof Error ? err.message : String(err)}`, 502);
    }
  }
}
