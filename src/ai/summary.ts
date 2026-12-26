import { formatCount } from '../engine/scoring.js';
import type {
  BatterStats,
  BowlerStats,
  InningsScoreboard,
  MatchScoreboard,
  OverSummary,
} from '../engine/types.js';
import { verifyNumericGrounding } from './ask.js';
import type { LlmClient } from './llm.js';

export interface InningsSummaryFacts {
  innings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  overs: string;
  runRate: number;
  runRateText: string;
  target: number | null;
  topScorer: {
    name: string;
    runs: number;
    balls: number;
    fours: number;
    sixes: number;
  } | null;
  bestBowler: {
    name: string;
    wickets: number;
    runsConceded: number;
    overs: string;
    economy: number;
    economyText: string;
  } | null;
  bestOver: {
    over: number;
    runs: number;
    wickets: number;
  } | null;
  resultText: string | null;
}

export interface InningsSummary {
  matchId: string;
  cycle: number;
  innings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  scoreLine: string;
  highlights: [string, string, string];
  facts: InningsSummaryFacts;
  source: 'llm' | 'template';
}

const MAX_SUMMARY_CACHE_SIZE = 100;
const summaryCache = new Map<string, InningsSummary>();

function setCachedSummary(key: string, summary: InningsSummary): void {
  if (summaryCache.size >= MAX_SUMMARY_CACHE_SIZE) {
    const firstKey = summaryCache.keys().next().value;
    if (firstKey !== undefined) {
      summaryCache.delete(firstKey);
    }
  }
  summaryCache.set(key, summary);
}

function pickTopScorer(batters: Record<string, BatterStats>): InningsSummaryFacts['topScorer'] {
  const list = Object.values(batters);
  if (list.length === 0) return null;
  list.sort((a, b) => b.runs - a.runs || a.balls - b.balls || a.name.localeCompare(b.name));
  const top = list[0];
  return {
    name: top.name,
    runs: top.runs,
    balls: top.balls,
    fours: top.fours,
    sixes: top.sixes,
  };
}

function pickBestBowler(bowlers: Record<string, BowlerStats>): InningsSummaryFacts['bestBowler'] {
  const list = Object.values(bowlers).filter((b) => b.legalBalls > 0 || b.runsConceded > 0);
  if (list.length === 0) return null;
  list.sort(
    (a, b) =>
      b.wickets - a.wickets ||
      a.runsConceded - b.runsConceded ||
      a.economy - b.economy ||
      a.name.localeCompare(b.name),
  );
  const best = list[0];
  return {
    name: best.name,
    wickets: best.wickets,
    runsConceded: best.runsConceded,
    overs: best.overs,
    economy: best.economy,
    economyText: best.economy.toFixed(2),
  };
}

function pickBestOver(oversList: OverSummary[]): InningsSummaryFacts['bestOver'] {
  if (oversList.length === 0) return null;
  const sorted = [...oversList].sort(
    (a, b) => b.runs - a.runs || a.wickets - b.wickets || a.over - b.over,
  );
  const top = sorted[0];
  return {
    over: top.over,
    runs: top.runs,
    wickets: top.wickets,
  };
}

/**
 * Computes every innings summary metric strictly from the pure scoring engine state.
 */
export function computeInningsSummaryFacts(
  scoreboard: MatchScoreboard,
  inningsNum: 1 | 2,
): InningsSummaryFacts | null {
  const inn: InningsScoreboard | null =
    inningsNum === 1 ? scoreboard.innings1 : scoreboard.innings2;
  if (!inn) return null;
  if (inn.legalBalls === 0 && inn.runs === 0 && !inn.isComplete) return null;

  return {
    innings: inningsNum,
    battingTeam: inn.battingTeam,
    bowlingTeam: inn.bowlingTeam,
    runs: inn.runs,
    wickets: inn.wickets,
    overs: inn.overs,
    runRate: inn.runRate,
    runRateText: inn.runRate.toFixed(2),
    target: inn.target,
    topScorer: pickTopScorer(inn.batters),
    bestBowler: pickBestBowler(inn.bowlers),
    bestOver: pickBestOver(inn.oversList),
    resultText: inningsNum === 2 ? scoreboard.resultText : null,
  };
}

