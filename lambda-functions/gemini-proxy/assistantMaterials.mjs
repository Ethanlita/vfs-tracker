/** @file 本机分析与助手共用的固定朗读材料。字名来自原文，声音是否对应仍需回听。 */
/** 将固定练习原文与逐字拼音按朗读顺序关联。 */
function reading(id, text, pinyin) {
  const chars = [...text].filter(char => /[\u3400-\u9fff]/u.test(char));
  return { id, text, kind: 'sentence', syllables: chars.map((char, index) => ({ char, pinyin: pinyin[index] })) };
}

export const VOICE_MATERIALS = [
  reading('wuxi', '他去无锡市，我到黑龙江', ['tā', 'qù', 'wú', 'xī', 'shì', 'wǒ', 'dào', 'hēi', 'lóng', 'jiāng']),
  reading('map', '我把地图递给你', ['wǒ', 'bǎ', 'dì', 'tú', 'dì', 'gěi', 'nǐ']),
  reading('cat', '猫咪', ['māo', 'mī']),
  reading('address', '把地址发给我吧', ['bǎ', 'dì', 'zhǐ', 'fā', 'gěi', 'wǒ', 'ba']),
  ...[['a', '啊', 'a'], ['i', '衣', 'i'], ['u', '乌', 'u']].map(([id, char, pinyin]) =>
    ({ id, text: char, kind: 'vowel', syllables: [{ char, pinyin }] })),
  { id: 'free', text: '说一句自己的话', kind: 'free', syllables: [] },
  { id: 'scale', text: '用舒服的声音哼一组音阶', kind: 'scale', syllables: [] },
];
