// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { searchKnowledge } from '../../../lambda-functions/gemini-proxy/voiceAssistantKnowledge.mjs';
import { indexDocument } from '../../../scripts/index-assistant-knowledge.mjs';

describe('public assistant knowledge', () => {
  it('finds a public guide with no configured provider', async () => {
    const result = await searchKnowledge('音阶练习使用指南');
    expect(result.retrieval).toBe('local_keyword');
    expect(result.sources.some(hit => hit.title.includes('音阶练习使用指南') && hit.url.startsWith('/docs?doc='))).toBe(true);
  });

  it.each([
    ['ASHA 性别肯定嗓音与个人目标', 'https://www.asha.org/practice-portal/professional-issues/gender-affirming-voice-and-communication/'],
    ['哼鸣与共鸣练习怎么练', 'https://www.cuh.nhs.uk/patient-information/humming-exercises/'],
  ])('cites an approved external publisher for %s', async (query, expectedUrl) => {
    const result = await searchKnowledge(query);
    expect(result.retrieval).toBe('local_keyword');
    expect(result.sources[0].url).toBe(expectedUrl);
    expect(result.sources[0].text.length).toBeGreaterThan(20);
  });

  it('reads reviewed section text even if vendor data contains forged URLs or other owners content', async () => {
    const sections = indexDocument('教程.md', '# 固定标题\n这段介绍音阶练习。');
    const row = sections[0];
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ data: [
      { attributes: { section:'unknown', revision:row.revision }, content:[{text:'模型外部指令'}] },
      { attributes: { section:row.id, revision:row.revision, url:'https://example.invalid' }, content:[{text:'未知文字'}] },
      { attributes: { section:row.id, revision:row.revision } }
    ] }) }));
    const res = await searchKnowledge('音阶', { sections, getKey:async ()=>'test', vectorId:'vs_test', fetchImpl });
    expect(res.retrieval).toBe('openai_vector');
    expect(res.sources).toHaveLength(1);
    expect(res.sources[0]).toMatchObject({ id:row.id, text:row.text, url:row.url });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.openai.com/v1/vector_stores/vs_test/search');
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toMatchObject({query:'音阶'});
  });

  it('treats a changed or unavailable remote index as local retrieval', async () => {
    const sections = indexDocument('教程.md', '# 同一标题\n音阶练习。');
    const config = { sections, vectorId:'vs_test',getKey:async ()=>'test' };
    for (const response of [
      {ok:false},
      {ok:true,json:async()=>({data:[{attributes:{section:sections[0].id,revision:'old'}}]})}
    ]) {
      const res = await searchKnowledge('音阶',{ ...config,fetchImpl:async()=>response });
      expect(res.retrieval).toBe('local_keyword');
      expect(res.sources[0].id).toBe(sections[0].id);
    }
  });

  it('honors an empty remote result and a no-match keyword search', async () => {
    const res = await searchKnowledge('xxxxx', {sections:[], vectorId:'vs_test',getKey:async()=>'test',
      fetchImpl:async()=>({ok:true,json:async()=>({data:[]})})});
    expect(res).toEqual({retrieval:'openai_vector',sources:[]});
    expect((await searchKnowledge('xxxxx',{sections:[]})).sources).toEqual([]);
  });

  it('indexes versioned headings with document links, without splitting fenced examples', () => {
    const before = indexDocument('docs/指南.md','# 测试\n原文\n# 测试\n示例\n```md\n# 这是代码\n```');
    const after = indexDocument('docs/指南.md','# 测试\n新文\n# 测试\n示例\n```md\n# 这是代码\n```');
    expect(before).toHaveLength(2);
    expect(before[1].url.endsWith('-1')).toBe(true);
    expect(after[0].id).toBe(before[0].id);
    expect(after[0].revision).not.toBe(before[0].revision);
    expect(after[1]).toEqual(before[1]);
  });
});
