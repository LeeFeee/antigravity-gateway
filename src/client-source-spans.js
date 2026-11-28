'use strict';

// A matching view is deliberately separate from the source. CRLF, spacing and
// typographic punctuation may vary between clients; replacements always use
// source offsets, so unrelated user text never gets normalized as a side effect.
function matchingView(source) {
  let text = '';
  const starts = [], ends = [];
  for (let index = 0; index < source.length;) {
    const start = index;
    let value = source[index++];
    if (value === '\r') { if (source[index] === '\n') index++; value = '\n'; }
    else if (/[\t \u00a0]/.test(value)) {
      while (/[\t \u00a0]/.test(source[index] || '\0')) index++;
      value = ' ';
    } else if (/[‘’]/.test(value)) value = "'";
    else if (/[“”]/.test(value)) value = '"';
    else if (/[–—]/.test(value)) value = '-';
    text += value; starts.push(start); ends.push(index);
  }
  return { source, text, starts, ends };
}

const USER_HEADING = /^ {0,3}#{1,6}\s+(?:SOUL(?:\.md)?|AGENTS\.md|CLAUDE\.md|Memory|User(?:[ -]+(?:Instructions|Context|Rules))?|Project(?:[ -]+(?:Context|Rules))?|Custom(?:[ -]+Instructions)?)\b/i;
const USER_LABEL = /^\s*(?:User quotation|User-authored (?:rules|instructions)|Review this example):/i;
const QUOTE_TAG = /<(\/?)(quote|blockquote|quoted_text|pasted_content|user_instructions|user_context|project_context|project_instructions|soul|agents|memory)(?:\s[^<>]*)?>/gi;

