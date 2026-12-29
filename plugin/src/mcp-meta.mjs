import { dirname } from 'node:path'

export function mcpConfigJson(serverPath, dbPath, customHome = process.env.SYNAPSE_HOME) {
  const synapse = { command: process.execPath, args: [serverPath] }
  if (customHome) synapse.env = { SYNAPSE_HOME: dirname(dbPath) }
  return JSON.stringify({ mcpServers: { synapse } }, null, 2)
}

export const MCP_TOOLS = [
  { name: 'list_maps', mode: '读', desc: '列出所有共享地图（按更新时间倒序，每页 50 张）' },
  { name: 'create_map', mode: '写', desc: '创建一张新的共享对话地图' },
  { name: 'get_map', mode: '读', desc: '按写入顺序分页读取节点预览（含 parentId 与 tags）' },
  {
    name: 'get_map_outline',
    mode: '读',
    desc: '一次返回整张图的树状骨架、标签统计与所有分支终点摘要',
  },
  { name: 'get_turn', mode: '读', desc: '按节点编号读取单条完整问答与标签' },
  { name: 'get_branch_context', mode: '读', desc: '沿指定节点向上读取祖先路径，支持 olderNodeId 翻页' },
  { name: 'search_turns', mode: '读', desc: '在指定地图内按问题、回答或标签搜索匹配节点' },
  { name: 'add_turn', mode: '写', desc: '写入新根节点或延续已有路径，支持 requestId 幂等重试与 tags' },
  { name: 'create_branch', mode: '写', desc: '在历史节点下创建逻辑子分支（不启动新 Agent）' },
  { name: 'update_turn', mode: '写', desc: '修订或补充已有节点的问题、回答摘要或标签' },
  {
    name: 'tag_turn',
    mode: '写',
    desc: '给节点设置、追加或移除状态/主题标签（如已采纳、待验证、否决）',
  },
]

export const MCP_PROMPTS = [
  {
    title: '读取地图骨架并续写分支',
    text: '用 Synapse 列出地图，先用 get_map_outline 读取目标地图的树状骨架和分支终点，再对最相关的分支调用 get_branch_context 读回历史上下文，最后把你的新方案作为子分支写回地图。',
  },
  {
    title: '对比多条分支并打状态标签',
    text: '用 Synapse 的 get_map_outline 找出当前地图的所有分支终点，读取各分支上下文进行对比评审，并用 tag_turn 为对应节点标上「已采纳」「待验证」或「否决」。',
  },
  {
    title: '补充精炼总结到已有节点',
    text: '用 Synapse 找到刚才讨论的节点，调用 update_turn 补充一段精炼结论，并保留关键证据与来源说明。',
  },
]
