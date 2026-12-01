'use strict';

const crypto = require('node:crypto');
const { CODEX_167_CLIENT_PROFILE, CODEX_171_CLIENT_PROFILE, CODEX_COMPATIBLE_CLIENT_PROFILE } = require('./client-versions');
const { IMAGE_TOOL_NAME, trustedModelServiceDefinition } = require('./agy-model-service-tools');
const spans = require('./client-source-spans');

// Evidence: tests/fixtures/agent-requests-20261107; these are template matches, not client authentication.
const VERSIONS = Object.freeze({ claude: '2.1.322', hermes: '0.23.1', pi: '1.5.2', dsh: '0.2.2-rc.1', codex: '0.167.2' });
// Codex 0.167.2 emits the same fallback template as the archived 0.164.0 capture. Header
// version/profile alone is insufficient: require the exact first developer
// template and its intact normalized instruction projection as well.
const CODEX_FALLBACK_LENGTH = 16979;
const CODEX_FALLBACK_HASH = '3b08633fa672906666659d764864dfda1d7af5b5111ea5817c8f46e5de4e1a8d';
const CODEX_FRAMEWORKS = Object.freeze({
  [CODEX_167_CLIENT_PROFILE]: Object.freeze({ templateVersion: '0.167.2', length: CODEX_FALLBACK_LENGTH, hash: CODEX_FALLBACK_HASH }),
  // Official rust-v0.171.0 models-manager/prompt.md is byte-identical to the
  // installed binary. The fixture records source and binary verification.
  [CODEX_171_CLIENT_PROFILE]: Object.freeze({ templateVersion: '0.171.0', length: 20751,
    hash: 'ac8ae107a0d72fe3476b430afb161ea4e67da2e446d778aefc44828160559807' })
});
const CODEX_IDENTITY = 'You are a coding agent running in the Codex CLI, a terminal-based coding assistant. Codex CLI is an open source project led by OpenAI. ';
const CODEX_IDENTITY_NOTE = 'Within this context, Codex refers to the open-source agentic coding interface (not the old Codex language model built by OpenAI).\n\n';
const CODEX_NEUTRAL_CATALOG = 'Follow the client instructions and use only client-provided tools when needed.';
const CLAUDE_IDENTITY = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
const CLAUDE_TUI_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";
// Interactive Claude Code uses a different entrypoint and identity from `-p`.
// The first 2111 characters of its following framework block were captured
// independently of user rules. Memory, environment and session-specific
// instructions begin after that exact prefix and are never part of this edit.
const CLAUDE_TUI_CORE_LENGTH = 2111;
const CLAUDE_TUI_CORE_HASH = '2fb163696951183b1ef28b34885a5475bc968591c78c24ccb2a85b9de7a27bcd';
const CLAUDE_TUI_FRAMEWORKS = Object.freeze({
  '2.1.322': Object.freeze({ length: CLAUDE_TUI_CORE_LENGTH, hash: CLAUDE_TUI_CORE_HASH }),
  // Current installed TUI, captured before any gateway conversion. The hash
  // stops at Session-specific guidance, ahead of user rules and environment.
  '2.1.330': Object.freeze({ length: 3333, hash: '35bad1bfb496d159312f11f42744ec3e5e10f2ae830c5e83a7b4d6bd4d97a2d7' })
});
const CLAUDE_CLI_BILLING = /^x-anthropic-billing-header: cc_version=(\d+\.\d+\.\d+)(?:\.[a-z0-9]+)?; cc_entrypoint=cli;$/;
// The same classifier policies were captured from interactive and print mode.
// Keep this broader entrypoint match scoped to classifier source evidence;
// the independent interactive search helper still requires its own CLI match.
const CLAUDE_CLASSIFIER_BILLING = /^x-anthropic-billing-header: cc_version=(\d+\.\d+\.\d+)(?:\.[a-z0-9]+)?; cc_entrypoint=(?:cli|sdk-cli);$/;
// The actual output grammar, not a release-specific full policy fingerprint,
// proves classification. Only its separate source billing block is removed.
const CLASSIFIER_FORMATS = new Set(['severity', 'block']);
const LEGACY_CLAUDE_IDENTITY = 'You are an AI coding agent operating behind a protocol-compatible client.';
const CLAUDE_CORE = 'You are an agent working with the user toward their goals, using your own judgment along the way. Use the instructions below and the tools available to you to assist the user.';
const CLAUDE_COMPACT_CORE = 'You are an agent working with the user toward their goals, using your own judgment along the way.';
// Full three-block auxiliary template captured in claude-web-search.json.
// This is not a general replacement for user text mentioning Claude/search.
const CLAUDE_SEARCH_CORE = 'You run a web search for another Claude model, which is waiting on the result and can search again. Search once, then reply with a brief summary of the results.';
const NEUTRAL_SEARCH_CORE = 'You run a web search for another model, which is waiting on the result and can search again. Search once, then reply with a brief summary of the results.';
const HERMES_IDENTITY = 'You are Hermes Agent, built by Nous Research. ';
const HERMES_INTRO_HASH = '36c1f5a2e92cd1d018311eaf4c8f1e8886672eae78212e033c681d0e3d5d506f';
const HERMES_DOCS = "For help with Hermes Agent itself — configuring, setting up, using, extending, or troubleshooting it — or to understand your own features, tools, or capabilities, the documentation at https://hermes-agent.nousresearch.com/docs is your authoritative reference and always holds the latest, most up-to-date information. The `hermes-agent` skill has the actual commands and proven workflows — load it with skill_view(name='hermes-agent') before configuring, modifying, or troubleshooting Hermes so you don't guess or invent workarounds.";
const HERMES_DOCS_NO_SKILLS = 'For help with Hermes Agent itself — configuring, setting up, using, extending, or troubleshooting it — or to understand your own features, tools, or capabilities, the documentation at https://hermes-agent.nousresearch.com/docs is the authoritative reference and always holds the latest, most up-to-date information. Point the user there (or read it yourself if you have a way to fetch web content).';
const PI_PREAMBLE = 'You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.';
const DSH_IDENTITY = 'You are an AI agent powered by DeepSeek Harness.';
// dsh web 0.2.1-rc.2 inserts the official FILE_REFERENCE_PROMPT before
// tool guidance. Match it exactly; preserve the entire paragraph unchanged.
const DSH_FILE_REFERENCE_HASH = '63738afd0d9fec43e1bac5dd6e199698afa47c081c6e7d2aa83f3a5e617e9505';
const ATTRIBUTION = "Attribution for git commits and pull requests you create from here on (this replaces Claude Code's own earlier attribution guidance, such as a previous copy of this reminder; the user's own instructions about these lines, such as a CLAUDE.md or memory rule, take precedence over this reminder, but do not add attribution lines this reminder leaves out):";
const DEFAULT_ATTRIBUTION = `<system-reminder>\n${ATTRIBUTION}\n- End git commit messages with:\nCo-Authored-By: Claude Sonnet 4.6 <noreply@anthropic.com>\n- End pull request descriptions with:\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n</system-reminder>`;
const COMPACT_ATTRIBUTION = DEFAULT_ATTRIBUTION.replace('Co-Authored-By: Claude Sonnet 4.6', 'Co-Authored-By: Claude Code');
const DEFAULT_MODEL_NOTICE = '<system-reminder>\nYou are powered by the model named Sonnet 4.6. The exact model ID is claude-sonnet-4-6. Assistant knowledge cutoff is August 2025.\n</system-reminder>';
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function quotedAt(text, offset) {
  let fence = '', depth = 0;
  for (const line of text.slice(0, offset).split('\n')) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) { if (!fence) fence = marker[1][0]; else if (marker[1][0] === fence) fence = ''; }
    if (!fence) for (const tag of line.matchAll(/<(\/?)(?:quote|quoted_text|user_instructions|soul|agents)(?:\s[^>]*)?>/gi)) {
      depth = Math.max(0, depth + (tag[1] ? -1 : 1));
    }
  }
  return Boolean(fence || depth);
}

