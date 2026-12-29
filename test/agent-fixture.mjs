import { AgentRuns } from '../plugin/src/runs.mjs'
import { randomUUID } from 'node:crypto'

export function fakeHost(db) {
  const session = randomUUID(),
    requestId = randomUUID()
  const h = {
    workspaceId: 'local-1',
    session,
    requestId,
    prompt: null,
    commands: [],
    calls: [],
    async cli(action, ...args) {
      h.commands.push(action)
      h.calls.push([action, ...args])
      switch (action) {
        case 'worktree.show':
          return {
            worktree: { id: h.rawId, address: { environment: 'local', worktree: h.workspaceId } },
          }
        case 'installed':
          return {
            agents: [
              { name: 'Codex', id: 'codex', default: true },
              { name: 'DeepSeek Harness', id: 'dsh' },
            ],
          }
        case 'launch':
          h.launchedAgent = args[args.indexOf('--agent') + 1]
          if (h.launch) return h.launch
          return {
            outcome: {
              kind: h.terminal ? 'terminal' : 'structured',
              sessionId: session,
              handle: 'structured-agent-session-' + session,
            },
          }
        case 'show':
          return {
            kind: 'chat',
            places: h.places ?? [{ worktreeId: h.rawId ?? h.workspaceId, agent: h.launchedAgent }],
            orcaSessionId: session,
          }
        case 'send':
          if (args[0] !== 'orca_session_id:' + session) throw Error('agent_unknown')
          h.prompt = args[2]
          return { status: 'accepted', receipt: { kind: 'chat', orcaSessionId: session, requestId } }
        case 'wait':
          return {
            status: h.status || 'done',
            turn: h.turn || 'own',
            outcome: 'success',
            orcaSessionId: session,
            requestId,
          }
        case 'read':
          if (!h.prompt)
            return {
              orcaSessionId: session,
              kind: 'chat',
              source: 'chat',
              agent: h.launchedAgent,
              entries: [],
              limited: false,
              ...h.initialRead,
            }
          return {
            orcaSessionId: session,
            entries: [
              { kind: 'message', role: 'user', text: h.prompt },
              { kind: 'message', role: 'assistant', text: '中间进度' },
              { kind: 'tool', name: 'example' },
              { kind: 'message', role: 'assistant', text: '最终回答', shortened: h.shortened },
              { kind: 'message', role: 'user', text: '另一个问题' },
              { kind: 'message', role: 'assistant', text: '无关回答' },
            ],
          }
        default:
          throw Error('unexpected ' + action)
      }
    },
    restart() {
      h.runs?.close()
      h.runs = new AgentRuns(db, h.cli, async () => ({
        workspaceId: h.workspaceId,
        displayName: '地图测试工作区',
      }))
    },
  }
  h.restart()
  return h
}
