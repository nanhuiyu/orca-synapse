// Orca's panel API supplies either a raw worktree ID or an exact CLI selector.
// Never fall back to "active": the worker's cwd may belong to another project.
export function workspaceSelector(workspaceId) {
  if (typeof workspaceId !== 'string' || !workspaceId.trim()) throw Error('请先选择本机工作区')
  return /^(identity|folder|id):/.test(workspaceId) ? workspaceId : 'id:' + workspaceId
}

// agent list / show report the underlying worktree ID even for identity selectors.
export async function resolveWorkspace(workspaceId, command) {
  const selector = workspaceSelector(workspaceId)
  if (selector.startsWith('id:')) return { selector, worktreeId: selector.slice(3) }
  const { worktree } = await command('worktree.show', '--worktree', selector)
  const worktreeId = worktree?.id ?? worktree?.worktreeId
  if (
    !worktreeId ||
    worktree?.address?.worktree !== selector ||
    worktree.address.environment !== 'local'
  )
    throw Error('无法核对当前本机工作区，请重新选择工作区后重试')
  return { selector, worktreeId }
}
