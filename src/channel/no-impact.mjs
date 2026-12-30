// A generic statement that the reader has no impact or action is editorial padding. Check both post languages,
// regardless of the owner's interface language. The patterns deliberately name the reader or an empty action.
import { data } from '../i18n.mjs';
import { plainText, sanitizeHtml } from './text.mjs';

const ENGLISH = [
  "(?:this |it )?(?:changes|means) nothing for (?:you|the reader|them)",
  "(?:there (?:are|will be) )?no changes for (?:you|the reader|them)",
  "(?:for (?:you|the reader|them)[, ]+)?nothing (?:changes|will change|has changed)(?: for (?:you|the reader|them))?",
  "(?:this |it )?(?:does not|doesn['’]t|will not|won['’]t) (?:affect|concern) (?:you|the reader|them)",
  "(?:you (?:are|will be)|you['’]re) (?:not affected|unaffected)",
  "(?:this |it )?(?:is not|isn['’]t) relevant to (?:you|the reader|them)",
  "(?:this |it )?(?:has|makes) no (?:impact|difference) (?:on|to|for) (?:you|the reader|them)",
  "(?:for (?:you|the reader|them) nothing|nothing for (?:you|the reader|them))(?=\\s*[.!?…,:;]|$)",
  "(?:you (?:do not|don['’]t) (?:have|need) to do anything|you need not do anything|(?:there is |there['’]s )?nothing you need to do|you (?:do not|don['’]t) need to take any action|(?:there is |there['’]s |you have )?nothing to do(?! with)|nothing needs to be done|(?:there is |there['’]s )?no need to do anything|no action (?:is )?(?:needed|required|necessary))",
];
const RUSSIAN = data('channel.no_impact_patterns', [], { ORBIT_LANG: 'ru' });
const phrase = `(?:${[...ENGLISH, ...RUSSIAN].join('|')})`;
const bounded = `(?<![\\p{L}\\p{N}])${phrase}(?![\\p{L}\\p{N}])`;
// A bare case label may precede a colon in a list item. Mixed factual sentences are left for review.
const condition = data('channel.no_impact_condition', '(?!)', { ORBIT_LANG: 'ru' });
const conditionPrefix = `(?:${condition}|if [^.!?;:]+)[,:]\\s*`;
const standalone = new RegExp(`^(?:${conditionPrefix})?${phrase}[.!?…]*$`, 'iu');
const russianCase = data('channel.no_impact_case_label', '(?!)', { ORBIT_LANG: 'ru' });
const englishCase = "(?:people|those) (?:who|with|without) [^.!?;:]+|(?:[\\p{L}-]+ ){0,4}(?:users|holders|customers|advertisers)|(?:you )?(?:hold|keep|own|do not|don['’]t) [^.!?;:]+";
const caseLine = new RegExp(`^(?:${englishCase}|${russianCase}):\\s*${phrase}[.!?…]*$`, 'iu');
const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const normalized = (text) => plainText(text).replace(/\s+/gu, ' ').trim();

export const NO_IMPACT_RULE = 'Delete generic statements that nothing changes for the reader, no action is needed, or the news does not concern them, in any wording and anywhere in the post. Omit cases whose only answer is no impact. Keep real facts and constraints that change what someone can do (for example a service unavailable in the US). If there is neither a practical action nor a money effect, tell what happened and why it is interesting, then stop.';

export function noImpactPhrases(text) {
  const matches = plainText(text).split(/\n+/).flatMap((part) => normalized(part).match(new RegExp(bounded, 'giu')) || []);
  return [...new Set(matches)];
}

export function onlyNoImpact(text, isCase = false) {
  const shown = normalized(text);
  return standalone.test(shown) || (isCase && caseLine.test(shown));
}

export function noImpactComplaint(phrases) {
  return `${NO_IMPACT_RULE} Remove these phrases: ${phrases.join(' | ')}. Make only the deletions and minimal grammatical repairs. Preserve the remaining claims, dates, numbers, qualifiers and links. Do not add any facts, examples, opinions or advice.`;
}

// Work on sanitized HTML. A whole empty statement or case may be dropped even with inline markup. Within a mixed
// paragraph, only complete sentences in a single text node are removed; the first/last fragment beside a tag may
// belong to a larger sentence, so leave it alone. A mixed factual sentence stays for owner review.
function removeEmptyStatements(body) {
  const trimmed = body.replace(/<(p|li|blockquote|h[123])>([\s\S]*?)<\/\1>/gi, (whole, tag, content) => {
    if (onlyNoImpact(content, tag === 'li')) return '';
    const parts = content.split(/(<[^>]*>)/);
    const kept = parts.map((part, at) => {
      if (part.startsWith('<')) return part;
      const sentences = [...sentenceSegmenter.segment(part)];
      return sentences.filter(({ segment }, i) => {
        const complete = (i > 0 || at === 0) && (i < sentences.length - 1 || at === parts.length - 1);
        return !complete || !onlyNoImpact(segment);
      }).map(({ segment }) => segment).join('');
    });
    return `<${tag}>${kept.join('').trim()}</${tag}>`;
  });
  const cleaned = sanitizeHtml(trimmed, { rich: true });
  const substance = plainText(cleaned.replace(/<h[123]>[\s\S]*?<\/h[123]>/gi, '')).replace(/#[\p{L}\p{N}_]+/gu, '');
  return /\p{L}{2}/u.test(substance) && !onlyNoImpact(substance) ? cleaned : body;
}

// A reader pass may already have requested the one correction. If so, skip retrying the model and clean up directly.
export async function guardNoImpact(body, { rewrite, accept = () => true } = {}) {
  const phrases = noImpactPhrases(body);
  if (!phrases.length) return { body, phrases };
  if (rewrite) {
    const better = await rewrite(body, noImpactComplaint(phrases));
    if (better && accept(better) && noImpactPhrases(better).length <= phrases.length) body = better;
  }
  if (noImpactPhrases(body).length) {
    const cleaned = removeEmptyStatements(body);
    if (accept(cleaned)) body = cleaned;
  }
  return { body, phrases: noImpactPhrases(body) };
}
