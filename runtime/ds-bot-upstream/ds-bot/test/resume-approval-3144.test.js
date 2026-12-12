import assert from 'node:assert/strict'
import { test } from 'node:test'
import { approvalOfWait, continuationFor, hostShutdownSignal, orphanApprovalFor, resumeText } from '../src/host/resume.js'

// #3144: a work that was waiting on an approval when the host stopped used to be told nothing —
// the sentence existed but `resumeText` was called without a record, so it never appeared. The
// continuation is built per work now, from the approval the startup sweep cancels.
test('a restart continuation names the approval that was lost (#3144)', () => {
  const plain = resumeText()
  assert.doesNotMatch(plain, /approval/i, 'a plain restart says nothing about approvals')
  const named = resumeText({ approval: { tool: 'bash', reason: 'needs sudo' } })
  assert.match(named, /approval to run bash/, 'it names the tool')
  assert.match(named, /\(needs sudo\)/, 'and the reason the user was shown')
  assert.match(named, /ask again if you still need it/, 'and says what to do')
  assert.match(named, /DeepSeek Harness restarted/, 'the rest of the message is unchanged')
})

test('the continuation is built per work, with or without a lost approval (#3144)', () => {
  assert.doesNotMatch(continuationFor(undefined).text, /approval/i)
  assert.match(continuationFor({ tool: 'bash' }).text, /approval to run bash/)
  assert.equal(continuationFor(undefined).role, 'resume')
  assert.equal(continuationFor(undefined).source.resumed, true)
})

// The sweep only knows a wait; this turns it into what the message may name.
test('an approval wait names its tool and reason, and is skipped without a tool (#3144)', () => {
  assert.deepEqual(approvalOfWait({ meta: { tool: 'bash', reason: 'needs sudo' } }), { tool: 'bash', reason: 'needs sudo' })
  assert.deepEqual(approvalOfWait({ meta: { tool: 'bash' } }), { tool: 'bash' })
  assert.deepEqual(approvalOfWait({ meta: { tool: '  bash  ', reason: '  ' } }), { tool: 'bash' })
  assert.equal(approvalOfWait({ meta: { reason: 'no tool' } }), undefined, 'a wait without a tool says nothing useful')
  assert.equal(approvalOfWait({ meta: { tool: '   ' } }), undefined)
  assert.equal(approvalOfWait(undefined), undefined)
  assert.equal(approvalOfWait({ meta: { tool: 'bash', reason: 'x'.repeat(400) } }).reason.length, 200, 'the reason is bounded')
})

// A privacy approval keeps its reason out of the model's context, as its audit entry does.
test('a privacy approval names its tool but never its reason (#3144)', () => {
  const wait = { meta: { tool: 'read_file', reason: 'contains the API key', privacy: true, sessionId: 's1' } }
  assert.deepEqual(approvalOfWait(wait), { tool: 'read_file', sessionId: 's1' })
  assert.doesNotMatch(continuationFor(approvalOfWait(wait)).text, /API key/)
  assert.match(continuationFor(approvalOfWait(wait)).text, /approval to run read_file/)
})

// #3144 review: redaction has to happen before the cut. A secret that straddles the 200-character
// boundary would otherwise be sliced in half and never match, so the fragment reaches the model.
test('the reason is redacted and collapsed before it is shortened (#3144)', () => {
  // Built at runtime so the repository's leak scan does not read it as a real key.
  const secret = ['sk', 'live', 'abcdef0123456789'].join('-')
  const redact = value => value.replaceAll(secret, '[redacted]')
  // The secret starts at 190, so a cut-first order keeps its opening fragment in the message while
  // redact-first turns it into `[redacted]` that still fits inside the bound.
  const wait = { meta: { tool: 'bash', reason: `line one\nline two ${'x'.repeat(172)}${secret}` } }
  const kept = approvalOfWait(wait, redact)
  assert.doesNotMatch(kept.reason, new RegExp(['sk', 'live'].join('-')), 'no fragment of the secret survives the cut')
  assert.match(kept.reason, /\[redacted\]/)
  assert.doesNotMatch(kept.reason, /\n/, 'the reason is one line')
  assert.equal(kept.reason.length <= 200, true)
})

// Several approvals can wait on one turn, and a work id outlives the Session that asked.
test('the orphan approvals of one work merge, and only for the Session being resumed (#3144)', () => {
  const records = [
    { tool: 'bash', reason: 'needs sudo', sessionId: 's1' },
    { tool: 'read_file', sessionId: 's1' },
    { tool: 'write_file', reason: 'old chat', sessionId: 's0' },
  ]
  assert.deepEqual(orphanApprovalFor(records, 's1'), { tool: 'bash, read_file', reason: 'needs sudo' })
  assert.deepEqual(orphanApprovalFor(records, 's0'), { tool: 'write_file', reason: 'old chat' })
  assert.equal(orphanApprovalFor(records, 's9'), undefined, 'another Session gets nothing')
  assert.deepEqual(orphanApprovalFor([{ tool: 'bash' }], 's1'), { tool: 'bash' }, 'a wait without a Session still counts')
  assert.equal(orphanApprovalFor([], 's1'), undefined)
  assert.equal(orphanApprovalFor(undefined, 's1'), undefined)
})

// #3144 review: `interrupted` only appears on session-repair turn/end reasons, never on the signal
// an approval sees, so the shutdown guard must not treat it as one.
test('the approval shutdown guard knows the shapes a cancelled agent produces (#3144)', () => {
  assert.equal(hostShutdownSignal({ kind: 'disposed' }), true, 'DSH cancels an agent with disposed')
  assert.equal(hostShutdownSignal({ kind: 'aborted', reason: { kind: 'disposed' } }), true, 'and a nested abort carries it')
  assert.equal(hostShutdownSignal({ kind: 'user' }), false, 'a user cancel is an answer')
  assert.equal(hostShutdownSignal({ kind: 'hook' }), false)
  assert.equal(hostShutdownSignal({ kind: 'interrupted' }), false, 'interrupted is a turn/end reason, not a signal one')
  assert.equal(hostShutdownSignal(undefined), false)
})
