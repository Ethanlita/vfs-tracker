/** @file 用已知声母和元音起点生成连读信号；测试答案由生成时钟给出。 */
const scores = {
  // 每项分别为间隔、清辅音、元音的秒数和元音谐波形状。零间隔且无辅音处只有频谱发生变化。
  wuxi: [
    [.17,.08,.16,1], [.09,.13,.17,1], [0,0,.23,0], [0,.12,.14,1], [0,.09,.14,2],
    [.24,0,.19,0], [.11,0,.16,1], [.08,.11,.19,2], [0,0,.16,0], [.02,.12,.18,1],
  ],
  address: [
    [.12,0,.17,1], [.08,0,.12,0], [.06,.12,.18,1], [0,.09,.16,2],
    [.13,0,.19,1], [0,0,.20,0], [.06,0,.16,1],
  ],
};
const shapes = [[1,.04,.02,.01,.01,.01],[.42,.1,.52,.31,.48,.12],[.36,.45,.18,.40,.12,.42]];

/** 生成不含真实人声的测试 PCM，可改变语速、增益并让两个元音听不出交界或缺失一个字。 */
export function connectedReading(materialId, {speed=1, gain=.23, indistinct=false, internalDips=false, glide=false, changingFlank=false, competingPeaks=false, omit=-1} = {}) {
  const rate=16000, data=[], spans=[];
  let seed=45, prior=0, previousShape=0;
  for (const [index,[gap,noise,vowel,shape]] of scores[materialId].entries()) {
    if (index===omit) continue;
    const ticks=s => Math.round(rate*s/speed);
    const join=!gap && !noise;
    for (let i=0; i<ticks(gap); i++) data.push(0);
    const start=data.length;
    for (let i=0; i<ticks(noise); i++) {
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      const next=seed/2147483648-1;
      data.push(gain*.85*(next-prior));
      prior=next;
    }
    const joinedExample = materialId === 'wuxi' && index === 8 && (changingFlank || competingPeaks);
    const weights=shapes[indistinct && join && !joinedExample ? previousShape : shape];
    const norm=Math.hypot(...weights);
    const glideLength = glide && join ? ticks(.14) : 0;
    const hasDip = internalDips && [0,1,4,9].includes(index);
    const vowelLength = ticks(joinedExample && competingPeaks ? vowel+.15 : vowel);
    for (let i=0; i<vowelLength; i++) {
      const phase=2*Math.PI*185*data.length/rate;
      // 单个元音内的轻重变化不改变音素或原文字序。
      const phaseInVowel = (i+.5)/vowelLength;
      const dip = hasDip ? 1 - .86*Math.exp(-((phaseInVowel-.5)**2)/.015) : 1;
      let shapeAtFrame = weights, frameNorm = norm;
      if (i < glideLength) {
        const mix = i/glideLength;
        shapeAtFrame = weights.map((w,h) => mix*w+(1-mix)*shapes[previousShape][h]);
        frameNorm = Math.hypot(...shapeAtFrame);
      }
      // 左侧元音缓慢变色，紧接着的较小突变只能用于试听。答案由合成时钟独立给出。
      if (changingFlank && materialId === 'wuxi' && index === 7) {
        const blend = Math.min(1, Math.max(0, (ticks(.13)-(vowelLength-i))/ticks(.08)));
        shapeAtFrame = weights.map((w,h)=>w*(1-blend)+shapes[0][h]*blend);
        frameNorm = Math.hypot(...shapeAtFrame);
      }
      if (joinedExample && changingFlank) {
        shapeAtFrame = shapes[0].map((w,h)=>.65*w+.35*shapes[1][h]);
        frameNorm = Math.hypot(...shapeAtFrame);
      }
      // 再现第二处持续的谱变，两个解释在时域上明显分开。
      if (joinedExample && competingPeaks && i >= ticks(.145)) {
        shapeAtFrame = shapes[2];
        frameNorm = Math.hypot(...shapeAtFrame);
      }
      data.push(gain*dip*shapeAtFrame.reduce((sum,w,h) => sum+w*Math.sin((h+1)*phase),0)/frameNorm);
    }
    previousShape=shape;
    spans.push([start/rate,data.length/rate]);
  }
  return {rate,pcm:Float32Array.from(data),spans};
}
