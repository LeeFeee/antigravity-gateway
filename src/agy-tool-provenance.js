'use strict';

const crypto = require('node:crypto');
const { ToolContractError } = require('./antigravity-tool-contract');
const { ToolReceiptError, createToolReceiptTransform, restoreToolReceipt } = require('./agy-tool-results');

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
const encoded = value => JSON.stringify(canonical(value));
const fingerprint = value => crypto.createHash('sha256').update(encoded(value)).digest('hex');

// Only completed provider responses enter state.responses. Never search client
// history, stream recoveries, pending errors or arbitrary tool names for a sig.
function issuedToolGroupRecords(state, now, ttlMs) {
  const records = [];
  for (const entry of Object.values(state.responses || {})) {
    if (!entry || typeof entry.model !== 'string' || !Number.isFinite(entry.at) || now - entry.at >= ttlMs
      || entry.content?.role !== 'model' || !Array.isArray(entry.content.parts)) continue;
    const calls = entry.content.parts.filter(part => part?.functionCall);
    if (!calls.length || calls.length > 64 || new Set(calls.map(part => part.functionCall.id)).size !== calls.length) continue;
    if (calls.some(part => typeof part.functionCall.id !== 'string' || !part.functionCall.id
      || typeof part.functionCall.name !== 'string' || !part.functionCall.name
      || !part.functionCall.args || typeof part.functionCall.args !== 'object' || Array.isArray(part.functionCall.args)
      || (part.thoughtSignature !== undefined && typeof part.thoughtSignature !== 'string'))) continue;
    const parts = calls.map(part => ({ functionCall: structuredClone(part.functionCall),
      ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}) }));
    records.push({ model: entry.model, at: entry.at, parts, fingerprint: fingerprint({ model: entry.model, parts }) });
  }
  return records;
}

function* restoreIssuedToolGroupsSteps(contents, toolAdapter, records, verifiedToolSteps = new Set()) {
  if (!toolAdapter?.toClient || !Array.isArray(records) || !records.length) return contents;
  const callLocations = new Map(), receiptLocations = new Map(), candidates = new Map();
  for (const [contentIndex, content] of contents.entries()) for (const [partIndex, part] of (content.parts || []).entries()) {
    const target = part.functionCall ? callLocations : part.functionResponse ? receiptLocations : null;
    const id = part.functionCall?.id || part.functionResponse?.id;
    if (target && id) { const locations = target.get(id) || []; locations.push({ contentIndex, partIndex, part }); target.set(id, locations); }
  }
  for (const record of records) {
    if (!Array.isArray(record.parts) || !record.parts.length || record.parts.some(part => !part?.functionCall)) continue;
    const key = record.parts.map(part => part.functionCall.id).join('\0');
    const group = candidates.get(key) || new Map();
    // Identical real groups copied to several state files are one candidate.
    group.set(fingerprint(record.parts), record); candidates.set(key, group);
  }
  let result = contents;
  const replacePart = (contentIndex, partIndex, part) => {
    if (result === contents) result = [...contents];
    if (result[contentIndex] === contents[contentIndex]) result[contentIndex] = { ...contents[contentIndex], parts: [...contents[contentIndex].parts] };
    result[contentIndex].parts[partIndex] = part;
  };
  for (const [index, content] of contents.entries()) {
    if (content.role !== 'model' || verifiedToolSteps.has(index)) continue;
    const submitted = (content.parts || []).map((part, partIndex) => ({ part, partIndex })).filter(item => item.part.functionCall);
    if (!submitted.length || submitted.some(({ part }) => !part.functionCall.id || callLocations.get(part.functionCall.id)?.length !== 1)) continue;
    const possible = candidates.get(submitted.map(({ part }) => part.functionCall.id).join('\0'));
    if (!possible) continue;
    const matched = [];
    for (const record of possible.values()) {
      if (record.parts.length !== submitted.length) continue;
      const receiptEdits = []; let matches = true;
      for (let callIndex = 0; callIndex < submitted.length; callIndex++) {
        const current = submitted[callIndex].part.functionCall, nativePart = record.parts[callIndex], native = nativePart.functionCall;
        let decoded;
        try { decoded = yield toolAdapter.toClient({ id: native.id, name: native.name, arguments: native.args,
          ...(nativePart.thoughtSignature ? { thoughtSignature: nativePart.thoughtSignature } : {}) }); }
        catch (error) { if (!(error instanceof ToolContractError)) throw error; matches = false; break; }
        const receipts = receiptLocations.get(current.id);
        if (decoded.id !== current.id || decoded.name !== current.name || encoded(decoded.arguments) !== encoded(current.args)
          || (submitted[callIndex].part.thoughtSignature && submitted[callIndex].part.thoughtSignature !== nativePart.thoughtSignature)
          || receipts?.length !== 1 || receipts[0].contentIndex <= index
          || receipts[0].part.functionResponse.name !== current.name) { matches = false; break; }
        let response;
        try {
          const original = receipts[0].part.functionResponse;
          response = restoreToolReceipt(original, native.name, createToolReceiptTransform(original, native.name, toolAdapter));
          for (const symbol of Object.getOwnPropertySymbols(original)) Object.defineProperty(response, symbol,
            Object.getOwnPropertyDescriptor(original, symbol));
        } catch (error) {
          if (!(error instanceof ToolContractError) && !(error instanceof ToolReceiptError)) throw error;
          matches = false; break;
        }
        receiptEdits.push({ ...receipts[0], response });
      }
      if (matches) matched.push({ record, receiptEdits });
    }
    if (matched.length !== 1) continue;
    const { record, receiptEdits } = matched[0];
    for (const [callIndex, { part, partIndex }] of submitted.entries()) {
      const native = record.parts[callIndex];
      // Keep submitted surrounding text and all non-call parts. Do not restore
      // thought summaries, hidden exchanges or omitted client messages.
      const { thoughtSignature: _submittedSignature, ...remaining } = part;
      replacePart(index, partIndex, { ...remaining, functionCall: structuredClone(native.functionCall),
        ...(native.thoughtSignature ? { thoughtSignature: native.thoughtSignature } : {}) });
    }
    for (const receipt of receiptEdits) replacePart(receipt.contentIndex, receipt.partIndex, { ...receipt.part,
      functionResponse: receipt.response });
    verifiedToolSteps.add(index);
  }
  return result;
}

module.exports = { issuedToolGroupRecords, restoreIssuedToolGroupsSteps };
