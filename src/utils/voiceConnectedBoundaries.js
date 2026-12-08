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

/** 只在两个分别可测的发声部分之间比较归一化频谱。忽略单帧尖峰及纯响度变化。 */
function spectralJoin(frames, rows, lo, hi, activeDb) {
  let best = null;
  const changes = [];
  const width = 6;
  for (let i = lo + width; i <= hi - width; i++) {
    if (!hasVowel(frames, i-width, i, activeDb) || !hasVowel(frames, i, i+width, activeDb)) continue;
    let squared = 0;
    for (let b = 0; b < 8; b++) {
      let diff = 0;
      for (let j = 0; j < width; j++) diff += rows[i+j][b] - rows[i-1-j][b];
      squared += (20 * diff / width) ** 2;
    }
    const contrast = Math.sqrt(squared / 8);
    if (contrast < 3) continue;
    const change = {i, contrast};
    changes.push(change);
    if (!best || contrast > best.contrast) best = change;
  }
  // 同一元音内也会变色。相隔至少两个比较窗且同样突出的解释不能区分时，不补入字界。
  if (!best || changes.some(c => Math.abs(c.i-best.i) >= 2*width && c.contrast >= .9*best.contrast)) return undefined;
  return best.i;
}

/**
 * 缺少能量谷时，以实际声母约束可选的连读解释。每个谷均要被解释，每个补入的字界须有频谱和元音依据。
 * 仅接受唯一一条与固定拼音序列相符的分配；缺读、多读、纯长音或证据互相矛盾时留给听者标记。
 * @returns {{splits:number[], review:number[]}|null} 按帧排序的字界，以及需要优先回听的字间位置（从 1 开始）。
 */
export function connectedBoundaries(frames, rows, first, last, valleys, labels, activeDb) {
  const end = last + 1;
  const consonants = consonantOnsets(frames, rows, first, end, activeDb);
  if (consonants.length < 2) return null;
  // 将声母内部或紧邻起点的谷归到同一次起音，防止一个“锡”被拆成擦音和元音。
  const anchors = consonants.filter(c => hasVowel(frames, first, c.i, activeDb));
  for (const i of valleys) {
    const belongsToOnset = consonants.some(c => (i >= c.i && i <= c.end + 2) ||
      (i < c.i && !hasVowel(frames, i, c.i, activeDb)));
    if (!belongsToOnset) anchors.push({i});
  }
  anchors.sort((a,b) => a.i-b.i);
  const groups = [{i:first}, ...anchors];
  if (groups.length > labels.length || 2 * groups.length < labels.length) return null;
  const types = labels.map(label => initialType(label.pinyin));
  const firstSound = consonants.find(c => c.i < (anchors[0]?.i ?? end));
  if (firstSound && !hasVowel(frames, first, firstSound.i, activeDb)) Object.assign(groups[0], {noisy:true,end:firstSound.end});
  for (const [g, group] of groups.entries()) {
    const lo = group.end ?? group.i, hi = groups[g+1]?.i ?? end;
    if (!hasVowel(frames, lo, hi, activeDb)) return null;
    group.join = spectralJoin(frames, rows, lo, hi, activeDb);
  }
  const paths = [];
  /** 每一组最多解释两个音节。两个及以上可行的字序即为歧义。 */
  function visit(g, word, splits, review) {
    if (paths.length > 1) return;
    if (g === groups.length) {
      if (word === labels.length) paths.push({splits,review});
      return;
    }
    const group = groups[g];
    if (word >= labels.length || (group.noisy && types[word] !== 'noisy')) return;
    const next = g ? [...splits, group.i] : splits;
    visit(g+1, word+1, next, review);
    if (group.join !== undefined && types[word+1] === 'sonorant') {
      visit(g+1, word+2, [...next,group.join], [...review,word+1]);
    }
  }
  visit(0, 0, [], []);
  return paths.length === 1 ? paths[0] : null;
}