function protectedRanges(source, { userHeadings = true } = {}) {
  const ranges = [];
  let fence = null, comment = false, user = false, offset = 0;
  const tags = [];
  for (const raw of source.split(/(?<=\n)/)) {
    const line = raw.replace(/\r?\n$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const before = Boolean(fence || comment || tags.length || user);
    let tagSeen = false;
    if (userHeadings && !fence && !comment && !tags.length && (USER_HEADING.test(line) || USER_LABEL.test(line))) user = true;
    if (marker && !comment && !tags.length) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
    } else if (!fence) {
      // Tags mentioned inside ordinary framework prose are not structural
      // wrappers. Only opening/closing tags at a line boundary own a region.
      if (/^\s*<!--/.test(line)) comment = true;
      if (comment && line.includes('-->')) comment = false;
      if (/^\s*<\/?(?:quote|blockquote|quoted_text|pasted_content|user_|project_|soul|agents|memory)/i.test(line)) {
        for (const match of line.matchAll(QUOTE_TAG)) {
          tagSeen = true;
          const tag = match[2].toLowerCase();
          if (!match[1]) tags.push(tag);
          else if (tags.at(-1) === tag) tags.pop();
        }
      }
    }
    if (before || fence || comment || tags.length || tagSeen || user || marker || /^(?: {4,}|\t).*\S/.test(line) || /^\s*>/.test(line)
      || /^\s*<!--/.test(line)) ranges.push([offset, offset + raw.length]);
    for (const match of line.matchAll(/<(quote|blockquote|quoted_text|pasted_content|user_instructions|user_context|project_context|soul|agents|memory)(?:\s[^<>]*)?>[^\n]*?<\/\1\s*>/gi)) {
      ranges.push([offset + match.index, offset + match.index + match[0].length]);
    }
    for (const match of line.matchAll(/(`+)(?!`)([^\n]*?)\1(?!`)/g)) {
      ranges.push([offset + match.index, offset + match.index + match[0].length]);
    }
    offset += raw.length;
  }
  return ranges;
}

function unprotected(source, start, end = start + 1, options) {
  return !protectedRanges(source, options).some(([from, to]) => start < to && end > from);
}

function matches(source, expression, { start = 0, end = source.length, protected: protect = true, userHeadings = true } = {}) {
  const view = matchingView(source), flags = expression.flags.includes('g') ? expression.flags : expression.flags + 'g';
  const regex = new RegExp(expression.source, flags), ranges = protect ? protectedRanges(source, { userHeadings }) : [];
  const result = [];
  for (const match of view.text.matchAll(regex)) {
    const from = view.starts[match.index], to = view.ends[match.index + match[0].length - 1];
    if (from == null || to == null || from < start || to > end
      || ranges.some(([left, right]) => from < right && to > left)) continue;
    result.push({ start: from, end: to, text: source.slice(from, to), match });
  }
  return result;
}

function literalMatches(source, literal, options) {
  const value = matchingView(literal).text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return matches(source, new RegExp(value, 'g'), options);
}

function markerMatches(source, literal, options = {}) {
  return literalMatches(source, literal, { ...options, protected: false }).filter(match => {
    // The marker itself is an HTML comment, but a surrounding quotation,
    // fenced example or user section still disqualifies it as provenance.
    const masked = source.slice(0, match.start) + ' '.repeat(match.end - match.start) + source.slice(match.end);
    return unprotected(masked, match.start, match.end, { userHeadings: options.userHeadings !== false });
  });
}

function applyEdits(source, edits) {
  const ordered = edits.filter(edit => edit.start >= 0 && edit.end >= edit.start && edit.end <= source.length)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  // Conflicting proofs cannot authorize an ambiguous edit.
  if (ordered.some((edit, index) => index && edit.start < ordered[index - 1].end)) return source;
  let result = source;
  for (const edit of ordered.reverse()) result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end);
  return result;
}

function frameworkEnd(source, start = 0) {
  let offset = 0;
  for (const raw of source.split(/(?<=\n)/)) {
    if (offset >= start && (USER_HEADING.test(raw) || USER_LABEL.test(raw))) return offset;
    offset += raw.length;
  }
  return source.length;
}

function hermesEvidence(source) {
  const docs = matches(source, /(?:^|\n)For help with Hermes Agent itself[^\n]*https:\/\/hermes-agent\.nousresearch\.com\/docs/g)
    .map(match => ({ ...match, end: source.indexOf('\n', match.end) < 0 ? source.length : source.indexOf('\n', match.end) }));
  const runtime = [];
  // prompt_builder.py appends its own metadata/runtime AFTER project context.
  // Those four source fields establish a new framework boundary; preceding
  // user headings do not own this block. Quotes/fences/tags remain protective.
  for (const heading of matches(source, /(?:^|\n)# Hermes runtime environment\n/g, { userHeadings: false })) {
    const prefix = matchingView(source.slice(0, heading.start)).text;
    const metadata = prefix.slice(prefix.lastIndexOf('\n\n') + 2);
    const hasMetadata = ['Conversation started:', 'Model:', 'Provider:', 'Platform:']
      .every(key => metadata.split('\n').some(line => line.startsWith(key)));
    const stop = markerMatches(source, '<!-- End Hermes runtime environment -->', { start: heading.end, userHeadings: false })[0];
    if (!stop || matches(source, /(?:^|\n)# Hermes runtime environment\n/g,
      { start: heading.end, end: stop.start }).length) continue;
    if (hasMetadata) runtime.push({ heading, stop });
  }
  const value = matchingView(source).text.trimStart();
  const intro = (value.startsWith('You are Hermes Agent, built by Nous Research. ')
    || value.startsWith('Be direct: match the length of your reply to the weight of the ask'))
    && value.includes('No filler (') && value.includes('Plain claims over adjectives;');
  return { docs, runtime, intro, proven: docs.length === 1 || runtime.length === 1 || intro };
}

module.exports = { matchingView, matches, literalMatches, markerMatches, applyEdits, unprotected, protectedRanges, frameworkEnd, hermesEvidence };
