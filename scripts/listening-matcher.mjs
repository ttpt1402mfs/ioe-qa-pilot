/**
 * Deterministic blank-to-transcript matcher for IOE listening fill-in-the-blank games
 * (e.g. "Tái tạo san hô"). Solves out-of-order preloaded audio lists using visible
 * prompt text + DOM input maxLength + audio transcripts.
 */

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'is', 'are', 'was', 'were',
  'be', 'and', 'or', 'for', 'with', 'that', 'this', 'it', 'by', 'as', 'from',
]);

function normalizeWord(token) {
  return String(token || '')
    .toLowerCase()
    .replace(/^[^a-z0-9']+|[^a-z0-9']+$/g, '');
}

function tokenizePlain(text) {
  return String(text || '')
    .replace(/[-–—]/g, ' ')
    .split(/\s+/)
    .map(normalizeWord)
    .filter(Boolean);
}

/**
 * Parse a visible question containing underscores (e.g. "can help _____nt major").
 * Returns prefix/suffix letters attached to the blank and left/right anchor tokens.
 */
export function parseBlankPrompt(promptText) {
  const cleaned = String(promptText || '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const blankRe = /([A-Za-z0-9']*)_{2,}([A-Za-z0-9']*)/;
  const match = blankRe.exec(cleaned);
  if (!match) {
    return {
      found: false,
      prefix: '',
      suffix: '',
      leftTokens: tokenizePlain(cleaned),
      rightTokens: [],
      allTokens: tokenizePlain(cleaned),
    };
  }
  const before = cleaned.slice(0, match.index);
  const after = cleaned.slice(match.index + match[0].length);
  const leftTokens = tokenizePlain(before);
  const rightTokens = tokenizePlain(after);
  return {
    found: true,
    prefix: match[1].toLowerCase(),
    suffix: match[2].toLowerCase(),
    leftTokens,
    rightTokens,
    allTokens: [...leftTokens, ...rightTokens],
  };
}

function scoreTranscriptMatch(parsedPrompt, transcriptText) {
  const tTokens = tokenizePlain(transcriptText);
  if (tTokens.length === 0) return 0;
  const tSet = new Set(tTokens);
  let score = 0;

  for (const tok of parsedPrompt.allTokens) {
    if (tSet.has(tok)) {
      score += STOP_WORDS.has(tok) ? 1 : 3;
    }
  }

  // Bonus for matching immediate left/right anchor words around the blank
  const left1 = parsedPrompt.leftTokens[parsedPrompt.leftTokens.length - 1];
  const left2 = parsedPrompt.leftTokens[parsedPrompt.leftTokens.length - 2];
  const right1 = parsedPrompt.rightTokens[0];
  const right2 = parsedPrompt.rightTokens[1];

  for (let i = 0; i < tTokens.length; i += 1) {
    if (left1 && tTokens[i] === left1) score += 2.5;
    if (right1 && tTokens[i] === right1) score += 2.5;
    if (left2 && left1 && tTokens[i] === left2 && tTokens[i + 1] === left1) score += 4;
    if (right1 && right2 && tTokens[i] === right1 && tTokens[i + 1] === right2) score += 4;
  }

  return score;
}

function extractMissingPart(word, prefix, suffix) {
  const w = normalizeWord(word);
  if (prefix && !w.startsWith(prefix)) return null;
  if (suffix && !w.endsWith(suffix)) return null;
  if (w.length < prefix.length + suffix.length) return null;
  return w.slice(prefix.length, suffix ? w.length - suffix.length : undefined);
}

function scoreCandidateAtIndex(tTokens, idx, parsedPrompt, maxLength) {
  const word = tTokens[idx];
  const missing = extractMissingPart(word, parsedPrompt.prefix, parsedPrompt.suffix);
  if (!missing) return null;

  const hasLen = Number.isInteger(maxLength) && maxLength > 0;
  if (hasLen && missing.length !== maxLength) return null;

  let score = 1;
  const left1 = parsedPrompt.leftTokens[parsedPrompt.leftTokens.length - 1];
  const left2 = parsedPrompt.leftTokens[parsedPrompt.leftTokens.length - 2];
  const right1 = parsedPrompt.rightTokens[0];
  const right2 = parsedPrompt.rightTokens[1];

  if (left1 && idx > 0 && tTokens[idx - 1] === left1) score += 10;
  if (left2 && idx > 1 && tTokens[idx - 2] === left2) score += 5;
  if (right1 && idx + 1 < tTokens.length && tTokens[idx + 1] === right1) score += 10;
  if (right2 && idx + 2 < tTokens.length && tTokens[idx + 2] === right2) score += 5;

  // Slightly penalize words that already appear in the prompt if no anchor matched
  if (score === 1 && parsedPrompt.allTokens.includes(word)) score -= 0.5;

  return { answer: missing, fullWord: word, score };
}

function findMultiWordCandidate(tTokens, parsedPrompt, maxLength) {
  if (!Number.isInteger(maxLength) || maxLength <= 0) return null;
  const left1 = parsedPrompt.leftTokens[parsedPrompt.leftTokens.length - 1];
  const right1 = parsedPrompt.rightTokens[0];
  let best = null;

  for (let i = 0; i < tTokens.length; i += 1) {
    for (let span = 2; span <= 3 && i + span <= tTokens.length; span += 1) {
      const joined = tTokens.slice(i, i + span).join(' ');
      const missing = extractMissingPart(joined, parsedPrompt.prefix, parsedPrompt.suffix);
      if (!missing || missing.length !== maxLength) continue;
      let score = 2;
      if (left1 && i > 0 && tTokens[i - 1] === left1) score += 10;
      if (right1 && i + span < tTokens.length && tTokens[i + span] === right1) score += 10;
      if (!best || score > best.score) {
        best = { answer: missing, fullWord: joined, score };
      }
    }
  }
  return best;
}

/**
 * Create a plausible student spelling mistake of the exact same length for controlled QA.
 */
export function makePlausibleMistake(answer) {
  const s = String(answer || '');
  if (s.length === 0) return '';
  const swapMap = { a: 'e', e: 'a', i: 'e', o: 'u', u: 'o', s: 'c', c: 's', t: 'd', d: 't' };
  const idx = s.length > 2 ? Math.floor(s.length / 2) : s.length - 1;
  const ch = s[idx].toLowerCase();
  const repl = swapMap[ch] || (ch === 'x' ? 'z' : 'x');
  return `${s.slice(0, idx)}${repl}${s.slice(idx + 1)}`;
}

/**
 * Match a visible prompt + maxLength against one or more audio transcripts.
 */
export function matchListeningBlank({
  promptText,
  maxLength = 0,
  transcripts = [],
  intentionalError = false,
}) {
  const parsed = parseBlankPrompt(promptText);
  const normalizedList = (Array.isArray(transcripts) ? transcripts : [])
    .map((item, idx) =>
      typeof item === 'string'
        ? { id: `t${idx + 1}`, url: '', text: item }
        : {
            id: item?.id ?? `t${idx + 1}`,
            url: item?.url || item?.source || '',
            text: String(item?.text || ''),
          }
    )
    .filter((item) => item.text.trim().length > 0);

  let bestOverall = null;

  for (const item of normalizedList) {
    const tScore = scoreTranscriptMatch(parsed, item.text);
    const tTokens = tokenizePlain(item.text);
    let bestWord = null;

    for (let i = 0; i < tTokens.length; i += 1) {
      const cand = scoreCandidateAtIndex(tTokens, i, parsed, maxLength);
      if (cand && (!bestWord || cand.score > bestWord.score)) {
        bestWord = cand;
      }
    }

    const multi = findMultiWordCandidate(tTokens, parsed, maxLength);
    if (multi && (!bestWord || multi.score > bestWord.score)) {
      bestWord = multi;
    }

    if (!bestWord) continue;
    const combinedScore = tScore * 2 + bestWord.score;
    if (!bestOverall || combinedScore > bestOverall.combinedScore) {
      bestOverall = {
        answer: bestWord.answer,
        fullWord: bestWord.fullWord,
        matchedId: item.id,
        matchedUrl: item.url,
        matchedTranscript: item.text,
        transcriptScore: Number(tScore.toFixed(2)),
        wordScore: Number(bestWord.score.toFixed(2)),
        combinedScore: Number(combinedScore.toFixed(2)),
      };
    }
  }

  if (!bestOverall) {
    return {
      found: false,
      answer: '',
      expectedAnswer: '',
      intentionalError: false,
      reason: 'No transcript word matched prompt anchors and maxLength.',
    };
  }

  const finalAnswer = intentionalError
    ? makePlausibleMistake(bestOverall.answer)
    : bestOverall.answer;

  return {
    found: true,
    answer: finalAnswer,
    expectedAnswer: bestOverall.answer,
    fullWord: bestOverall.fullWord,
    intentionalError: Boolean(intentionalError),
    matchedId: bestOverall.matchedId,
    matchedUrl: bestOverall.matchedUrl,
    matchedTranscript: bestOverall.matchedTranscript,
    confidence: bestOverall.wordScore >= 10 ? 'high' : bestOverall.wordScore >= 5 ? 'medium' : 'low',
    scores: {
      transcript: bestOverall.transcriptScore,
      word: bestOverall.wordScore,
      combined: bestOverall.combinedScore,
    },
  };
}
