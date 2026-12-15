import { expect, it, vi } from 'vitest'
import { usageLimitAccountSources } from '../../../../runtime/agent-session/installation/usage-limit-account-usage'
import { readTestJournalSnapshot } from '../../../agent-session-journal/journal-observation.test-support'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_SESSION as SESSION
} from './structured-agent-session-host-test-data.test-fixture'
import { createQueuedMessageTestRig } from './structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from './structured-agent-session-queued-message-rig-provider.test-fixture'
import { appendUsageLimitedTurn } from './structured-agent-session-usage-limited-turn.test-fixture'

const RESET = NOW + 60 * 60_000

it('leaves transcript untouched on account switch while auto-continue is off, and appends Moved to only when the next turn starts', async () => {
  const homeA = { variable: 'CLAUDE_CONFIG_DIR', path: '/tmp/claude-move-divider-a' }
  const homeB = { variable: 'CLAUDE_CONFIG_DIR', path: '/tmp/claude-move-divider-b' }
  let currentHome = homeA
  const rig = await createQueuedMessageTestRig({
    agent: 'claude',
    restartable: true,
    attach: { accountHome: homeA },
    acquiredAccountHome: () => currentHome,
    hostDeps: { launchAccountHome: async () => currentHome },
    now: () => NOW + 1,
    usageLimitAutoContinue: {
      isEnabled: () => false,
      isWorkspaceAsleep: () => false,
      subscribe: () => () => {},
      accountWitness: () => currentHome.path,
      usableStartAccount: () => ({ label: 'Personal Claude' })
    }
  })
  try {
    const { host, store } = rig
    const { journal } = await host.conversation(SESSION)
    await host.setSessionTabVisibility(SESSION, true)
    await eventually(() =>
      expect(host.collaboratorsForTests().sessions.get(SESSION)?.child?.phase).toBe('ready')
    )
    await appendUsageLimitedTurn(journal, {
      resetsAt: RESET,
      fence: store.getRecord(SESSION)!.lease.runtimeFence
    })

    // Switch accounts with auto-continue off: no divider written, launchedAccount unchanged, limit cut intact.
    currentHome = homeB
    await host.usageLimitContinue.tick()
    const beforeSend = (await readTestJournalSnapshot(journal)).items
    expect(beforeSend.some((i) => i.body.kind === 'status' && /Moved to/.test(i.body.text))).toBe(
      false
    )
    expect(store.getRecord(SESSION)?.launchedAccount?.accountHome).toEqual(homeA)
    const cut = await journal.reads.usageLimitCut()
    expect(cut).not.toBeNull()
    const state = host.usageLimitContinue.readState(SESSION, cut)
    expect(state?.continueAt ?? state?.resetsAt).toBe(RESET)

    // User sends next message: move commits on turn start, divider lands before the user message, limit cut clears.
    const sent = rig.send('Keep going on Personal')
    expect(await sent.result).toMatchObject({ ok: true })
    await eventually(async () => {
      const items = (await readTestJournalSnapshot(journal)).items
      const dividerIndex = items.findIndex(
        (i) => i.body.kind === 'status' && i.body.text === 'Moved to Personal Claude.'
      )
      const userIndex = items.findIndex(
        (i) =>
          i.body.kind === 'message' &&
          i.body.role === 'user' &&
          i.body.blocks.some((b) => b.type === 'text' && b.text === 'Keep going on Personal')
      )
      expect(dividerIndex).toBeGreaterThan(-1)
      expect(userIndex).toBeGreaterThan(dividerIndex)
    })
    expect(store.getRecord(SESSION)?.launchedAccount?.accountHome).toEqual(homeB)
    expect(await journal.reads.usageLimitCut()).toBeNull()
  } finally {
    await rig.dispose()
  }
})

