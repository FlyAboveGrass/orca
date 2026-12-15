// A note Orca writes into a conversation: its clients show it, its agent is never sent it.

import {
  AGENT_JOURNAL_THREAD_SCOPE,
  type AgentJournalPlainStatusItem
} from '../../../shared/agent-session/journal/agent-session-journal-types'
import { AGENT_SESSION_TURN_NOTICE_PRESENTATION } from '../../../shared/agent-session/journal/agent-session-turn-notice'
import {
  automaticSwitchMovedToSentence,
  automaticSwitchNoteClientMessageId
} from '../../../shared/agent-session/journal/automatic-switch-note'
import { automaticSwitchCutIdentity } from '../../providers/accounts/automatic-account-switch'
import type {
  AutomaticAccountSwitchCut,
  AutomaticAccountSwitchResult
} from '../../providers/accounts/automatic-switch-adapter'
import {
  automaticAccountSwitchOnwardMovedText,
  automaticAccountSwitchOnwardStoppedText,
  automaticAccountSwitchReasonText
} from '../../providers/accounts/automatic-switch-reason'
import type { StructuredAgentSessionHost } from './host/structured-agent-session-host'
import { structuredAgentSessionConversationFence } from './host/structured-agent-session-provider-child'
import type { HostUsageLimitCut } from './recovery/structured-agent-session-usage-limit-chain'
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import type { StructuredAgentSessionAttachContext } from './acquisition/structured-agent-session-attach-context'
import { sameAccountHome } from './recovery/structured-agent-session-usage-limit-relaunch'

/** Writing the same id again revises the note in place. */
export async function writeStructuredAgentSessionOrcaNote(
  host: Pick<StructuredAgentSessionHost, 'deps' | 'conversation'>,
  sessionId: string,
  clientMessageId: string,
  body: AgentJournalPlainStatusItem
): Promise<void> {
  const { journal } = await host.conversation(sessionId)
  await journal.appendItem({ provider: 'orca', clientMessageId }, body, {
    fence: structuredAgentSessionConversationFence(host.deps.store, sessionId),
    turnScope: AGENT_JOURNAL_THREAD_SCOPE
  })
}

/** Appends the quiet inline "Moved to <account>." divider only when a new turn actually starts on
 *  a different account after a usage-limit stop (idempotent per cut). */
export async function noteUsageLimitAccountMoveOnStart(
  context: Pick<StructuredAgentSessionAttachContext, 'deps' | 'sessions' | 'subscribers' | 'now'>,
  sessionId: string,
  before: AgentSessionRecord['launchedAccount'],
  startedFor: string
): Promise<void> {
  const after = context.deps.store.getRecord(sessionId)
  const session = context.sessions.get(sessionId)
  if (
    !before ||
    !after?.launchedAccount ||
    !session ||
    after.location.wslDistro !== null ||
    after.launchedAccount.fence === before.fence
  ) {
    return
  }
  const movedHome = Boolean(
    before.accountHome &&
    after.launchedAccount.accountHome &&
    !sameAccountHome(before.accountHome, after.launchedAccount.accountHome)
  )
  const movedId = Boolean(
    before.accountId !== undefined &&
    after.launchedAccount.accountId !== undefined &&
    before.accountId !== after.launchedAccount.accountId
  )
  if (!movedHome && !movedId) {
    return
  }
  try {
    const cut = await session.journal.reads.usageLimitCut({ excludeSubmission: startedFor })
    if (!cut || cut.signedOut) {
      return
    }
    const auto = context.deps.usageLimitAutoContinue
    const label =
      (after.launchedAccount.accountId
        ? auto?.accountLabel?.(after.provider, after.launchedAccount.accountId)?.label?.trim()
        : undefined) ||
      auto?.launchedAccountLabel?.(after)?.label?.trim() ||
      auto?.usableStartAccount?.(after, context.now())?.label?.trim()
    if (!label) {
      return
    }
    await session.journal.appendItem(
      { provider: 'orca', clientMessageId: automaticSwitchNoteClientMessageId(cut.turnItemId) },
      {
        kind: 'status',
        text: automaticSwitchMovedToSentence(label),
        tone: 'notice',
        presentation: AGENT_SESSION_TURN_NOTICE_PRESENTATION
      },
      {
        fence: structuredAgentSessionConversationFence(context.deps.store, sessionId),
        turnScope: AGENT_JOURNAL_THREAD_SCOPE
      }
    )
    context.subscribers.publish(sessionId, session.journal)
  } catch {
    // Non-fatal: never abort a live turn start if the transcript divider write fails.
  }
}

