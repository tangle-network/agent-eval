/**
 * `agent-eval real-work <stage> <config.json>`: build a benchmark of real work
 * from merged changes in git history. `build` runs every stage; any other
 * stage runs the incomplete stages up to it. Progress persists in
 * `<outDir>/.work/state.json`, so an interrupted build resumes.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentEvalError, ConfigError } from '../errors'
import { loadRealWorkConfig, type RealWorkConfig } from './config'
import {
  stageAudit,
  stageBuildEnv,
  stageCensus,
  stageGrade,
  stageLaterFix,
  stageProbe,
  stageReport,
  stageRetrieval,
  stageSeal,
  stageSolve,
  stageTimeCut,
} from './pipeline'
import { git } from './process'
import { type BuildContext, openBuild, saveState } from './state'

const PACKAGE_NAME = '@tangle-network/agent-eval'
const BUILDER_REPO = 'tangle-network/agent-eval'
const BUILDER_PATH = 'src/real-work/'

type StageName =
  | 'census'
  | 'build-env'
  | 'grade'
  | 'laterfix'
  | 'timecut'
  | 'solve'
  | 'retrieval'
  | 'probe'
  | 'audit'
  | 'seal'
  | 'report'

const PIPELINE: StageName[] = [
  'census',
  'build-env',
  'grade',
  'laterfix',
  'timecut',
  'solve',
  'retrieval',
  'probe',
  'audit',
  'seal',
  'report',
]

/** The stages each subcommand runs. `seal` stops before the audit, so an auditor can run `report`. */
const SUBCOMMANDS: Record<string, StageName[]> = {
  census: PIPELINE.slice(0, 1),
  'build-env': PIPELINE.slice(0, 2),
  grade: PIPELINE.slice(0, 3),
  laterfix: PIPELINE.slice(0, 4),
  timecut: PIPELINE.slice(0, 5),
  seal: PIPELINE.filter((stage) => stage !== 'audit' && stage !== 'report'),
  report: PIPELINE,
  build: PIPELINE,
}

const USAGE = `usage: agent-eval real-work <${Object.keys(SUBCOMMANDS).join('|')}> <config.json>

Builds a benchmark of real work from merged changes: each task starts at the
code before a merged change, holds back the tests the change added or changed,
and is graded by them. See docs/real-work.md for the config and every page.`

export interface RealWorkCommandIo {
  stdout: (text: string) => void
  stderr: (text: string) => void
}

const PROCESS_IO: RealWorkCommandIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
}

/** The directory of this package: the agent-eval checkout or the installed package. */
function packageRoot(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        if (
          (JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }).name === PACKAGE_NAME
        )
          return dir
      } catch {
        // Not a readable manifest; keep walking.
      }
    }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/**
 * The commit of the builder that ran: HEAD of the agent-eval checkout holding
 * this code. An installed package is not a checkout, so it needs
 * `builderCommit` in the config. A config commit that disagrees with the
 * checkout is refused rather than recorded.
 */
export function resolveBuilderCommit(config: Pick<RealWorkConfig, 'builderCommit'>): string {
  const root = packageRoot()
  if (root !== null) {
    const top = git(['rev-parse', '--show-toplevel'], { cwd: root })
    if (top.ok && realpathSync(top.stdout.trim()) === realpathSync(root)) {
      const head = git(['rev-parse', 'HEAD'], { cwd: root })
      if (head.ok) {
        const commit = head.stdout.trim()
        if (config.builderCommit !== undefined && config.builderCommit !== commit) {
          throw new ConfigError(
            `builderCommit ${config.builderCommit} disagrees with the checkout running the builder (${commit})`,
          )
        }
        return commit
      }
    }
  }
  if (config.builderCommit !== undefined) return config.builderCommit
  throw new ConfigError(
    'cannot resolve the builder commit: run from an agent-eval git checkout, or set builderCommit',
  )
}

async function runStage(
  ctx: BuildContext,
  stage: StageName,
  builder: { commit: string; command: string } | null,
): Promise<{ paused: boolean }> {
  switch (stage) {
    case 'census':
      stageCensus(ctx)
      return { paused: false }
    case 'build-env':
      await stageBuildEnv(ctx)
      return { paused: false }
    case 'grade':
      return await stageGrade(ctx)
    case 'laterfix':
      await stageLaterFix(ctx)
      return { paused: false }
    case 'timecut':
      stageTimeCut(ctx)
      return { paused: false }
    case 'solve':
      await stageSolve(ctx)
      return { paused: false }
    case 'retrieval':
      await stageRetrieval(ctx)
      return { paused: false }
    case 'probe':
      await stageProbe(ctx)
      return { paused: false }
    case 'audit':
      await stageAudit(ctx)
      return { paused: false }
    case 'seal':
      stageSeal(ctx)
      return { paused: false }
    case 'report':
      if (builder === null) throw new Error('the report stage needs the builder identity')
      stageReport(ctx, { repo: BUILDER_REPO, path: BUILDER_PATH, ...builder })
      return { paused: false }
  }
}

export async function runRealWorkCommand(
  argv: readonly string[],
  io: RealWorkCommandIo = PROCESS_IO,
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.stdout(`${USAGE}\n`)
    return 0
  }
  const [subcommand, configPath, ...extra] = argv
  const stages = subcommand === undefined ? undefined : SUBCOMMANDS[subcommand]
  if (stages === undefined || configPath === undefined || extra.length > 0) {
    io.stderr(`${USAGE}\n`)
    return 2
  }
  let config: RealWorkConfig
  try {
    config = loadRealWorkConfig(configPath)
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  try {
    const ctx = openBuild(config)
    // Resolved before any work, so a build that cannot name its builder fails at once.
    const builder = stages.includes('report')
      ? {
          commit: resolveBuilderCommit(config),
          command: config.builderCommand ?? `agent-eval real-work ${subcommand} ${configPath}`,
        }
      : null
    for (const stage of stages) {
      // The report is rewritten on every run: it reads the state, and the state may have moved.
      if (stage !== 'report' && ctx.state.stagesRun.includes(stage)) {
        io.stdout(`stage ${stage} already complete\n`)
        continue
      }
      const { paused } = await runStage(ctx, stage, builder)
      if (paused) {
        saveState(ctx)
        io.stdout(`stage ${stage} paused after ${config.gradeBatchSize} candidates\n`)
        return 0
      }
      if (stage === 'report') {
        io.stdout(
          `wrote the report to ${config.outDir}: ${ctx.state.tasks.length} tasks of ${ctx.state.candidates.length} candidates\n`,
        )
      } else if (stage !== 'probe') {
        // The probe keeps its own record per task, so a config that adds tasks to it is honoured.
        ctx.state.stagesRun.push(stage)
        saveState(ctx)
        io.stdout(`stage ${stage} done\n`)
      }
    }
    return 0
  } catch (error) {
    const message =
      error instanceof AgentEvalError || !(error instanceof Error)
        ? String(error instanceof Error ? error.message : error)
        : (error.stack ?? error.message)
    io.stderr(`real-work build failed: ${message}\n`)
    return 1
  }
}