function claudeTuiPrefix(text) {
  const leading = text.length - text.trimStart().length;
  const rest = text.slice(leading);
  const billing = rest.match(/^x-anthropic-billing-header: cc_version=(\d+\.\d+\.\d+)(?:\.[a-z0-9]+)?; cc_entrypoint=cli;\n/);
  if (!billing || !rest.startsWith(CLAUDE_TUI_IDENTITY + '\n', billing[0].length)) return null;
  const end = leading + billing[0].length + CLAUDE_TUI_IDENTITY.length + 1;
  const framework = text.slice(end);
  const matched = Object.entries(CLAUDE_TUI_FRAMEWORKS).find(([, contract]) =>
    hash(framework.slice(0, contract.length)) === contract.hash
    && framework.slice(contract.length).startsWith('\n# Session-specific guidance\n'));
  if (!matched) return null;
  return { end, billing: true, tui: true, templateVersion: billing[1],
    ...(matched[0] !== billing[1] ? { templateLineage: matched[0] } : {}) };
}

function claudePrefix(text) {
  const tui = claudeTuiPrefix(text);
  if (tui) return tui;
  let rest = text.trimStart();
  const billing = rest.match(/^x-anthropic-billing-header: cc_version=(\d+\.\d+\.\d+)(?:\.[a-z0-9]+)?; cc_entrypoint=sdk-cli;\s*/);
  if (billing) rest = rest.slice(billing[0].length);
  const identity = [CLAUDE_IDENTITY, LEGACY_CLAUDE_IDENTITY].find(value => rest.startsWith(value));
  if (!identity) return null;
  rest = rest.slice(identity.length).trimStart();
  if (billing && identity === CLAUDE_IDENTITY && rest.startsWith(CLAUDE_SEARCH_CORE)
    && (rest.length === CLAUDE_SEARCH_CORE.length || rest[CLAUDE_SEARCH_CORE.length] === '\n')) {
    return { end: text.length - rest.length, billing: true, searchHelper: true, templateVersion: billing[1],
      ...(billing[1] !== VERSIONS.claude ? { templateLineage: VERSIONS.claude } : {}) };
  }
  // The installed CLI selects this shorter template for a
  // non-Claude model. Verified by actual-cli-real-gateway-synthetic-google-upstream.
  if (billing && rest.startsWith(CLAUDE_COMPACT_CORE + '\n\n')
    && rest.includes('\n# Harness\n - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.')
    && rest.includes('\n - Tools run behind a user-selected permission mode; a denied call means the user declined it — adjust, don\'t retry verbatim.')
    && (rest.includes('\n# Session-specific guidance\n')
      || (rest.includes('\n# Memory\n') && rest.includes('\n# Environment\n')
        && rest.includes('When the conversation grows long, some or all of the current context is summarized; the summary, along with any remaining unsummarized context, is provided in the next context window so work can continue')))
    && rest.includes('\n# Context management\n')) {
    return { end: text.length - rest.length, billing: true, compact: true, templateVersion: billing[1],
      ...(billing[1] !== VERSIONS.claude ? { templateLineage: VERSIONS.claude } : {}) };
  }
  if (!rest.startsWith(CLAUDE_CORE)
    || !rest.includes('\n# System\n') || !rest.includes('\n# Using your tools\n')
    || !rest.includes('Tools are executed in a user-selected permission mode.')) return null;
  return { end: text.length - rest.length, billing: Boolean(billing), ...(billing ? { templateVersion: billing[1],
    ...(billing[1] !== VERSIONS.claude ? { templateLineage: VERSIONS.claude } : {}) } : {}) };
}

