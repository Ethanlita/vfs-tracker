/** Bundle the same practice page for file:// use and its optional loopback model server. */
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = process.argv[2];
if (!target) throw new Error('Supply the output directory.');
const lab = 'public/practice-lab';
const html = await readFile(resolve(root, lab, 'index.html'), 'utf8');
const localScripts = [...html.matchAll(/<script\s+src="\.\/([a-z0-9-]+\.js)"\s+defer><\/script>/g)];
if (!localScripts.some(match => match[1] === 'feedback.js') || !localScripts.some(match => match[1] === 'listening-demo.js')) {
    throw new Error('The feedback page and its listening example must be present.');
}

const files = [
    'docs/practice-claude.md', 'scripts/start-practice-claude.cmd', 'scripts/practice-claude.mjs',
    ...['anthropicCoach', 'openAICoach', 'geminiCoach', 'practiceModels', 'practiceCoach', 'practiceFeedback']
        .map(name => 'lambda-functions/gemini-proxy/' + name + '.mjs'),
    lab + '/index.html', lab + '/style.css', ...localScripts.map(match => lab + '/' + match[1]),
];
for (const file of files) {
    const dest = resolve(target, file);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(resolve(root, file), dest);
}

const css = await readFile(resolve(root, lab, 'style.css'), 'utf8');
let standalone = html.replace('<link rel="stylesheet" href="./style.css">', () => '<style>' + css + '</style>');
const scripts = [];
for (const [tag, filename] of localScripts) {
    const code = await readFile(resolve(root, lab, filename), 'utf8');
    scripts.push('<script>' + code.replace(/<\/script/gi, '<\\/script') + '</script>');
    standalone = standalone.replace(tag, '');
}
standalone = standalone.replace('</body>', () => scripts.join('\n') + '\n</body>');
await writeFile(resolve(target, 'practice.html'), standalone);
