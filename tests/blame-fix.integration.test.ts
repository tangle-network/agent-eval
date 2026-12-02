/**
 * A blame-confirmed fix, through `blameConfirmedFixes`, on a real git
 * repository this test builds. No mock of blame, of the diff, or of the clock
 * the commits carry.
 *
 * A later merge within 7 days fixes an earlier one when its diff deletes a
 * line the earlier merge added, git blame on the later merge's parent
 * attributes that line to the earlier merge, and the later text cites the
 * earlier change, uses a fix word, or reverts it. The outcome names the method.
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type BlameFixChange,
  blameConfirmedFixes,
  type ChangeOutcome,
  indexChangeOutcomes,
} from '../src/procedure-registry/change-outcome'

const OBSERVED = '2026-12-01T00:00:00Z'
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function gitEnv(date?: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'Ada',
    GIT_AUTHOR_EMAIL: 'ada@example.com',
    GIT_COMMITTER_NAME: 'Ada',
    GIT_COMMITTER_EMAIL: 'ada@example.com',
    GIT_ALLOW_TEST_IDENTITY: '1',
    ...(date === undefined ? {} : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
  }
}

function git(repo: string, args: string[], date?: string): void {
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, env: gitEnv(date) })
}

function head(repo: string): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
}

function initRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'blame-fix-'))
  roots.push(repo)
  git(repo, ['init', '-b', 'main'])
  return repo
}

function commitFile(repo: string, body: string, message: string, date: string): string {
  writeFileSync(join(repo, 'note.txt'), body)
  git(repo, ['add', 'note.txt'])
  git(repo, ['commit', '--no-gpg-sign', '-m', message], date)
  return head(repo)
}

function fixes(
  repo: string,
  changes: readonly BlameFixChange[],
  observedAt = OBSERVED,
): ChangeOutcome[] {
  return blameConfirmedFixes(repo, changes, { observedAt }).outcomes
}

function of(outcomes: ChangeOutcome[], ref: string): ChangeOutcome {
  const found = outcomes.find((outcome) => outcome.ref === ref)
  if (found === undefined) throw new Error(`missing ${ref}`)
  return found
}

describe('blame-confirmed fix', () => {
  it('confirms a merge whose later commit deletes a line the branch added and says fix', () => {
    const repo = initRepo()
    const base = commitFile(repo, 'alpha\n', 'start', '2026-11-01T00:00:00Z')
    git(repo, ['checkout', '-b', 'change'])
    commitFile(repo, 'alpha\nbeta\n', 'add beta', '2026-11-02T00:00:00Z')
    git(repo, ['checkout', 'main'])
    git(
      repo,
      ['merge', '--no-ff', '--no-gpg-sign', '-m', 'Merge change', 'change'],
      '2026-11-02T01:00:00Z',
    )
    const merge = head(repo)
    const later = commitFile(repo, 'alpha\n', 'fix: drop beta (#2)', '2026-11-03T00:00:00Z')
    const result = blameConfirmedFixes(
      repo,
      [
        {
          ref: 'example/notes#2',
          merge,
          parent: base,
          mergedAt: '2026-11-02T01:00:00Z',
          text: 'Merge change',
        },
        {
          ref: 'example/notes#3',
          merge: later,
          parent: merge,
          mergedAt: '2026-11-03T00:00:00Z',
          text: 'fix: drop beta (#2)',
        },
      ],
      { observedAt: OBSERVED },
    )
    const outcomes = result.outcomes
    expect(result.pairs).toEqual([{ earlier: 'example/notes#2', later: 'example/notes#3' }])
    expect(of(outcomes, 'example/notes#2')).toMatchObject({
      hotfixed: true,
      hotfixMethod: 'blame-confirmed',
      hotfixWindowDays: 7,
    })
    expect(of(outcomes, 'example/notes#3').hotfixed).toBe(false)
    const indexed = indexChangeOutcomes(outcomes)
    expect(indexed.byRef.get('example/notes#2')?.hotfixMethod).toBe('blame-confirmed')
    expect(indexed.byRef.get('example/notes#2')?.hotfixed).toBe(true)
  })

  it('does not confirm a deleted line blame gives to an older commit', () => {
    const repo = initRepo()
    const base = commitFile(repo, 'alpha\nbeta\n', 'start with beta', '2026-11-01T00:00:00Z')
    const merge = commitFile(repo, 'alpha\nbeta\ngamma\n', 'add gamma', '2026-11-02T00:00:00Z')
    const later = commitFile(
      repo,
      'alpha\ngamma\n',
      'fix the old beta line',
      '2026-11-03T00:00:00Z',
    )
    const outcomes = fixes(repo, [
      {
        ref: 'example/notes#2',
        merge,
        parent: base,
        mergedAt: '2026-11-02T00:00:00Z',
        text: 'add gamma',
      },
      {
        ref: 'example/notes#3',
        merge: later,
        parent: merge,
        mergedAt: '2026-11-03T00:00:00Z',
        text: 'fix the old beta line',
      },
    ])
    expect(of(outcomes, 'example/notes#2').hotfixed).toBe(false)
  })

  it('does not confirm a deletion whose message is a different change', () => {
    const repo = initRepo()
    const base = commitFile(repo, 'alpha\n', 'start', '2026-11-01T00:00:00Z')
    const merge = commitFile(repo, 'alpha\nbeta\n', 'add beta', '2026-11-02T00:00:00Z')
    const later = commitFile(repo, 'alpha\n', 'refresh the layout', '2026-11-03T00:00:00Z')
    const outcomes = fixes(repo, [
      {
        ref: 'example/notes#2',
        merge,
        parent: base,
        mergedAt: '2026-11-02T00:00:00Z',
        text: 'add beta',
      },
      {
        ref: 'example/notes#3',
        merge: later,
        parent: merge,
        mergedAt: '2026-11-03T00:00:00Z',
        text: 'refresh the layout',
      },
    ])
    expect(of(outcomes, 'example/notes#2').hotfixed).toBe(false)
  })

  it('does not confirm a later commit that only adds lines', () => {
    const repo = initRepo()
    const base = commitFile(repo, 'alpha\n', 'start', '2026-11-01T00:00:00Z')
    const merge = commitFile(repo, 'alpha\nbeta\n', 'add beta', '2026-11-02T00:00:00Z')
    const later = commitFile(repo, 'alpha\nbeta\ngamma\n', 'fix: follow #2', '2026-11-03T00:00:00Z')
    const outcomes = fixes(repo, [
      {
        ref: 'example/notes#2',
        merge,
        parent: base,
        mergedAt: '2026-11-02T00:00:00Z',
        text: 'add beta',
      },
      {
        ref: 'example/notes#3',
        merge: later,
        parent: merge,
        mergedAt: '2026-11-03T00:00:00Z',
        text: 'fix: follow #2',
      },
    ])
    expect(of(outcomes, 'example/notes#2').hotfixed).toBe(false)
  })

  it('confirms a revert of this merge that names the commit by a short sha', () => {
    const repo = initRepo()
    const base = commitFile(repo, 'alpha\n', 'start', '2026-11-01T00:00:00Z')
    const merge = commitFile(repo, 'alpha\nbeta\n', 'add beta', '2026-11-02T00:00:00Z')
    const later = commitFile(
      repo,
      'alpha\n',
      'This reverts commit ' + merge.slice(0, 8),
      '2026-11-03T00:00:00Z',
    )
    const outcomes = fixes(repo, [
      {
        ref: 'example/notes#2',
        merge,
        parent: base,
        mergedAt: '2026-11-02T00:00:00Z',
        text: 'add beta',
      },
      {
        ref: 'example/notes#3',
        merge: later,
        parent: merge,
        mergedAt: '2026-11-03T00:00:00Z',
        text: 'This reverts commit ' + merge.slice(0, 8),
      },
    ])
    expect(of(outcomes, 'example/notes#2').hotfixed).toBe(true)
  })

  it('ignores a confirming commit that lands after seven days', () => {
    const repo = initRepo()
    const base = commitFile(repo, 'alpha\n', 'start', '2026-11-01T00:00:00Z')
    const merge = commitFile(repo, 'alpha\nbeta\n', 'add beta', '2026-11-02T00:00:00Z')
    const later = commitFile(repo, 'alpha\n', 'fix: drop beta (#2)', '2026-11-10T00:00:00Z')
    const outcomes = fixes(repo, [
      {
        ref: 'example/notes#2',
        merge,
        parent: base,
        mergedAt: '2026-11-02T00:00:00Z',
        text: 'add beta',
      },
      {
        ref: 'example/notes#3',
        merge: later,
        parent: merge,
        mergedAt: '2026-11-10T00:00:00Z',
        text: 'fix: drop beta (#2)',
      },
    ])
    expect(of(outcomes, 'example/notes#2').hotfixed).toBe(false)
  })

  it('leaves the outcome unknown when the seven days are still open', () => {
    const repo = initRepo()
    const base = commitFile(repo, 'alpha\n', 'start', '2026-11-01T00:00:00Z')
    const merge = commitFile(repo, 'alpha\nbeta\n', 'add beta', '2026-11-02T00:00:00Z')
    const outcomes = fixes(
      repo,
      [
        {
          ref: 'example/notes#2',
          merge,
          parent: base,
          mergedAt: '2026-11-02T00:00:00Z',
          text: 'add beta',
        },
      ],
      '2026-11-03T00:00:00Z',
    )
    expect(of(outcomes, 'example/notes#2').hotfixed).toBe(null)
    expect(of(outcomes, 'example/notes#2').hotfixMethod).toBe('blame-confirmed')
  })

  it('drops the method when the outcome was judged over another window', () => {
    const indexed = indexChangeOutcomes([
      {
        ref: 'example/notes#9',
        merged: true,
        gateGreenFirstTry: null,
        hotfixed: false,
        hotfixWindowDays: 14,
        hotfixMethod: 'blame-confirmed',
      },
    ])
    expect(indexed.byRef.get('example/notes#9')).toEqual({
      ref: 'example/notes#9',
      merged: true,
      gateGreenFirstTry: null,
      hotfixed: null,
    })
    expect(indexed.otherWindow).toBe(1)
  })
})