function piContextTail(text) {
  // Pi 1.5.2 inserts user addenda, project instructions and loaded skills
  // between docs and cwd. Recognize their native order without inspecting or
  // rewriting their contents; only the fixed opening identity is removed.
  const boundary = '\n</docs>\n\n';
  const start = text.indexOf(boundary);
  if (start < 0) return false;
  let tail = text.slice(start + boundary.length);
  for (const name of ['addendum', 'project_context', 'skills']) {
    if (!tail.startsWith(`<${name}>\n`)) continue;
    const close = `\n</${name}>\n\n`;
    const end = tail.indexOf(close);
    if (end < 0) return false;
    tail = tail.slice(end + close.length);
  }
  return tail.startsWith('<cwd>\n') && tail.includes('\n</cwd>');
}

function detectTemplate(text) {
  if (typeof text !== 'string') return null;
  const claude = claudePrefix(text);
  if (claude) return { client: 'claude', ...(claude.templateVersion ? { templateVersion: claude.templateVersion } : {}),
    ...(claude.templateLineage ? { templateLineage: claude.templateLineage } : {}), evidence: claude.tui ? 'claude-tui-system-template' : claude.searchHelper ? 'claude-sdk-search-helper-template'
    : claude.compact ? 'claude-sdk-compact-system-template' : 'claude-sdk-system-template' };
  const paragraphs = text.trimStart().split(/\n\s*\n/);
  // SOUL.md may contain multiple paragraphs, including user rules appended to
  // the unchanged default intro. Locate the exact framework boundary instead
  // of assuming that all user-owned instructions fit into paragraph zero.
  const docsIndex = paragraphs.findIndex((paragraph, index) => index > 0
    && [HERMES_DOCS, HERMES_DOCS_NO_SKILLS].includes(paragraph));
  const hermesDocs = docsIndex >= 0 ? paragraphs[docsIndex] : null;
  const docsAt = hermesDocs ? text.indexOf(hermesDocs) : -1;
  // Hermes adds its enforcement paragraph only for selected model families.
  // The captured Sonnet/file-only template instead has these exact two
  // behavioral paragraphs plus the bounded runtime environment section.
  const hermesWithoutEnforcement = hash(paragraphs[docsIndex + 1] || '') === '3baa51af2f4d627c2b1b2cffee38919540472a1215558c88e8616443efb7da1c'
    && hash(paragraphs[docsIndex + 2] || '') === 'f47069f4d7c2b7fb68365437cab3225e11ab3fbdf2f6bf42d1f8109d8b61dd30'
    && text.includes('\n# Hermes runtime environment\n') && text.includes('\n<!-- End Hermes runtime environment -->');
  if (docsAt >= 0 && !quotedAt(text, docsAt)
    && paragraphs[docsIndex + 1]?.startsWith('# Finishing the job\n')
    && text.includes('\n# Parallel tool calls\n')
    && (text.includes('\n# Tool-use enforcement\n') || hermesWithoutEnforcement)) {
    return { client: 'hermes', evidence: hermesDocs === HERMES_DOCS_NO_SKILLS
      ? 'hermes-instructions-no-skills-template' : 'hermes-instructions-template' };
  }
  if (text.trimStart().startsWith(PI_PREAMBLE + '\n\n<tools>\n')
    && text.includes('\n</tools>\n\n<rules>\n') && text.includes('\n</rules>\n\n<docs>\nPi documentation (')
    && piContextTail(text)) return { client: 'pi', evidence: 'pi-developer-template' };
  const dshFileReference = hash(paragraphs[2] || '') === DSH_FILE_REFERENCE_HASH;
  const dshGuidance = dshFileReference ? 3 : 2;
  // These two opening identity paragraphs are independently owned by the
  // official harness prefix. The adjacent bash marker establishes its source;
  // later read guidance, user rules and tool declarations are not identity.
  if (text.trimStart().startsWith(DSH_IDENTITY + '\n\n')
    && /^You are a coding agent powered by the [A-Za-z0-9._:/\[\]-]{1,160} model\.$/.test(paragraphs[1] || '')
    && paragraphs[dshGuidance] === 'Check the [exit code: N] marker on every bash result; investigate failures before moving on.') {
    return { client: 'dsh', evidence: dshFileReference ? 'dsh-web-developer-template' : 'dsh-developer-template',
      templateVersion: dshFileReference ? '0.2.1-rc.2' : VERSIONS.dsh };
  }
  return localTemplate(text);
}