/** Writes one Orca switch notice per cut identity, revising in place only when text changes. */
export function createAutomaticSwitchNoteWriter(
  host: Pick<StructuredAgentSessionHost, 'deps' | 'conversation'>,
  isOpen: (id: string) => boolean,
  onError: (error: unknown) => void
) {
  const noted = new Map<string, { id: string; text: string }>()
  const pendingMoved = new Map<
    string,
    { id: string; cut: HostUsageLimitCut; text: string; hop?: number }
  >()
  const noteKey = (id: string, cut: HostUsageLimitCut, hop?: number) =>
    hop !== undefined
      ? `${automaticSwitchCutIdentity(id, cut)}:${hop}`
      : automaticSwitchCutIdentity(id, cut)
  const write = async (
    id: string,
    cut: HostUsageLimitCut,
    text: string,
    hop?: number
  ): Promise<boolean> => {
    const key = noteKey(id, cut, hop)
    if (noted.get(key)?.text === text) {
      return true
    }
    const baseId = automaticSwitchNoteClientMessageId(cut.turnItemId)
    const clientMessageId = hop !== undefined ? `${baseId}:${hop}` : baseId
    try {
      await writeStructuredAgentSessionOrcaNote(host, id, clientMessageId, {
        kind: 'status',
        text,
        tone: 'notice',
        presentation: AGENT_SESSION_TURN_NOTICE_PRESENTATION
      })
      noted.set(key, { id, text })
      return true
    } catch (error) {
      onError(error)
      return false
    }
  }
  return {
    flush: async (canWrite: () => boolean = () => true) => {
      for (const [key, entry] of noted) {
        if (!isOpen(entry.id)) {
          noted.delete(key)
        }
      }
      for (const [key, entry] of pendingMoved) {
        if (!isOpen(entry.id)) {
          pendingMoved.delete(key)
        } else if (canWrite() && (await write(entry.id, entry.cut, entry.text, entry.hop))) {
          pendingMoved.delete(key)
        }
      }
    },
    writeResult: async (
      result: AutomaticAccountSwitchResult,
      label: string,
      canWriteReason: (cut: AutomaticAccountSwitchCut) => boolean
    ): Promise<boolean> => {
      if (!('reasons' in result)) {
        const text =
          result.movedFrom && result.movedTo
            ? automaticAccountSwitchOnwardMovedText(result.movedFrom, result.movedTo)
            : result.movedTo
              ? automaticSwitchMovedToSentence(result.movedTo)
              : `Switched this host to the next ${label} account automatically.`
        for (const cut of result.handled?.length ? result.handled : [result]) {
          if (isOpen(cut.id)) {
            const key = noteKey(cut.id, cut.cut, result.hop)
            if (await write(cut.id, cut.cut, text, result.hop)) {
              pendingMoved.delete(key)
            } else {
              pendingMoved.set(key, {
                id: cut.id,
                cut: cut.cut,
                text,
                ...(result.hop !== undefined ? { hop: result.hop } : {})
              })
            }
          }
        }
        for (const { cut, reason, onwardFrom, hop, profiles } of result.skippedReasons ?? []) {
          if (canWriteReason(cut)) {
            const text = onwardFrom
              ? automaticAccountSwitchOnwardStoppedText(onwardFrom, label)
              : automaticAccountSwitchReasonText(reason, label, profiles)
            const wrote = await write(cut.id, cut.cut, text, hop)
            if (onwardFrom || reason === 'stays-on-profile') {
              const key = noteKey(cut.id, cut.cut, hop)
              if (wrote) {
                pendingMoved.delete(key)
              } else {
                pendingMoved.set(key, {
                  id: cut.id,
                  cut: cut.cut,
                  text,
                  ...(hop !== undefined ? { hop } : {})
                })
              }
            }
          }
        }
        return true
      }
      // A cut still waiting has no reason yet, so the sweep must not back off from it.
      let ok = !result.deferred?.length
      for (const { cut, reason, onwardFrom, hop, profiles } of result.reasons) {
        if (canWriteReason(cut)) {
          const text = onwardFrom
            ? automaticAccountSwitchOnwardStoppedText(onwardFrom, label)
            : automaticAccountSwitchReasonText(reason, label, profiles)
          const wrote = await write(cut.id, cut.cut, text, hop)
          if (onwardFrom || reason === 'stays-on-profile') {
            const key = noteKey(cut.id, cut.cut, hop)
            if (wrote) {
              pendingMoved.delete(key)
            } else {
              pendingMoved.set(key, {
                id: cut.id,
                cut: cut.cut,
                text,
                ...(hop !== undefined ? { hop } : {})
              })
            }
          }
          ok = ok && wrote
        }
      }
      return ok
    }
  }
}

/** Removes a note written under `clientMessageId`. */
export async function removeStructuredAgentSessionOrcaNote(
  host: Pick<StructuredAgentSessionHost, 'deps' | 'conversation'>,
  sessionId: string,
  clientMessageId: string
): Promise<void> {
  const { journal } = await host.conversation(sessionId)
  await journal.appendTombstone(
    { provider: 'orca', clientMessageId },
    { fence: structuredAgentSessionConversationFence(host.deps.store, sessionId) }
  )
}
