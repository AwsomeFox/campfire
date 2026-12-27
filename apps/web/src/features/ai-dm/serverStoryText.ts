import type { TFunction } from 'i18next';

/**
 * The server writes some lines of the AI's story as English sentences, and older stories have them
 * stored: why the AI stopped, what its provider answered, and the frame around an answer from the
 * rules. These are recognised here, so a reader in another language gets them too. A sentence that
 * is not here stays as it was written.
 */
const FIXED = [
  'toolError', 'budget', 'maxSteps', 'noNarration', 'loop', 'dispute', 'providerFailed', 'unsupported', 'withheld', 'truncated',
  'needsHelp', 'withheldByFilter', 'withheldByAi', 'noCredits', 'spendLimit', 'noModel', 'rateLimit', 'replyError',
] as const;

const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^AI provider stream idle for (?<ms>\d+)ms$/, 'idleAny'],
  [/^(?<provider>[^:]+): request timed out after (?<ms>\d+)ms$/, 'timedOut'],
  [/^(?<provider>[^:]+): stream idle for (?<ms>\d+)ms$/, 'idle'],
  [/^(?<provider>[^:]+): request aborted$/, 'requestAborted'],
  [/^(?<provider>[^:]+): stream aborted$/, 'streamAborted'],
  [/^(?<provider>[^:]+): network error$/, 'networkError'],
  [/^(?<provider>[^:]+): stream connection failed$/, 'streamFailed'],
  [/^(?<provider>[^:]+): connection closed before the response body was complete$/, 'closedEarly'],
  [/^(?<provider>[^:]+): the server answered, but with no usable reply$/, 'noReply'],
  [/^Model '(?<model>.+)' is not in the server admin's allowlist \((?<allowed>.+)\)\. The allowlist was tightened /, 'modelNotAllowed'],
  // The number, with the English name of the status behind it.
  [/^AI provider returned HTTP (?<status>\d{3}.*)$/, 'http'],
];

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\*Source: Campaign homebrew\*$/, 'sourceHomebrew'],
  [/^\*Source: Campaign homebrew · (?<credit>.+)\*$/, 'sourceHomebrewCredit'],
  [/^\*Source: (?<source>.+)\*$/, 'source'],
  [/^\[Open in compendium\]\((?<href>[^)]+)\)$/, 'open'],
  [/^Other matches: (?<names>.+)\.$/, 'others'],
  [/^No entry in \*\*(?<pack>.+)\*\* or your campaign's homebrew matches “(?<query>.*)”\.$/, 'noMatch'],
  [/^Try a broader term, the exact name \(e\.g\. a spell or condition\), or check the spelling\.$/, 'noMatchHint'],
  [/^This campaign has no rule system configured, so I can’t look up “(?<query>.*)” in a compendium\.$/, 'noSystem'],
  [/^A DM can pick a rule system in \*\*Campaign Settings → Rule system\*\* to scope /, 'noSystemHint'],
];

/** One sentence of the server about the AI, in the reader's language. */
export function serverStoryText(t: TFunction, text: string): string {
  if (!text) return text;
  const known = FIXED.find((key) => t(`aiStory.server.${key}`, { lng: 'en' }) === text);
  if (known) return t(`aiStory.server.${known}`);
  // "AI provider returned HTTP 429 Too Many Requests — The provider account has no …"
  const [what, why] = text.split(/ — (.*)/s);
  if (why && what.startsWith('AI provider ')) {
    return t('aiStory.server.because', { what: serverStoryText(t, what), why: serverStoryText(t, why) });
  }
  const reported = /^(AI provider reported an error in its reply): (.+)$/.exec(text);
  if (reported) return t('aiStory.server.withStatus', { what: serverStoryText(t, reported[1]), status: reported[2] });
  for (const [pattern, key] of PATTERNS) {
    const found = pattern.exec(text);
    if (found) return t(`aiStory.server.${key}`, { ...found.groups });
  }
  return text;
}

/** The server's answer from the rules. The rule itself stays in the words of its book. */
export function rulesAnswerText(t: TFunction, answer: string): string {
  return answer.split('\n').map((line, i) => {
    const name = i === 0 ? /^\*\*(?<name>.+)\*\* \*\((?<type>\w+)\)\*$/.exec(line)?.groups : undefined;
    if (name) return t('aiStory.rules.name', { name: name.name, type: t(`aiStory.rules.type.${name.type}`, { defaultValue: name.type }) });
    for (const [pattern, key] of RULES) {
      const found = pattern.exec(line);
      if (found) return t(`aiStory.rules.${key}`, { ...found.groups });
    }
    return line;
  }).join('\n');
}