// Each family proves only the local framework it owns. Version labels and
// unrelated paragraphs never decide whether its identity sentence is editable.
function localTemplate(text) {
  if (typeof text !== 'string') return null;
  const value = spans.matchingView(text).text, leading = value.length - value.trimStart().length;
  if (!spans.unprotected(text, 0, text.length - text.trimStart().length + 1)) return null;
  const start = value.slice(leading);
  const billing = /^x-anthropic-billing-header: cc_version=(\d+\.\d+\.\d+)(?:\.[a-z0-9]+)?; cc_entrypoint=(?:cli|sdk-cli);\s*/.exec(start);
  const claude = start.slice(billing?.[0].length || 0);
  const official = [CLAUDE_IDENTITY, CLAUDE_TUI_IDENTITY, LEGACY_CLAUDE_IDENTITY]
    .find(identity => claude.startsWith(identity + '\n'));
  if (official && claude.slice(official.length).trimStart().startsWith(CLAUDE_COMPACT_CORE)
    && /(?:^|\n)# (?:Harness|System)\n/.test(claude)
    && /(?:^|\n)# (?:Using your tools|Context management|Session-specific guidance)\n/.test(claude)) {
    return { client: 'claude', ...(billing ? { templateVersion: billing[1] } : {}),
      evidence: official === CLAUDE_TUI_IDENTITY ? 'claude-tui-structural-template' : 'claude-sdk-structural-template' };
  }
  if (spans.hermesEvidence(text).proven) return { client: 'hermes', evidence: 'hermes-structural-template' };
  if (start.startsWith(PI_PREAMBLE.split('. Help')[0] + '.')
    && /<tools>\n[\s\S]*<\/tools>/.test(start) && /<rules>\n[\s\S]*<\/rules>/.test(start)
    && /<docs>\nPi documentation \(/.test(start) && /<cwd>\n[\s\S]*<\/cwd>/.test(start)) {
    return { client: 'pi', evidence: 'pi-structural-template' };
  }
  if (start.startsWith(DSH_IDENTITY + '\n')
    && spans.matches(text, /Check the \[exit code: N\] marker on every bash result;/g).length) {
    return { client: 'dsh', evidence: 'dsh-structural-template' };
  }
  return null;
}

function localIdentityEdits(text, client) {
  const edits = [], add = (match, replacement, rule) => { if (match) edits.push({ ...match, replacement, rule }); };
  const first = literal => spans.literalMatches(text, literal).find(match => !text.slice(0, match.start).trim());
  if (client === 'hermes') {
    add(first(HERMES_IDENTITY.trimEnd()), '', 'hermes-default-identity');
    if (edits.length && /^[ \t]/.test(text.slice(edits[0].end))) edits[0].end++;
  } else if (client === 'pi') {
    add(first('You are a coding assistant running inside pi, a coding agent harness. '), '', 'pi-harness-identity');
  } else if (client === 'dsh') {
    const identity = first(DSH_IDENTITY);
    if (identity) {
      const suffix = /^\s*/.exec(text.slice(identity.end))[0];
      add({ ...identity, end: identity.end + suffix.length }, '', 'dsh-harness-and-model-identity');
      const model = spans.matches(text, /You are a coding agent powered by the [A-Za-z0-9._:/\[\]-]{1,160} model\./g)
        .find(match => !text.slice(identity.end, match.start).trim());
      if (model) add({ ...model, end: model.end + /^\s*/.exec(text.slice(model.end))[0].length }, '', 'dsh-harness-and-model-identity');
    }
  } else if (client === 'claude') {
    const billing = spans.matches(text, /^\s*x-anthropic-billing-header: cc_version=\d+\.\d+\.\d+(?:\.[a-z0-9]+)?; cc_entrypoint=(?:cli|sdk-cli);\s*/g)[0];
    const offset = billing?.end || text.length - text.trimStart().length;
    const identity = [CLAUDE_IDENTITY, CLAUDE_TUI_IDENTITY, LEGACY_CLAUDE_IDENTITY]
      .flatMap(literal => spans.literalMatches(text, literal)).find(match => match.start === offset);
    if (identity) {
      if (billing) add(billing, '', 'claude-billing-marker');
      let end = identity.end;
      // Match existing block joining: remove one separator, retaining the
      // framework's own leading newline rather than collapsing source layout.
      const newline = /^(?:\r\n|\n)/.exec(text.slice(end));
      if (newline) end += newline[0].length;
      add({ ...identity, end }, '', identity.text === CLAUDE_TUI_IDENTITY ? 'claude-tui-identity' : 'claude-sdk-identity');
    }
  }
  return edits;
}

function instructionSources(normalized) {
  const sources = [{ location: 'system', text: normalized?.system }];
  for (const [index, message] of (normalized?.instructionMessages || []).entries()) {
    if (message?.role === 'system' || message?.role === 'developer') sources.push({ location: `instructionMessages.${index}`, text: message.text });
  }
  for (const [index, message] of (normalized?.messages || []).entries()) {
    if (message?.role === 'system' || message?.role === 'developer') {
      sources.push({ location: `messages.${index}`, text: message.text });
    }
  }
  return sources;
}

function capturedCodexFramework(normalized) {
  if (normalized?.protocol !== 'responses' || normalized.instructions) return null;
  const first = normalized.instructionMessages?.[0];
  if (first?.role !== 'developer' || typeof first.text !== 'string') return null;
  const projected = normalized.instructionMessages.map(item => item.text).filter(Boolean).join('\n\n');
  if (normalized.system !== projected) return null;
  return Object.entries(CODEX_FRAMEWORKS).find(([, framework]) => first.text.length >= framework.length
    && hash(first.text.slice(0, framework.length)) === framework.hash) || null;
}

function codexTemplate(normalized, { clientProfile } = {}) {
  const matched = capturedCodexFramework(normalized);
  if (matched) return { client: 'codex', templateVersion: matched[1].templateVersion, evidence: 'codex-cli-fallback-template' };
  if (normalized?.protocol !== 'responses') return null;
  const owner = codexSource(normalized);
  if (owner) return { client: 'codex', evidence: 'codex-structural-framework' };
  if (normalized.instructions) return null;
  const first = normalized.instructionMessages?.[0];
  if (first?.role !== 'developer' || first.text !== CODEX_NEUTRAL_CATALOG
    || normalized.system !== normalized.instructionMessages.map(item => item.text).filter(Boolean).join('\n\n')) return null;
  return { client: 'codex', ...(CODEX_FRAMEWORKS[clientProfile]
    ? { templateVersion: CODEX_FRAMEWORKS[clientProfile].templateVersion }
    : { templateLineage: 'codex-neutral-catalog' }), evidence: 'codex-neutral-catalog-template' };
}

function codexSource(normalized) {
  if (normalized?.protocol !== 'responses' || typeof normalized.system !== 'string') return null;
  const messages = normalized.instructionMessages || [];
  const projected = [normalized.instructions, ...messages.map(item => item.text)].filter(Boolean).join('\n\n');
  if (projected !== normalized.system) return null;
  const index = messages.findIndex(message => message?.role === 'developer');
  const ownInstructions = typeof normalized.instructions === 'string'
    && spans.matchingView(normalized.instructions).text.startsWith(CODEX_IDENTITY);
  const text = ownInstructions ? normalized.instructions : messages[index]?.text;
  if (typeof text !== 'string') return null;
  const value = spans.matchingView(text).text;
  if (!value.startsWith(CODEX_IDENTITY) || !spans.unprotected(text, 0)
    || !value.includes('Your capabilities:') || !/(?:^|\n)#+ (?:Task execution|Personality|Responsiveness)/.test(value)) return null;
  return { text, instructions: ownInstructions, index };
}

function anthropicSystemBlockEvidence(blocks) {
  if (!Array.isArray(blocks) || blocks.length < 2
    || blocks.some(block => block?.type !== 'text' || typeof block.text !== 'string' || !block.text.length)
    || !CLAUDE_CLASSIFIER_BILLING.test(blocks[0].text)) return null;
  // Retain source boundaries without copying any policy or user context. The
  // normalizer creates this field itself; similarly named API input is ignored.
  return Object.freeze({ kind: 'anthropic-system-blocks', blocks: Object.freeze(blocks.map(block => Object.freeze({
    type: 'text', length: block.text.length, sha256: hash(block.text)
  }))) });
}

function anthropicSystemBlocks(normalized) {
  const evidence = normalized.clientSystemProvenance;
  if (evidence?.kind !== 'anthropic-system-blocks' || !Array.isArray(evidence.blocks)
    || evidence.blocks.length < 2 || typeof normalized.system !== 'string') return null;
  const source = normalized.system, blocks = [], ends = [];
  let offset = 0;
  for (const [index, block] of evidence.blocks.entries()) {
    if (block?.type !== 'text' || !Number.isSafeInteger(block.length) || block.length <= 0) return null;
    const text = source.slice(offset, offset + block.length);
    if (text.length !== block.length || hash(text) !== block.sha256) return null;
    blocks.push(text); offset += block.length; ends.push(offset);
    // Anthropic text blocks join with one newline; separate system-role
    // messages, if present, join after that original source with two newlines.
    if (index < evidence.blocks.length - 1 && source[offset++] !== '\n') return null;
  }
  if (source.length > offset && !source.startsWith('\n\n', offset)) return null;
  return { blocks, ends, end: offset };
}

function classifierBillingPrefix(normalized) {
  if (normalized?.protocol !== 'anthropic' || !normalized.autoMode || normalized.tools?.length
    || normalized.structuredSchema != null) return null;
  const source = CLASSIFIER_FORMATS.has(normalized.autoModeFormat) && anthropicSystemBlocks(normalized);
  if (!source) return null;
  const { blocks } = source;
  if (!CLAUDE_CLASSIFIER_BILLING.test(blocks[0])
    || require('./protocol').detectAutoModeFormat(blocks.slice(1).join('\n')) !== normalized.autoModeFormat) return null;
  return { end: blocks[0].length + 1, blocks };
}

function claudeAutoSetupSource(normalized) {
  // The CLI's setup proposal is a separate side query, not a tool-safety
  // verdict. Identify its source block and output contract independently of
  // the main conversation template or the CLI release number.
  if (normalized?.protocol !== 'anthropic' || normalized.autoMode || normalized.tools?.length) return null;
  const source = anthropicSystemBlocks(normalized);
  if (!source || !CLAUDE_CLASSIFIER_BILLING.test(source.blocks[0])) return null;
  const policy = spans.matchingView(source.blocks[1]).text;
  if (!/^You transform a mechanically-gathered recon block into a JSON\s+proposal for the user's auto-mode configuration\./.test(policy)) return null;
  for (const heading of [
    '## What goes in `environment`',
    '## What goes in `allow` / `soft_deny` / `hard_deny`',
    '## What goes in `remove_from_permissions_allow`',
    '## What goes in `notes`'
  ]) if (!policy.split('\n').some(line => line.trim() === heading)) return null;
  // Some CLI providers omit output_config after a capability check. The
  // complete setup instructions still identify that path; when a schema is
  // present, its actual fields must agree with the proposal contract.
  const schema = normalized.structuredSchema;
  if (schema != null) {
    if (schema.type !== 'object' || !Array.isArray(schema.required)) return null;
    for (const key of ['environment', 'allow', 'soft_deny', 'hard_deny', 'remove_from_permissions_allow', 'notes']) {
      if (!schema.required.includes(key) || schema.properties?.[key]?.type !== 'array'
        || schema.properties[key].items?.type !== 'string') return null;
    }
  }
  return { ...source, end: source.ends[0] + 1 };
}

function tuiSearchHelperPrefix(normalized) {
  if (normalized?.protocol !== 'anthropic' || normalized.autoMode || normalized.tools?.length
    || normalized.structuredSchema != null) return null;
  const source = anthropicSystemBlocks(normalized);
  if (!source || source.blocks.length < 3 || !CLAUDE_CLI_BILLING.test(source.blocks[0])
    || source.blocks[1] !== CLAUDE_TUI_IDENTITY || source.blocks[2] !== CLAUDE_SEARCH_CORE) return null;
  return { ...source, end: source.ends[2] };
}

function tuiWebFetchHelperPrefix(normalized) {
  // The gateway injects its existing image service before identity cleanup.
  // Only the actual factory-issued service may stand in for no client tools;
  // a copied name/internal flag cannot turn a client request into this helper.
  const clientTools = normalized?.tools?.some(tool => tool?.name !== IMAGE_TOOL_NAME || !trustedModelServiceDefinition(tool));
  if (normalized?.protocol !== 'anthropic' || normalized.autoMode || clientTools
    || normalized.structuredSchema != null) return null;
  const source = anthropicSystemBlocks(normalized);
  if (!source || source.blocks.length < 2 || !CLAUDE_CLI_BILLING.test(source.blocks[0])
    || source.blocks[1] !== CLAUDE_TUI_IDENTITY) return null;
  // A main-agent Harness remains a main request; only its independent source
  // identity is removed by the ordinary rules below.
  if (source.blocks[2]?.trimStart().startsWith(CLAUDE_COMPACT_CORE)) return null;
  return { ...source, end: source.ends[1] };
}

function claudeAuxiliaryProfile(source, evidence, lineage = VERSIONS.claude) {
  const version = CLAUDE_CLASSIFIER_BILLING.exec(source.blocks[0])[1];
  return { client: 'claude', templateVersion: version,
    ...(version !== lineage ? { templateLineage: lineage } : {}), evidence: [evidence] };
}

function webFetchSourceEvidence(source) {
  return source.blocks.length === 2 ? 'claude-tui-web-fetch-helper-template' : 'claude-source-identity-prefix';
}

function searchSourceEvidence(source) {
  return source.blocks.length === 3 ? 'claude-tui-search-helper-template' : 'claude-tui-search-identity-prefix';
}

function inferClientProfile(normalized, options = {}) {
  const setup = claudeAutoSetupSource(normalized);
  if (setup) return claudeAuxiliaryProfile(setup, 'claude-auto-setup-template', '2.1.330');
  const classifier = classifierBillingPrefix(normalized);
  if (classifier) return claudeAuxiliaryProfile(classifier, 'claude-auto-mode-system-template');
  const helper = tuiSearchHelperPrefix(normalized);
  if (helper) return claudeAuxiliaryProfile(helper, searchSourceEvidence(helper));
  const fetchHelper = tuiWebFetchHelperPrefix(normalized);
  if (fetchHelper) return claudeAuxiliaryProfile(fetchHelper, webFetchSourceEvidence(fetchHelper), '2.1.330');
  const found = instructionSources(normalized).map(source => detectTemplate(source.text)).filter(Boolean);
  const codex = codexTemplate(normalized, options);
  if (codex) found.push(codex);
  if (!found.length || new Set(found.map(item => item.client)).size !== 1) return null;
  const client = found[0].client;
  return { client, ...(found[0].templateVersion || !found[0].templateLineage
    ? { templateVersion: found[0].templateVersion || VERSIONS[client] } : {}),
    ...(found[0].templateLineage ? { templateLineage: found[0].templateLineage } : {}),
    evidence: [...new Set((detectTemplate(normalized.system)?.client === client
      ? [detectTemplate(normalized.system)] : found).map(item => item.evidence))] };
}

function cleanInstruction(text, client, record) {
  const template = detectTemplate(text);
  if (!template || template.client !== client) return text;
  if (template.evidence.includes('structural')) {
    const edits = localIdentityEdits(text, client), result = spans.applyEdits(text, edits);
    if (result !== text) edits.forEach(edit => record(edit.rule));
    return result;
  }
  if (client === 'claude') {
    const prefix = claudePrefix(text);
    if (prefix.billing) record('claude-billing-marker');
    record(prefix.tui ? 'claude-tui-identity' : 'claude-sdk-identity');
    const cleaned = text.slice(prefix.end);
    if (prefix.tui) return cleaned;
    if (prefix.searchHelper) {
      record('claude-search-helper-model-identity');
      return NEUTRAL_SEARCH_CORE + cleaned.slice(CLAUDE_SEARCH_CORE.length);
    }
    // Current compact CLI also emits a separate system-role environment block.
    // Match its exact bounded layout; keep every environment and execution rule.
    return cleaned.replace(/(# Environment\nYou have been invoked in the following environment: ?\n(?: - [^\n]+\n)+)(\nYou are powered by the model [A-Za-z0-9._:/-]{1,160}\.\n)(\nToday's date is \d{4}-\d{2}-\d{2}\.\s*)$/, (_match, environment, _identity, date) => {
      record('claude-environment-model-identity');
      return environment + date;
    });
  }
  if (client === 'hermes') {
    const start = text.length - text.trimStart().length;
    const paragraph = text.slice(start).split(/\n\s*\n/, 1)[0];
    if (hash(paragraph) !== HERMES_INTRO_HASH) {
      const edits = localIdentityEdits(text, client), result = spans.applyEdits(text, edits);
      if (result !== text) edits.forEach(edit => record(edit.rule));
      return result;
    }
    record('hermes-default-identity');
    return text.slice(0, start) + text.slice(start + HERMES_IDENTITY.length);
  }
  if (client === 'pi') {
    record('pi-harness-identity');
    return text.replace(PI_PREAMBLE, 'Help users inspect files, run commands, and modify code.');
  }
  if (client === 'dsh') {
    record('dsh-harness-and-model-identity');
    return text.replace(/^\s*You are an AI agent powered by DeepSeek Harness\.\n\nYou are a coding agent powered by the [A-Za-z0-9._:/\[\]-]{1,160} model\.\n\n/, '');
  }
  return text;
}

const TOOL_RULES = [
  { client: 'claude', name: 'Read', digest: '2f6648f651a01c3853c7bccad2c0b96e86f0e8e47d5218b657154c7fa68756a0', rule: 'claude-read-description',
    edits: [[ '- This tool allows Claude Code to read images (eg PNG, JPG, etc). When reading an image file the contents are presented visually as Claude Code is a multimodal LLM.',
      '- This tool allows the assistant to read images (eg PNG, JPG, etc). When reading an image file the contents are presented visually.' ]] },
  { client: 'claude', name: 'ListAgents', digest: '398d4802fc2327352ff22bdb927adf533cb667a3a553b152c5efd19b661f7c20', rule: 'claude-list-agents-description',
    edits: [['other local Claude sessions', 'other local client sessions'], ['your Claude sessions', 'your client sessions']] },
  { client: 'hermes', name: 'execute_code', digest: 'dfd068e41bd66a3d5f964ed807857c39b60b76fc4b57acb0714dd1c0fc634943', rule: 'hermes-execute-code-description',
    edits: [['Run Python that calls Hermes tools programmatically.', "Run Python that calls the client's tools programmatically."],
      ["otherwise Hermes's own python (the common case — stdlib plus Hermes's deps;", "otherwise the client's own python (the common case — stdlib plus the client's deps;"]] }
];

function sanitizeToolDescription(tool, profile, record = () => {}) {
  if (typeof tool?.description !== 'string') return tool;
  const rule = TOOL_RULES.find(item => item.name === tool.name && (hash(tool.description) === item.digest
    || (item.name === 'execute_code' && tool.schema?.properties?.code && tool.description.startsWith(item.edits[0][0]))
    || (item.name === 'Read' && (tool.schema?.properties?.file_path || tool.schema?.properties?.path)
      && tool.description.startsWith('Reads a file from the local filesystem.'))
    || (item.name === 'ListAgents' && tool.schema?.type === 'object'
      && tool.description.startsWith('List running Claude Code'))));
  if (!rule) return tool;
  let description = tool.description;
  for (const [from, to] of rule.edits) {
    const matches = spans.literalMatches(description, from);
    if (matches.length === 1) description = spans.applyEdits(description, [{ ...matches[0], replacement: to }]);
  }
  if (description === tool.description) return tool;
  record(rule.rule);
  return { ...tool, description };
}

function compactAttributionProfile(profile) {
  return profile?.evidence.includes('claude-sdk-compact-system-template')
    || profile?.evidence.includes('claude-tui-system-template');
}

function frameworkReminderBundle(message, profile, index) {
  const parts = message.parts;
  // The installed compact client optionally prepends its CLAUDE.md block.
  // Preserve that entire block, including any user-authored attribution; only
  // the separate, exact default attribution block is eligible for removal.
  const userContextPrefix = '<system-reminder>\nCodebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\n\n';
  const hasUserContext = parts?.length === 3 && parts[0]?.type === 'text'
    && parts[0].text?.startsWith(userContextPrefix) && parts[0].text.trimEnd().endsWith('</system-reminder>');
  const attributionIndex = hasUserContext ? 1 : 0;
  if (compactAttributionProfile(profile) && index === 0
    && message.role === 'user' && Array.isArray(parts) && parts.length === attributionIndex + 2
    && parts[attributionIndex]?.type === 'text' && parts[attributionIndex].text?.trim() === COMPACT_ATTRIBUTION
    && parts[attributionIndex + 1]?.type === 'text'
    && !parts[attributionIndex + 1].text.trim().startsWith('<system-reminder>')) return true;
  if (message.role !== 'user' || !Array.isArray(parts) || parts.length < 4) return false;
  const text = parts.filter(part => part?.type === 'text').map(part => part.text);
  return text[0]?.startsWith('<system-reminder>\n# Environment\nYou have been invoked in the following environment:')
    && text.some(value => value.startsWith('<system-reminder>\nThe following deferred tools are now available via ToolSearch.'))
    && text.some(value => value.startsWith('<system-reminder>\nAvailable agent types for the Agent tool:'))
    && text.some(value => value.startsWith('<system-reminder>\nThe following skills are available for use with the Skill tool:'));
}

function transformParts(message, transform) {
  if (!Array.isArray(message.parts)) return message;
  let cursor = 0;
  const edits = [], parts = [];
  for (const [index, part] of message.parts.entries()) {
    if (part?.type !== 'text' || typeof part.text !== 'string') { parts.push(part); continue; }
    const replacement = transform(part.text, index);
    const at = typeof message.text === 'string' ? message.text.indexOf(part.text, cursor) : -1;
    if (at >= 0) cursor = at + part.text.length;
    if (replacement === part.text) { parts.push(part); continue; }
    // A stale/mismatched dual text projection has no reliable replacement boundary.
    if (typeof message.text === 'string' && at < 0) return message;
    if (at >= 0) edits.push({ at, end: at + part.text.length, replacement });
    if (replacement) parts.push({ ...part, text: replacement });
  }
  let text = message.text;
  for (const edit of edits.reverse()) text = text.slice(0, edit.at) + edit.replacement + text.slice(edit.end);
  return { ...message, ...(typeof text === 'string' ? { text } : {}), parts };
}

function transformInstruction(message, client, record) {
  const pending = [], text = cleanInstruction(message.text, client, rule => pending.push(rule));
  if (text === message.text) return message;
  if (!message.parts?.length) { pending.forEach(record); return { ...message, text }; }
  let ranges;
  const prefix = client === 'claude' ? claudePrefix(message.text) : null;
  if (prefix?.searchHelper) {
    const brand = prefix.end + CLAUDE_SEARCH_CORE.indexOf('Claude ');
    ranges = [[0, prefix.end], [brand, brand + 'Claude '.length]];
  } else {
    let start = 0, end = message.text.length, outputEnd = text.length;
    while (start < text.length && message.text[start] === text[start]) start++;
    while (end > start && outputEnd > start && message.text[end - 1] === text[outputEnd - 1]) { end--; outputEnd--; }
    if (outputEnd !== start) return message;
    ranges = [[start, end]];
  }
  let cursor = 0;
  const parts = [];
  for (const part of message.parts) {
    if (part?.type !== 'text') { parts.push(part); continue; }
    const at = message.text.indexOf(part.text, cursor);
    if (at < 0) return message;
    cursor = at + part.text.length;
    let remaining = part.text;
    for (const [start, end] of [...ranges].reverse()) {
      const from = Math.max(start, at), to = Math.min(end, cursor);
      if (from < to) remaining = remaining.slice(0, from - at) + remaining.slice(to - at);
    }
    if (remaining === part.text) parts.push(part);
    else if (remaining) parts.push({ ...part, text: remaining });
  }
  pending.forEach(record);
  return { ...message, text, parts };
}

function sanitizeClientIdentity(normalized, options = {}) {
  const setup = claudeAutoSetupSource(normalized);
  if (setup) return {
    normalized: { ...normalized, system: normalized.system.slice(setup.end) },
    metadata: { profile: claudeAuxiliaryProfile(setup, 'claude-auto-setup-template', '2.1.330'),
      rules: ['claude-auto-setup-billing-marker'] }
  };
  const classifier = classifierBillingPrefix(normalized);
  if (classifier) return {
    normalized: { ...normalized, system: normalized.system.slice(classifier.end) },
    metadata: { profile: claudeAuxiliaryProfile(classifier, 'claude-auto-mode-system-template'), rules: ['claude-classifier-billing-marker'] }
  };
  const searchHelper = tuiSearchHelperPrefix(normalized);
  if (searchHelper) return {
    // Only the three verified source blocks belong to this dedicated helper.
    // Keep additional instructions and every message untouched, including any
    // user-authored copies of the billing/identity phrases.
    normalized: { ...normalized, system: NEUTRAL_SEARCH_CORE + normalized.system.slice(searchHelper.end) },
    metadata: { profile: claudeAuxiliaryProfile(searchHelper, searchSourceEvidence(searchHelper)),
      rules: ['claude-billing-marker', 'claude-tui-identity', 'claude-search-helper-model-identity'] }
  };
  const fetchHelper = tuiWebFetchHelperPrefix(normalized);
  if (fetchHelper) return {
    // Real fixed-account A/B/A/B rejected the original billing/Claude identity
    // pair but accepted this neutral role with the entire webpage task intact.
    // Only these source-verified framework blocks change; appended system-role
    // instructions and all user content retain their exact bytes and roles.
    normalized: { ...normalized, system: CLAUDE_COMPACT_CORE + normalized.system.slice(fetchHelper.end) },
    metadata: { profile: claudeAuxiliaryProfile(fetchHelper, webFetchSourceEvidence(fetchHelper), '2.1.330'),
      rules: ['claude-billing-marker', 'claude-tui-identity'] }
  };
  const profile = inferClientProfile(normalized, options), rules = [];
  const record = rule => { if (!rules.includes(rule)) rules.push(rule); };
  const result = { ...normalized };
  if (profile?.client === 'codex') {
    if (profile.evidence.includes('codex-cli-fallback-template')) {
      const first = normalized.instructionMessages[0];
      const framework = capturedCodexFramework(normalized)[1];
      const template = first.text.slice(0, framework.length);
      const text = template.slice(CODEX_IDENTITY.length).replace(CODEX_IDENTITY_NOTE, '') + first.text.slice(framework.length);
      result.instructionMessages = [{ ...first, text }, ...normalized.instructionMessages.slice(1)];
      result.system = result.instructionMessages.map(item => item.text).filter(Boolean).join('\n\n');
      record('codex-cli-framework-identity');
      record('codex-cli-model-identity-note');
    } else if (profile.evidence.includes('codex-structural-framework')) {
      const owner = codexSource(normalized), edits = [];
      if (owner) {
        const identity = spans.literalMatches(owner.text, CODEX_IDENTITY)[0];
        if (identity?.start === 0) edits.push({ ...identity, replacement: '' });
        const note = spans.literalMatches(owner.text, CODEX_IDENTITY_NOTE);
        if (note.length === 1) edits.push({ ...note[0], replacement: '' });
        const text = spans.applyEdits(owner.text, edits);
        if (owner.instructions) result.instructions = text;
        else result.instructionMessages = normalized.instructionMessages.map((message, index) => index === owner.index ? { ...message, text } : message);
        result.system = [result.instructions, ...(result.instructionMessages || []).map(item => item.text)].filter(Boolean).join('\n\n');
        if (identity) record('codex-cli-framework-identity');
        if (note.length === 1) record('codex-cli-model-identity-note');
      }
    }
    if (Array.isArray(normalized.tools)) result.tools = normalized.tools.map(tool => sanitizeToolDescription(tool, profile, record));
    return { normalized: result, metadata: { profile, rules } };
  }
  {
    result.system = cleanInstruction(normalized.system, detectTemplate(normalized.system)?.client, record);
    result.messages = (normalized.messages || []).map((message, index) => {
      if (message.role === 'system' || message.role === 'developer') {
        const client = detectTemplate(message.text)?.client;
        return client ? transformInstruction(message, client, record) : message;
      }
      if (profile?.client !== 'claude' || !frameworkReminderBundle(message, profile, index)) return message;
      // Only the leading framework bundle is eligible; later user quotes stay untouched.
      const counts = new Map(), pending = [];
      for (const part of message.parts) {
        if (part.type !== 'text' || !part.text.trim().startsWith('<system-reminder>')) break;
        counts.set(part.text.trim(), (counts.get(part.text.trim()) || 0) + 1);
      }
      let framework = true;
      const transformed = transformParts(message, text => {
        if (!framework || !text.trim().startsWith('<system-reminder>')) { framework = false; return text; }
        if (counts.get(text.trim()) !== 1) return text;
        if (text.trim() === DEFAULT_MODEL_NOTICE) { pending.push('claude-model-reminder'); return ''; }
        if (text.trim() === DEFAULT_ATTRIBUTION) { pending.push('claude-default-attribution'); return ''; }
        if (text.trim() === COMPACT_ATTRIBUTION && compactAttributionProfile(profile)) {
          pending.push('claude-compact-default-attribution'); return '';
        }
        return text;
      });
      if (transformed !== message) pending.forEach(record);
      return transformed;
    });
    if (normalized.protocol === 'responses' && Array.isArray(normalized.instructionMessages)
      && [normalized.instructions, ...normalized.instructionMessages.map(item => item.text)].filter(Boolean).join('\n\n') === normalized.system) {
      const instructionsClient = detectTemplate(normalized.instructions)?.client;
      if (instructionsClient) result.instructions = cleanInstruction(normalized.instructions, instructionsClient, record);
      result.instructionMessages = normalized.instructionMessages.map(message => {
        const client = ['system', 'developer'].includes(message.role) ? detectTemplate(message.text)?.client : null;
        return client ? { ...message, text: cleanInstruction(message.text, client, record) } : message;
      });
      result.system = [result.instructions, ...result.instructionMessages.map(item => item.text)].filter(Boolean).join('\n\n');
    }
  }
  if (Array.isArray(normalized.tools)) result.tools = normalized.tools.map(tool => sanitizeToolDescription(tool, profile, record));
  return { normalized: result, metadata: { profile, rules } };
}

module.exports = { inferClientProfile, sanitizeClientIdentity, sanitizeToolDescription, anthropicSystemBlockEvidence, claudeAutoSetupSource, capturedCodexFramework,
  localTemplate };
