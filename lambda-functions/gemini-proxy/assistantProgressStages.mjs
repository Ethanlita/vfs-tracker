/** 服务端只发布这些已开始的阶段。工具参数、查询内容和模型内部推理均不会进入进度记录。 */
export const assistantProgressLabels = Object.freeze({
  analyze: '正在分析并整理回复',
  compact: '正在整理较早的对话',
  query_events: '正在查询你的练习和测试记录',
  summarize_history: '正在统计你的历史测量',
  get_practice_state: '正在读取练习计划和完成进度',
  search_knowledge: '正在检索练声资料',
  open_skill: '正在准备练习或测试卡片',
  recommendation: '正在核对选卡所需的测量',
  complete_current_practice: '正在核对本轮练习记录',
  draft_event: '正在准备记录草稿',
  draft_plan: '正在拟定练习计划',
});
