/** @file 普通话连读的字界候选。停顿、清声母和连续元音的频谱转折都使用同一条录音的时钟。 */

/** 获取拼音声母的大类。送气塞音也可能出现持续的高频段。 */
function initialType(pinyin) {
  const plain = pinyin.normalize('NFD').replace(/\p{M}/gu, '');
  if (/^(?:zh|ch|sh|[zcsjqxfhtpk])/.test(plain)) return 'noisy';
  if (/^[wylmnr'aeiou]/.test(plain)) return 'sonorant';
  return 'stop';
}

/** 在相邻两处证据之间寻找一串持续的周期帧，清声母本身不能充当音节核。 */
function hasVowel(frames, lo, hi, activeDb, minimum = 3) {
  let run = 0;
  for (let i = lo; i < hi; i++) {
    run = frames[i].nucleusCandidate && frames[i].db >= activeDb ? run + 1 : 0;
    if (run >= minimum) return true;
  }
  return false;
}

/** 找出高频突出、尚无稳定基频且随即进入元音的清声母。保留声母起点供整个字回听。 */
function consonantOnsets(frames, rows, first, end, activeDb) {
  const runs = [];
  for (let i = first; i < end; i++) {
    const row = rows[i];
    const noisy = frames[i].db >= activeDb - 4 && !frames[i].hz &&
      Math.max(row[4], row[5], row[6], row[7]) - Math.max(row[0], row[1], row[2]) > 0.2;
    if (!noisy) continue;
    const prior = runs.at(-1);
    // 擦音中可有至多两帧的微弱间断。先合并，再检查总有效帧数与后续元音。
    if (prior && i - prior.end <= 2) {
      prior.end = i + 1;
      prior.count++;
    } else {
      runs.push({i, end:i + 1, count:1, noisy:true});
    }
  }
  return runs.filter(run => run.count >= 6 && hasVowel(frames, run.end, Math.min(end, run.end + 15), activeDb));
}

/** 比较两个等宽窗口的归一化八频带谱形，返回差值的均方根（dB）。 */
function spectralDistance(rows, left, right, width) {
  let squared = 0;
  for (let b = 0; b < 8; b++) {
    let diff = 0;
    for (let j = 0; j < width; j++) diff += rows[right+j][b] - rows[left+j][b];
    squared += (20 * diff / width) ** 2;
  }
  return Math.sqrt(squared / 8);
}

/**
 * 在两个可定位的外界内查找持续变色的起点。宽窗找局部峰，近窗排除渐变。
 * 两侧均稳定且没有可比的另一处谱变时才能估算逐字范围；单侧稳定仅用于回听。
 */
function spectralJoin(frames, rows, lo, hi, activeDb) {
  const width = 6;
  const changes = [];
  for (let i = lo + width; i <= hi - width; i++) {
    changes.push(spectralDistance(rows, i-width, i, width));
  }
  const peaks = [];
  for (let j = width; j < changes.length-width; j++) {
    const contrast = changes[j], i = lo + width + j;
    if (contrast < 3 || contrast < changes[j-1] || contrast <= changes[j+1]) continue;
    if (![-2*width,-width,0,width].every(d => hasVowel(frames,i+d,i+d+width,activeDb))) continue;
    if (spectralDistance(rows,i-2,i,2) < .8*contrast ||
        spectralDistance(rows,i,i+width,width) > .65*contrast) continue;
    peaks.push({i, contrast, leftStable:spectralDistance(rows,i-2*width,i-width,width) <= .65*contrast});
  }
  if (!peaks.length) return;
  const peak = peaks.reduce((a,b) => a.contrast >= b.contrast ? a : b);
  // 分开的两处瞬变有不同的听感解释，任取其一都会误导回听。
  if (peaks.some(p => Math.abs(p.i-peak.i) >= width)) return;
  const competing = changes.some((d,j) => Math.abs(lo+width+j-peak.i) >= 2*width && d >= .9*peak.contrast &&
    hasVowel(frames,lo+j,lo+width+j,activeDb) && hasVowel(frames,lo+width+j,lo+2*width+j,activeDb));
  return {i:peak.i, automatic:peak.leftStable && !competing};
}

/** 返回候选帧所在的连续帧数；候选不符合条件时返回零。 */
function runAt(frames, i, first, end, matches) {
  if (!matches(frames[i])) return 0;
  let lo = i, hi = i;
  while (lo > first && matches(frames[lo-1])) lo--;
  while (hi + 1 < end && matches(frames[hi+1])) hi++;
  return hi-lo+1;
}

/** 能量谷内应有静音或持续的非周期声；周期元音内的振幅摆动不提供字序锚点。 */
function valleyPause(frames, {i, depth}, first, end, activeDb) {
  const quiet = runAt(frames, i, first, end, f => f.db < activeDb);
  const aperiodic = runAt(frames, i, first, end, f => !f.nucleusCandidate);
  const plateau = runAt(frames, i, first, end, f => f.db <= frames[i].db + 7);
  if (quiet >= 2 || (aperiodic >= 3 && depth >= 10) || (aperiodic >= 2 && depth >= 18 && plateau >= 5)) {
    return {i, quiet};
  }
  // 平滑包络的谷底和清浊变化可能差一两帧。检查同一深谷的低电平区，而非只看中点。
  if (depth >= 18) {
    const floor = Math.min(...frames.slice(Math.max(first,i-1), Math.min(end,i+2)).map(f => f.db));
    let lo=i, hi=i;
    while (lo>first && frames[lo-1].db <= floor+9) lo--;
    while (hi+1<end && frames[hi+1].db <= floor+9) hi++;
    const trough = frames.slice(lo,hi+1);
    if (trough.length >= 5 && trough.some(f => !f.nucleusCandidate) &&
        trough.some((f,j) => j > 0 && f.hz === null && trough[j-1].hz === null)) return {i,quiet};
  }
  return null;
}

/** 语料中的标点只为已观测到的长停顿提供字序线索。 */
function clauseEnds(text) {
  const ends = new Set();
  let index = 0;
  for (const char of text) {
    if (/\p{Script=Han}/u.test(char)) index++;
    else if (/[，、。！？；,;!?]/u.test(char)) ends.add(index);
  }
  return ends;
}

/**
 * 将可靠的停顿、清声母及可复核的元音转折与语料对齐。相近的可行路径必须同意相同的字序和声学位置。
 * @returns {{guides:number[],cuts:object[],hints?:object[],phonetic:boolean}} cuts 为可测分界，hints 仅供试听；二者均携带帧索引及分界前的原文字数。
 */
export function connectedBoundaries(frames, rows, first, last, valleys, material, activeDb) {
  const {syllables:labels, text} = material;
  const end = last + 1;
  const consonants = consonantOnsets(frames, rows, first, end, activeDb);
  const pauses = valleys.map(v => valleyPause(frames,v,first,end,activeDb)).filter(Boolean);
  if (consonants.length < 2) {
    // 孤立的噪声也可能像清声母；没有第二处声母可核对时，只使用有独立静音或非周期依据的谷。
    const guides = pauses.map(p => p.i);
    const cuts = pauses.length === labels.length-1 ? pauses.map((p,index) => ({i:p.i, after:index+1})) : [];
    return {guides, cuts, phonetic:false};
  }
  const anchors = consonants.filter(c => hasVowel(frames, first, c.i, activeDb));
  for (const pause of pauses) {
    const {i} = pause;
    const inOnset = consonants.some(c => (i >= c.i && i <= c.end + 2) ||
      (i < c.i && !hasVowel(frames, i, c.i, activeDb)));
    if (!inOnset) anchors.push(pause);
  }
  anchors.sort((a,b) => a.i-b.i);
  const guides = anchors.map(a => a.i);
  const types = labels.map(label => initialType(label.pinyin));
  const uncertain = {guides, cuts:[], phonetic:false};
  const groups = [{i:first}, ...anchors];
  if (groups.length > labels.length || groups.length*2 < labels.length) return uncertain;
  const firstSound = consonants.find(c => c.i < (anchors[0]?.i ?? end));
  if (firstSound && !hasVowel(frames, first, firstSound.i, activeDb)) Object.assign(groups[0], {noisy:true,end:firstSound.end});
  for (const [g, group] of groups.entries()) {
    const lo = group.end ?? group.i, hi = groups[g+1]?.i ?? end;
    if (!hasVowel(frames, lo, hi, activeDb)) return uncertain;
    let a = lo, b = hi-1;
    while (a < b && frames[a].db < activeDb) a++;
    while (b > a && frames[b].db < activeDb) b--;
    group.duration = b-a+1;
    group.join = spectralJoin(frames, rows, lo, hi, activeDb);
  }
  const mean = groups.reduce((sum, g) => sum + g.duration, 0) / labels.length;
  const rankedPauses = anchors.filter(a => a.quiet).sort((a,b) => b.quiet-a.quiet);
  const clausePause = rankedPauses[0]?.quiet >= 15 && rankedPauses[0].quiet >= 1.6*(rankedPauses[1]?.quiet || 0) ? rankedPauses[0] : null;
  const punctuation = clauseEnds(text);
  const paths = [];
  /** 穷举固定短句中的一字或两字分组。时长只在已经观测到的边界间比较，不产生分界点。 */
  function visit(g, word, cuts, cost) {
    if (g === groups.length) {
      if (word === labels.length) paths.push({cuts, cost});
      return;
    }
    const group = groups[g];
    if (word >= labels.length || (group.noisy && types[word] !== 'noisy')) return;
    const next = g ? [...cuts, {i:group.i, after:word}] : cuts;
    const penalty = group === clausePause && punctuation.size && !punctuation.has(word) ? 1 : 0;
    const score = count => cost + penalty + Math.log(group.duration/(mean*count)) ** 2;
    visit(g+1, word+1, next, score(1));
    if (types[word+1] === 'sonorant' && (group.join?.automatic || group.duration >= 1.4*mean)) {
      const two = group.join ? [...next,{i:group.join.i, after:word+1, spectral:group.join.automatic, audition:!group.join.automatic}] : next;
      visit(g+1, word+2, two, score(2));
    }
  }
  visit(0, 0, [], 0);
  if (!paths.length) return uncertain;
  paths.sort((a,b) => a.cost-b.cost);
  const plausible = paths.filter(p => p.cost <= paths[0].cost+.55);
  const agreed = paths[0].cuts.filter(c => plausible.every(p => p.cuts.some(other =>
    other.i === c.i && other.after === c.after && Boolean(other.audition) === Boolean(c.audition))));
  return {guides, cuts:agreed.filter(c => !c.audition), hints:agreed.filter(c => c.audition), phonetic:true};
}
