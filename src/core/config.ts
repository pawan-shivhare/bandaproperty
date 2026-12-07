import areasFile from '../../config/areas.json';
import capsFile from '../../config/caps.json';
import rulesFile from '../../config/rules.json';

export interface Area {
  slug: string;
  name: string;
  aliases: string[];
}

export const areas: Area[] = areasFile.areas;
export const rules = rulesFile;
export const caps = capsFile;

export function areaBySlug(slug: string): Area | undefined {
  return areas.find((a) => a.slug === slug);
}

/** Finds the area a free-text location belongs to ("Medical Line, Banda" → banda). */
export function areaForText(text: string | undefined): Area | undefined {
  if (!text) return undefined;
  const t = text.toLowerCase();
  // Prefer the most specific (longest) alias that appears in the text.
  let best: { area: Area; len: number } | undefined;
  for (const area of areas) {
    for (const alias of area.aliases) {
      if (t.includes(alias) && (!best || alias.length > best.len)) best = { area, len: alias.length };
    }
  }
  return best?.area;
}