export function buildTemplateInningsSummary(
  matchId: string,
  cycle: number,
  facts: InningsSummaryFacts,
): InningsSummary {
  const scoreLine = `${facts.battingTeam} posted ${facts.runs}/${facts.wickets} in ${facts.overs} overs (RR ${facts.runRateText}).`;

  const highlight1 =
    facts.innings === 2 && facts.resultText
      ? `${facts.battingTeam} finished on ${facts.runs}/${facts.wickets} (${facts.overs} overs, RR ${facts.runRateText}) — ${facts.resultText}`
      : facts.innings === 2 && facts.target !== null
        ? `${facts.battingTeam} finished on ${facts.runs}/${facts.wickets} in ${facts.overs} overs chasing ${facts.target} (RR ${facts.runRateText}).`
        : `${facts.battingTeam} posted ${facts.runs}/${facts.wickets} in ${facts.overs} overs at a run rate of ${facts.runRateText}.`;

  const highlight2 = facts.topScorer
    ? `${facts.topScorer.name} top-scored with ${facts.topScorer.runs} off ${formatCount(facts.topScorer.balls, 'ball')} (${formatCount(facts.topScorer.fours, 'four')}, ${formatCount(facts.topScorer.sixes, 'six', 'sixes')}).`
    : `${facts.battingTeam} scored ${formatCount(facts.runs, 'run')} in innings ${facts.innings}.`;

  const highlight3 =
    facts.bestBowler && facts.bestOver
      ? `${facts.bestBowler.name} led the bowling with ${facts.bestBowler.wickets}/${facts.bestBowler.runsConceded} (${facts.bestBowler.overs} overs); over ${facts.bestOver.over} yielded ${formatCount(facts.bestOver.runs, 'run')}.`
      : facts.bestBowler
        ? `${facts.bestBowler.name} led the bowling with ${facts.bestBowler.wickets}/${facts.bestBowler.runsConceded} in ${facts.bestBowler.overs} overs.`
        : facts.bestOver
          ? `Over ${facts.bestOver.over} was the highest-scoring over with ${formatCount(facts.bestOver.runs, 'run')}.`
          : `${facts.bowlingTeam} conceded ${formatCount(facts.runs, 'run')} across ${facts.overs} overs.`;

  return {
    matchId,
    cycle,
    innings: facts.innings,
    battingTeam: facts.battingTeam,
    bowlingTeam: facts.bowlingTeam,
    scoreLine,
    highlights: [highlight1, highlight2, highlight3],
    facts,
    source: 'template',
  };
}

/**
 * Produces an innings summary with exactly 3 highlight bullets.
 * Every statistic is computed in code; optional LLM phrasing is verified with
 * verifyNumericGrounding() before acceptance, falling back to templates otherwise.
 */
export async function generateInningsSummary(
  matchId: string,
  cycle: number,
  facts: InningsSummaryFacts,
  llm?: LlmClient,
): Promise<InningsSummary> {
  // Key cache by statistical innings signature (not cycle) so repeating 20-script loops do not
  // burn hundreds of daily LLM calls on identical completed innings.
  const cacheKey = [
    matchId,
    facts.innings,
    facts.battingTeam,
    facts.runs,
    facts.wickets,
    facts.overs,
    facts.topScorer?.name ?? '',
    facts.topScorer?.runs ?? 0,
    facts.bestBowler?.name ?? '',
    facts.bestBowler?.wickets ?? 0,
  ].join(':');
  const cached = summaryCache.get(cacheKey);
  if (cached) {
    return { ...cached, cycle };
  }

  const template = buildTemplateInningsSummary(matchId, cycle, facts);

  const summaryRole = llm?.isConfigured('batch')
    ? ('batch' as const)
    : llm?.isConfigured('interactive')
      ? ('interactive' as const)
      : null;

  if (!llm || !summaryRole) {
    setCachedSummary(cacheKey, template);
    return template;
  }

  try {
    const res = await llm.complete({
      role: summaryRole,
      jsonMode: true,
      maxTokens: 1024,
      temperature: 0.2,
      timeoutMs: 4500,
      systemPrompt:
        'You summarize a cricket innings into 3 short highlight sentences. Use ONLY facts and numbers explicitly present in the JSON object. Do not invent any players, teams, or numbers. Reply with JSON: {"highlights":["...","...","..."]}.',
      userPrompt: JSON.stringify({ facts }),
    });

    if (res?.text) {
      const parsed = JSON.parse(res.text) as { highlights?: unknown };
      if (Array.isArray(parsed.highlights) && parsed.highlights.length === 3) {
        const cleaned = parsed.highlights.map((item) =>
          typeof item === 'string' ? item.trim() : '',
        );
        if (cleaned.every((item) => item.length > 0 && item.length <= 220)) {
          const combined = cleaned.join(' ');
          if (verifyNumericGrounding(combined, facts as unknown as Record<string, unknown>)) {
            const groundedSummary: InningsSummary = {
              ...template,
              highlights: [cleaned[0], cleaned[1], cleaned[2]],
              source: 'llm',
            };
            setCachedSummary(cacheKey, groundedSummary);
            return groundedSummary;
          }
        }
      }
    }
  } catch {
    // Fall back deterministically to verified template highlights
  }

  setCachedSummary(cacheKey, template);
  return template;
}

export async function buildMatchSummaries(
  scoreboard: MatchScoreboard,
  llm?: LlmClient,
): Promise<InningsSummary[]> {
  const summaries: InningsSummary[] = [];

  if (scoreboard.innings1.isComplete) {
    const facts1 = computeInningsSummaryFacts(scoreboard, 1);
    if (facts1) {
      summaries.push(await generateInningsSummary(scoreboard.matchId, scoreboard.cycle, facts1, llm));
    }
  }

  if (scoreboard.innings2?.isComplete) {
    const facts2 = computeInningsSummaryFacts(scoreboard, 2);
    if (facts2) {
      summaries.push(await generateInningsSummary(scoreboard.matchId, scoreboard.cycle, facts2, llm));
    }
  }

  return summaries;
}

export function clearSummaryCache(): void {
  summaryCache.clear();
}
