/**
 * knowledge: a small keyword index over knowledge/*.md.
 * The buyer agent gets only the 1–2 sections relevant to the latest message, which keeps prompts
 * small enough for free-tier token limits.
 */
import { KNOWLEDGE_PENDING_VERIFY, KNOWLEDGE_SECTIONS, type KnowledgeSection } from './docs.generated';

export type { KnowledgeSection };

const STOP = new Set(['hai', 'hain', 'kya', 'aur', 'the', 'and', 'for', 'kaise', 'kitna', 'kitni', 'mein', 'main', 'aap', 'koi', 'karna', 'karte', 'hota', 'hoti', 'liye', 'wala', 'wali', 'bhi', 'se', 'ko', 'ka', 'ki', 'ke']);

export function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9ऀ-ॿ]+/)
    .filter((w) => w.length >= 3 && !STOP.has(w));
}

export class KnowledgeService {
  private indexed: { section: KnowledgeSection; strong: Set<string>; body: Set<string> }[];

  constructor(sections: KnowledgeSection[] = KNOWLEDGE_SECTIONS) {
    this.indexed = sections.map((section) => ({
      section,
      strong: new Set([...section.keywords.flatMap((k) => [k, ...tokens(k)]), ...tokens(section.heading)]),
      body: new Set(tokens(section.body)),
    }));
  }

  /** The k sections that best match the text (keywords count 3×, body words 1×). */
  relevant(text: string, k = 2): KnowledgeSection[] {
    const words = tokens(text);
    if (!words.length) return [];
    const lower = text.toLowerCase();
    return this.indexed
      .map((e) => {
        let score = 0;
        for (const w of words) {
          if (e.strong.has(w)) score += 3;
          else if (e.body.has(w)) score += 1;
        }
        // multi-word keywords ("stamp duty", "dakhil kharij")
        for (const kw of e.section.keywords) if (kw.includes(' ') && lower.includes(kw)) score += 3;
        return { section: e.section, score };
      })
      .filter((s) => s.score >= 3)
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
      .map((s) => s.section);
  }

  /** Text block for a prompt. */
  render(sections: KnowledgeSection[]): string {
    return sections.map((s) => `### ${s.heading}\n${s.body}`).join('\n\n');
  }

  pendingVerification(): string[] {
    return KNOWLEDGE_PENDING_VERIFY;
  }
}
