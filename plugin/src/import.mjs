// Orca emits progress messages and tools between the question and final response.
export function parseTranscript({ entries, limited, state }) {
  if (!Array.isArray(entries)) throw Error('Orca 未返回可读取的消息')
  const turns = []
  let current,
    incomplete = false
  for (const row of entries) {
    if (row.kind === 'error' && current) {
      current.shortened = true
      current = null
      continue
    }
    if (row.kind !== 'message' || typeof row.text !== 'string' || !row.text.trim()) continue
    if (row.role === 'user') {
      current = { question: row.text.trim(), answer: '', shortened: !!row.shortened }
      turns.push(current)
    } else if (row.role === 'assistant' && current) {
      current.answer = row.text.trim()
      current.shortened ||= !!row.shortened
    }
  }
  if (state === 'working' && turns.length) {
    turns.pop()
    incomplete = true
  }
  const eligible = turns.filter(
    (t) => !t.shortened && t.answer && t.question.length <= 16000 && t.answer.length <= 64000,
  )
  return {
    turns: eligible,
    limited: !!limited,
    skipped: turns.length - eligible.length + Number(incomplete),
  }
}
