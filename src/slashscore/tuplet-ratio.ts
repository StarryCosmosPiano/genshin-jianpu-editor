import { standardTupletDenominator } from "../score/score";
export { approximateFraction as slashFraction } from "../common/fraction";

export interface SlashTupletRatio {
  ratioNumerator?: number;
  ratioDenominator?: number;
}

export function isSlashTupletRatio(count: number, normal: number): boolean {
  return Number.isInteger(count) && count >= 2 && count <= 9 && normal === standardTupletDenominator(count);
}

export function tupletScale(ratio?: SlashTupletRatio | null): number {
  return (ratio?.ratioDenominator ?? 2) / (ratio?.ratioNumerator ?? 3);
}

export function tupletPrefix(ratio: SlashTupletRatio): string {
  const count = ratio.ratioNumerator ?? 3, normal = ratio.ratioDenominator ?? 2;
  if (!isSlashTupletRatio(count, normal))
    throw new Error(`连音比例 ${count}:${normal} 无法写入原生简谱。`);
  return count === 3 && normal === 2 ? "" : `@${count}:${normal} `;
}

/** The optional prefix belongs to the delimiter. Its digits and trailing
 * space are never score pitches or duration symbols. */
export function readTupletPrefix(text: string, from: number):
(Required<SlashTupletRatio> & { end: number; error?: string }) | null {
  if (text[from] !== "@") return null;
  const match = /^@(\d+):(\d+) ?/.exec(text.slice(from));
  const ratioNumerator = Number(match?.[1]), ratioDenominator = Number(match?.[2]);
  const end = from + (match?.[0].length ?? 1);
  if (!match || !isSlashTupletRatio(ratioNumerator, ratioDenominator)) {
    const token = match?.[0].trim() ?? "@";
    return { ratioNumerator, ratioDenominator, end,
      error: `连音比例 ${token} 无法写入原生简谱，请使用标准比例，如 @5:4、@6:4、@7:4 或 @9:8。` };
  }
  return { ratioNumerator, ratioDenominator, end };
}
