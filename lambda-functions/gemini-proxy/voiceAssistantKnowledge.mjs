/** Public voice-training references. Search results only cite sections shipped in this release. */
import { readFile } from 'node:fs/promises';

let bundled;
async function readSections() {
  return bundled ??= JSON.parse(await readFile(new URL('./voiceAssistantSources.json', import.meta.url), 'utf8'));
}

function tokenize(text) {
  const segments = text.toLowerCase().match(/[a-z0-9]+|[\p{Script=Han}]+/gu) || [];
  return [...new Set(segments.flatMap(word => {
    const chars = Array.from(word);
    if (chars.length < 2 || !/\p{Script=Han}/u.test(word)) return [word];
    return chars.slice(1).map((ch, i) => chars[i] + ch);
  }))];
}

function source(row) {
  return { id: row.id, title: row.heading && row.title !== row.heading ? row.title + ' · ' + row.heading : row.title,
    url: row.url, text: row.text, revision: row.revision };
}

export function keywordSections(sections, query) {
  const words = tokenize(query);
  return sections.map(row => {
    const title = (row.title + ' ' + row.heading).toLowerCase(), body = row.text.toLowerCase();
    const score = words.reduce((sum, word) => sum + (title.includes(word) ? 5 : 0) + (body.includes(word) ? 1 : 0), 0);
    return { row, score };
  }).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score)
    .slice(0, 4).map(hit => source(hit.row));
}

export async function searchKnowledge(query, { vectorId, getKey, fetchImpl = fetch, signal, sections } = {}) {
  if (typeof query !== 'string' || query.trim().length < 1 || query.length > 300) {
    return { retrieval: 'local_keyword', sources: [] };
  }
  const corpus = sections ?? await readSections();
  if (typeof getKey === 'function' && /^vs_[a-zA-Z0-9_-]{1,128}$/.test(vectorId || '')) {
    try {
      const key = await getKey();
      if (!key || typeof key !== 'string') throw Error('vector_key_unavailable');
      const deadline = AbortSignal.timeout(5000);
      const response = await fetchImpl('https://api.openai.com/v1/vector_stores/' + vectorId + '/search', {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
        body: JSON.stringify({ query: query.trim(), max_num_results: 8 }),
      });
      if (!response.ok) throw Error('vector_search_unavailable');
      const hits = (await response.json()).data;
      if (!Array.isArray(hits)) throw Error('invalid_vector_response');
      const byId = new Map(corpus.map(row => [row.id, row]));
      const accepted = new Map();
      for (const hit of hits) {
        const row = byId.get(hit.attributes?.section);
        if (row && row.revision === hit.attributes?.revision && !accepted.has(row.id)) accepted.set(row.id, source(row));
        if (accepted.size === 4) break;
      }
      if (accepted.size || hits.length === 0) return { retrieval: 'openai_vector', sources: [...accepted.values()] };
    } catch (error) {
      if (signal?.aborted) throw error;
      // Missing credentials, outdated indexes and outages fall back to the public release snapshot.
    }
  }
  return { retrieval: 'local_keyword', sources: keywordSections(corpus, query) };
}
