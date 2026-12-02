/** Run with Node 20+. Build the Lambda's public snapshot; add --publish for OpenAI vector indexing. */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const posts = resolve(root,'posts');
const output = resolve(root,'lambda-functions/gemini-proxy/voiceAssistantSources.json');

/** Stable revision fingerprints over text from this public repository. */
function digest(value) {
  let hash = 0xcbf29ce484222325n;
  for (const ch of value) {
    hash ^= BigInt(ch.codePointAt(0));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

export function indexDocument(path, content, externalUrl) {
  const title = path.split('/').pop().replace(/\.md$/, '');
  const url = externalUrl || '/docs?doc=' + encodeURIComponent(path);
  const rows = [], counts = new Map();
  let lines = [], heading = '', anchor = '', fence = '';
  function flush() {
    const body = lines.join('\n').trim();
    const chars = Array.from(body);
    for (let offset = 0; offset < chars.length;) {
      const text = chars.slice(offset, offset + 1600).join('');
      const id = 'k-' + digest(path + '\n' + rows.length);
      rows.push({ id, title, heading, url: url + anchor, revision: digest(title + '\n' + heading + '\n' + url + anchor + '\n' + text), text });
      if (offset + 1600 >= chars.length) break;
      offset += 1480;
    }
    lines = [];
  }
  for (const line of content.replace(/\r\n/g, '\n').split('\n')) {
    const delimiter = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (delimiter && (!fence || (delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length))) {
      fence = fence ? '' : delimiter[1];
      lines.push(line); continue;
    }
    const match = !fence && line.match(/^#{1,6}\s+(.+?)\s*$/);
    if (!match) { lines.push(line); continue; }
    flush(); heading = match[1].replace(/\s+#+$/, '').trim();
    // For complex inline Markdown the viewer still opens the exact source document and the citation labels its section.
    const slug = /^[\p{L}\p{N} -]+$/u.test(heading) ? heading.toLowerCase().replace(/ /g, '-') : '';
    const count = counts.get(slug) || 0;
    counts.set(slug, count + 1);
    anchor = !externalUrl && slug ? '#' + encodeURIComponent(slug + (count ? '-' + count : '')) : '';
  }
  flush(); return rows;
}

async function publish(rows) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw Error('Set OPENAI_API_KEY to publish the public corpus.');
  async function api(path, method, payload) {
    const form = payload instanceof FormData;
    const res = await fetch('https://api.openai.com/v1/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { authorization: 'Bearer ' + key, ...(!payload || form ? {} : { 'content-type':'application/json' }) },
      body: !payload || form ? payload : JSON.stringify(payload)
    });
    if (!res.ok) throw Error('OpenAI ' + method + ' ' + path.split('/')[0] + ' returned HTTP ' + res.status);
    return res.json();
  }
  // A new immutable store lets deployment switch only after every section is searchable.
  const store = await api('vector_stores', 'POST', { name: 'VFS public documents ' + new Date().toISOString() });
  const uploads = [];
  let cursor = 0, failure;
  async function worker() {
    while (!failure && cursor < rows.length) {
      const row = rows[cursor++];
      try {
        const form = new FormData();
        form.append('purpose','assistants');
        form.append('file', new Blob([row.title + '\n' + row.heading + '\n' + row.text], { type:'text/plain' }), row.id + '.txt');
        const file = await api('files','POST',form);
        uploads.push(file.id);
        const endpoint = 'vector_stores/' + store.id + '/files';
        let status = await api(endpoint,'POST',{ file_id:file.id, attributes:{ section:row.id, revision:row.revision } });
        const deadline = Date.now() + 120000;
        while (status.status === 'in_progress' && Date.now() < deadline) {
          await new Promise(done => setTimeout(done, 1500));
          status = await api(endpoint + '/' + file.id, 'GET');
        }
        if (status.status !== 'completed') throw Error('Incomplete section ' + row.id);
      } catch (err) { failure = err; }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (failure) {
    await api('vector_stores/' + store.id, 'DELETE').catch(() => {});
    for (const id of uploads) await api('files/' + id, 'DELETE').catch(() => {});
    throw failure;
  }
  console.log('VOICE_ASSISTANT_VECTOR_STORE_ID=' + store.id);
}

async function markdownFiles(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) files.push(...await markdownFiles(path));
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(path);
  }
  return files.sort();
}

async function main() {
  const rows = [];
  for (const path of await markdownFiles(posts)) {
    rows.push(...indexDocument(relative(posts,path).split('\\').join('/'), await readFile(path,'utf8')));
  }
  // Include supplemental sources only after their public files and HTTPS citations have been reviewed and checked in.
  const extra = resolve(root,'knowledge/approved');
  let approved = [];
  try { approved = JSON.parse(await readFile(resolve(extra,'sources.json'),'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const entry of approved) {
    if (!/^[\p{L}\p{N}_ -]+\.md$/u.test(entry.file) || new URL(entry.url).protocol !== 'https:') throw Error('Invalid public source');
    rows.push(...indexDocument('approved/' + entry.file, await readFile(resolve(extra,entry.file),'utf8'),entry.url));
  }
  if (new Set(rows.map(row=>row.id)).size !== rows.length) throw Error('Duplicate knowledge section');
  const json = JSON.stringify(rows) + '\n';
  if (process.argv.includes('--check')) {
    if (await readFile(output,'utf8') !== json) throw Error('Rebuild with node scripts/index-assistant-knowledge.mjs');
  } else { await writeFile(output,json); }
  if (process.argv.includes('--publish')) await publish(rows);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
