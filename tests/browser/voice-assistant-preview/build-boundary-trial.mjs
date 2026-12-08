/** @file 将练习卡和本机分析打包为可离线打开的试听页，避免依赖开发机的端口。 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const output = resolve(process.argv[2] || 'output/voice-boundaries.html');
const result = await build({
  configFile:false, plugins:[react()], publicDir:false,
  define:{'process.env.NODE_ENV':JSON.stringify('production')},
  build:{write:false, minify:'esbuild', cssCodeSplit:false,
    lib:{entry:fileURLToPath(new URL('./boundary-trial.jsx',import.meta.url)),name:'VoiceBoundaryTrial',formats:['iife']}},
});
const files = (Array.isArray(result) ? result : [result]).flatMap(item => item.output);
const scripts = files.filter(f => f.type==='chunk');
const styles = files.filter(f => f.type==='asset' && f.fileName.endsWith('.css'));
if (scripts.length!==1 || styles.length!==1 || files.length!==2) throw Error('试听包应仅含一份脚本和样式。');
const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src blob:; connect-src 'none'; base-uri 'none'; form-action 'none'">
<title>连读字界试听 · VFS Tracker</title><style>${styles[0].source}</style></head>
<body><div id="root"></div><script>${scripts[0].code.replace(/<\/script/gi,'<\\/script')}</script></body></html>`;
await mkdir(dirname(output),{recursive:true});
await writeFile(output,html);
