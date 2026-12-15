const punctuation = /[\p{P}\p{Z}\s]+/gu;

export function normalizeModelId(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(punctuation, "");
}

function canonicalModelId(value: string): string {
  const withoutProvider = value
    .trim()
    .toLowerCase()
    .replace(/^.*[/:]/, "");
  const withoutDate = withoutProvider.replace(/[-_.](?:19|20)\d{2}(?:[-_.]?\d{2}){0,2}$/, "");
  return normalizeModelId(withoutDate);
}

function modelDate(value: string): string | undefined {
  const withoutProvider = value
    .trim()
    .toLowerCase()
    .replace(/^.*[/:]/, "");
  const match = withoutProvider.match(/[-_.](?:19|20)\d{2}(?:[-_.]?\d{2}){0,2}$/);
  return match?.[0].replace(/\D/g, "");
}

export function defaultSystemModelMatch(
  upstreamModelId: string,
  systemModelIds: readonly string[],
): string | undefined {
  const normalized = normalizeModelId(upstreamModelId);
  const exact = systemModelIds.filter((candidate) => normalizeModelId(candidate) === normalized);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return undefined;

  const canonical = canonicalModelId(upstreamModelId);
  if (!canonical) return undefined;
  const upstreamDate = modelDate(upstreamModelId);
  const canonicalMatches = systemModelIds.filter((candidate) => {
    if (canonicalModelId(candidate) !== canonical) return false;
    const candidateDate = modelDate(candidate);
    return !upstreamDate || !candidateDate || upstreamDate === candidateDate;
  });
  return canonicalMatches.length === 1 ? canonicalMatches[0] : undefined;
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  let current = new Array<number>(right.length + 1);
  for (let row = 1; row <= left.length; row += 1) {
    current[0] = row;
    for (let column = 1; column <= right.length; column += 1) {
      current[column] = Math.min(
        previous[column] + 1,
        current[column - 1] + 1,
        previous[column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1),
      );
    }
    [previous, current] = [current, previous];
  }
  return previous[right.length];
}

function similarity(query: string, candidate: string): number {
  if (query === candidate) return 1;
  const shorter = Math.min(query.length, candidate.length);
  const longer = Math.max(query.length, candidate.length);
  if (shorter < 3) return 0;
  if (query.includes(candidate) || candidate.includes(query)) {
    return 0.52 + (shorter / longer) * 0.35;
  }
  if (longer - shorter > Math.max(2, Math.floor(longer * 0.3))) return 0;
  return 1 - editDistance(query, candidate) / longer;
}

function tokenSimilarity(query: string, candidate: string): number {
  const queryTokens = query.split(punctuation).filter(Boolean);
  const candidateTokens = candidate.split(punctuation).filter(Boolean);
  if (queryTokens.length === 0 || candidateTokens.length === 0) return 0;
  const matched = queryTokens.filter((queryToken) =>
    candidateTokens.some(
      (candidateToken) =>
        candidateToken === queryToken ||
        (queryToken.length >= 3 && candidateToken.startsWith(queryToken)) ||
        (candidateToken.length >= 3 && queryToken.startsWith(candidateToken)) ||
        (queryToken.length >= 4 &&
          candidateToken.length >= 4 &&
          similarity(queryToken, candidateToken) >= 0.72),
    ),
  ).length;
  return matched / queryTokens.length;
}

export function rankModelMatches(
  query: string,
  candidates: readonly string[],
): { value: string; score: number }[] {
  const normalized = normalizeModelId(query);
  if (!normalized) return candidates.map((value) => ({ value, score: 0 }));
  const compactQuery = canonicalModelId(query);
  if (!compactQuery) return [];

  return candidates
    .map((value, index) => ({
      value,
      index,
      score:
        normalizeModelId(value) === normalized
          ? 1
          : Math.max(
              similarity(normalized, normalizeModelId(value)),
              similarity(compactQuery, canonicalModelId(value)),
              tokenSimilarity(query.toLowerCase(), value.toLowerCase()) * 0.86,
            ),
    }))
    .filter(({ score }) => score >= 0.5)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ value, score }) => ({ value, score }));
}