it('writes Moved to divider on next turn start even when the target account is cooling down or spent', async () => {
  const homeA = { variable: 'CLAUDE_CONFIG_DIR', path: '/tmp/claude-move-divider-cool-a' }
  const homeB = { variable: 'CLAUDE_CONFIG_DIR', path: '/tmp/claude-move-divider-cool-b' }
  let currentHome = homeA
  const rig = await createQueuedMessageTestRig({
    agent: 'claude',
    restartable: true,
    attach: { accountHome: homeA },
    acquiredAccountHome: () => currentHome,
    hostDeps: { launchAccountHome: async () => currentHome },
    now: () => NOW + 1,
    usageLimitAutoContinue: {
      isEnabled: () => false,
      isWorkspaceAsleep: () => false,
      subscribe: () => () => {},
      accountWitness: () => currentHome.path,
      usableStartAccount: () => null,
      launchedAccountLabel: () => ({ label: 'Cooling Personal Claude' })
    }
  })
  try {
    const { host, store } = rig
    const { journal } = await host.conversation(SESSION)
    await host.setSessionTabVisibility(SESSION, true)
    await eventually(() =>
      expect(host.collaboratorsForTests().sessions.get(SESSION)?.child?.phase).toBe('ready')
    )
    await appendUsageLimitedTurn(journal, {
      resetsAt: RESET,
      fence: store.getRecord(SESSION)!.lease.runtimeFence
    })
    currentHome = homeB
    const sent = rig.send('Force send on cooling account')
    expect(await sent.result).toMatchObject({ ok: true })
    await eventually(async () => {
      const items = (await readTestJournalSnapshot(journal)).items
      expect(
        items.some(
          (i) => i.body.kind === 'status' && i.body.text === 'Moved to Cooling Personal Claude.'
        )
      ).toBe(true)
    })
  } finally {
    await rig.dispose()
  }
})

it('names the launched Codex account when selection changes before the journal read', async () => {
  const home = { variable: 'CODEX_HOME', path: '/tmp/codex-move-shared' }
  let selected = 'a'
  const sources = usageLimitAccountSources({
    settings: (): Record<string, unknown> => ({
      activeCodexManagedAccountId: selected,
      codexManagedAccounts: [
        { id: 'b', email: 'B' },
        { id: 'c', email: 'C' }
      ]
    }),
    rateLimits: () => null,
    shellEnvironment: async () => ({}),
    shellEnvironmentRevision: () => 1,
    claudeLaunchEnv: () => ({})
  })
  const rig = await createQueuedMessageTestRig({
    restartable: true,
    attach: { accountHome: home },
    acquiredAccountHome: () => home,
    accountKey: () => selected,
    now: () => NOW + 1,
    usageLimitAutoContinue: {
      isEnabled: () => false,
      isWorkspaceAsleep: () => false,
      subscribe: () => () => {},
      launchedAccountLabel: sources.launchedAccountLabel
    }
  })
  try {
    const { host, store } = rig
    const { journal } = await host.conversation(SESSION)
    await host.setSessionTabVisibility(SESSION, true)
    await eventually(() => expect(store.getRecord(SESSION)?.launchedAccount?.accountId).toBe('a'))
    await appendUsageLimitedTurn(journal, {
      resetsAt: RESET,
      fence: store.getRecord(SESSION)!.lease.runtimeFence
    })
    const read = journal.reads.usageLimitCut.bind(journal.reads)
    const spy = vi.spyOn(journal.reads, 'usageLimitCut').mockImplementation((options) => {
      if (options?.excludeSubmission !== undefined) {
        selected = 'c'
      }
      return read(options)
    })
    selected = 'b'
    expect(await rig.send('Continue on B').result).toMatchObject({ ok: true })
    await eventually(async () => {
      expect(selected).toBe('c')
      const { items } = await readTestJournalSnapshot(journal)
      expect(
        items.flatMap((i) =>
          i.body.kind === 'status' && i.body.text.startsWith('Moved to ') ? [i.body.text] : []
        )
      ).toEqual(['Moved to B.'])
    })
    spy.mockRestore()
  } finally {
    await rig.dispose()
  }
})
