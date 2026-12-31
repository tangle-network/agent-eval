#!/usr/bin/env node
/**
 * agent-eval CLI.
 *
 *   agent-eval serve [--port 5005] [--host 127.0.0.1]
 *   agent-eval rpc <method>          # one request from stdin → one response on stdout
 *   agent-eval rpc-batch <method>    # JSONL stdin → JSONL stdout
 *   agent-eval analyst-benchmark ... # benchmark a real-model trace analyst
 *   agent-eval supervisor-run report <runDir> [--format headline|markdown|json]
 *   agent-eval search ship <search-ledger.jsonl> --run-kind optimization|eval
 *   agent-eval search show <search-ledger.jsonl>
 *   agent-eval skill-usage <transcripts-dir> [--since 7d]
 *   agent-eval procedure-registry <sessions-dir> [--ledger <path>]... [--since 30d] [--outcomes <file>] [--change-ledger <file>]...
 *   agent-eval real-work <stage|build> <config.json>
 *   agent-eval anytime <runDir> [--axis elapsedMs|tokens|usd] [--judge <name>] [--out page.html] [--data page.json]
 *   agent-eval page-judge <cases.json | run folder> [--with new=<where>] [--reader <name>=<command>]
 *   agent-eval later-fix <git-dir> --changes <changes.jsonl> --observed-at <time> [--reader <command>]
 *   agent-eval openapi [--out path]  # write OpenAPI spec
 *   agent-eval version
 *
 * <method> is one of: judge, listRubrics, version. When omitted, the
 * stdin payload must be a full {method, params} envelope.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { runAnalystBenchmarkCommand } from './analyst/benchmark-command'
import { runAnytimeCommand } from './anytime-command'
import { runBlindPairs } from './blind-pairs'
import { resolveCliLlmConfig } from './cli-config'
import { runPageJudgeCommand } from './page-judge'
import { runProcedureRegistryCommand } from './procedure-registry/command'
import { runLaterFixCommand } from './procedure-registry/later-fix-command'
import { runRealWorkCommand } from './real-work/command'
import { runRolloutReleaseCli } from './rollout/release/hf-dataset'
import { runSearchCommand } from './search-command'
import { runSkillUsageCommand } from './skill-usage/command'
import { replayMeasurementSuite, runMeasurementSuite } from './suite/run'
import { runSupervisorRunCommand } from './supervisor-run/report-command'
import { handleVersion } from './wire/handlers'
import { buildOpenApi } from './wire/openapi'
import { runRpcBatch, runRpcOnce } from './wire/rpc'
import { startServerAsync } from './wire/server'

interface Args {
  command: string
  positional: string[]
  flags: Record<string, string>
}

function parseArgs(argv: string[]): Args {
  const [command, ...rest] = argv
  const positional: string[] = []
  const flags: Record<string, string> = {}
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!
    if (tok.startsWith('--')) {
      const raw = tok.slice(2)
      const equalsAt = raw.indexOf('=')
      if (equalsAt >= 0) {
        flags[raw.slice(0, equalsAt)] = raw.slice(equalsAt + 1)
        continue
      }
      const key = raw
      if (key === 'help') {
        flags[key] = 'true'
        continue
      }
      const next = rest[i + 1]
      if (next != null && !next.startsWith('--')) {
        flags[key] = next
        i++
      } else {
        flags[key] = 'true'
      }
    } else if (tok === '-h') {
      flags.help = 'true'
    } else {
      positional.push(tok)
    }
  }
  return { command: command ?? 'help', positional, flags }
}

const HELP = `agent-eval: evaluation RPC and HTTP server.

Commands:
  run <suite.json> [--out directory]
        Measure assigned items and controls. Writes the suite, ledger and report to a fresh run directory.
  replay <directory>
        Recompute the report from the stored suite and measurement ledger.
  serve [--port 5005] [--host 127.0.0.1]
        Start the HTTP server. POST /v1/judge, GET /v1/rubrics, GET /v1/version, GET /openapi.json.
  rpc <method>
        Read one JSON object from stdin (the params for <method>), write one
        JSON object to stdout. Methods: judge, listRubrics, version.
  rpc-batch <method>
        Like 'rpc' but JSONL in / JSONL out.
  openapi [--out openapi.json]
        Write the OpenAPI 3.1 spec.
  rollout-release <ledger.jsonl...> --out <dir> [--formats sft,verifiers,rft,raw] [--include-proposers] [--denylist <terms.txt>] [--push <org/name>]
        Build a HuggingFace-ready dataset dir from tangle.rollout.v1 ledgers:
        validate, fail-closed split and license filters, drop any line with a
        secret or private detail, scrub, export formats + card.
  analyst-benchmark --dataset <agentrx|codetracebench> --labels <path> --trace-dir <path> [--artifact-dir <path>] --out <dir> ...
        Compare an empty baseline with a real-model trace analyst on public labels.
        Run with --help for all required inputs and controls.
  supervisor-run rollouts [<runDir>...] [--sessions [<harness>:]<path>]... [--since <ISO>] [--gate-receipts <file>] [--denylist <file>] --out <ledger.jsonl>
        Import Discovery run dirs, native harness sessions and beelink-gate receipts
        into one rollout ledger; rows with any secret or private detail are dropped.
  supervisor-run report <runDir> [--format headline|markdown|json]
        Report one Runtime or loops supervisor run directory. The status comes
        from Runtime's own result.json / failure.json; every missing measurement
        stays named. Exits 1 when the directory cannot be read.
  supervisor-run organization [[<id>=]<runDir>...] [--journal|--sessions|--rollouts|--spans <source>]... [--design [<arm>=]<design.json>]... [--observations <rows.json> --assignments <roster.json> --baseline <arm> --treatment <arm>] [--search <ledger.jsonl>] [--validity-plan <sealed.json>]
        Describe the organization each run record shows as features, check each
        arm's declared invariants, and report arms as assigned with formation
        as an outcome. Run with --help for every source and flag.
  search ship <search-ledger.jsonl> --run-kind optimization|eval [--content full|digests]
        Ship a search ledger and its blobs to the hosted store in TANGLE_INGEST_URL,
        starting from the store's head. Run with --help for the environment it reads.
  search show <search-ledger.jsonl>
        Verify a search ledger and print its summary: leading nodes, recently
        discarded nodes and recent proposals, the same text a proposer reads.
  skill-usage <transcripts-dir> [--since <7d|36h|90m|ISO time>] [--format both|json|table] [--limit <rows>] [--pricing <rates.json>] [--documents <inventory.json>]
        Read a directory of Claude Code transcripts and report each skill and
        version: invocations by agent, user and harness, sessions, and the tool
        calls, tool errors, tokens, wall time and cost after its first invocation.
        The JSON report goes to stdout and the table to stderr.
  procedure-registry <sessions-dir> [--ledger <search-ledger.jsonl>]... [--since <7d|36h|90m|ISO time>] [--outcomes <changes.json>] [--change-ledger <changes.jsonl>]... [--intents [<labeler.mjs>]] [--format both|json|table] [--limit <rows>] [--pricing <rates.json>]
        Join search ledgers and recorded Claude Code sessions on the version digest:
        per procedure version, its lineage, every execution, tokens, cost and wall
        time, the outcome of the changes its sessions produced, and the decisions
        taken on it. With --intents, also each typed turn's intent: the versions
        that served it, its cost and how it ended; the labeler module's default
        export labels turns, and without one no turn has a kind or a correction.
        The JSON registry goes to stdout and the table to stderr.
  real-work <census|build-env|grade|laterfix|timecut|seal|report|build> <config.json>
        Build a benchmark of real work from merged changes in git history: each
        task starts before a merged change, holds back the tests it added or
        changed, and is graded by them. 'build' runs every stage; progress
        persists under the config's outDir, so a stopped build resumes.
  later-fix <git-dir> --changes <changes.jsonl> --observed-at <ISO time> [--reader <command>] [--read-refs <refs.txt>] [--max-readings <n>] [--reader-timeout <seconds>] [--pairs <out.jsonl>]
        Read which listed merged changes a later merge fixed within 7 days, from
        one git directory, as ChangeOutcome JSONL. Without --reader, blame and
        fix words decide (no model call); with it, the command reads each blame
        pair ({system, user} JSON on stdin, the reply on stdout), and a failed,
        capped or unparseable reading, or an open window, is unknown (null).
  blind-pairs <manifest.json> <new-folder> [votes.json ...]
        Make an offline page on which people choose between two pictures or texts, or read their votes and each judge's.
  anytime <runDir> [--axis elapsedMs|tokens|usd] [--judge <name>[@<version>]] [--target <score>] [--limit <text>]... [--out <page.html>] [--data <page.json>] [--private]
        What each arm of a runArms run had to show for every amount it spent: every run, failed and killed ones
        included, each retained version one click away, and the verdict at the budget declared before the run.
        Works on a run that is still going. --limit states something the run cannot show and may be repeated.
        Credentials, personal data and local paths are removed unless --private.
  page-judge <cases.json | run folder> [--with new=<address or folder>] [--reader <name>=<command>] [--out <folder>]
        Blind readers score today's page, its replacement and a real company's page, with two broken copies among
        them: faults with their place, scores and an advisory verdict. Run with --help for every option.
  version
        Print server + wire-protocol version JSON.

Judge provider:
  Set AGENT_EVAL_LLM_BASE_URL, AGENT_EVAL_LLM_API_KEY, and AGENT_EVAL_LLM_MODEL.
  OPENAI_* and TANGLE_* equivalents are also accepted. This binary is the only
  place that reads a provider credential; the library never does. Without both
  a base URL and a key, /v1/judge refuses with llm_not_configured.

Without arguments, prints this help.`

async function main(): Promise<number> {
  const { command, positional, flags } = parseArgs(process.argv.slice(2))
  assertKnownFlags(command, flags)

  if (command === 'analyst-benchmark' && flags.help === 'true') {
    return await runAnalystBenchmarkCommand(process.argv.slice(3))
  }
  if (command === 'search') return await runSearchCommand(process.argv.slice(3))
  if (command === 'real-work') return await runRealWorkCommand(process.argv.slice(3))
  if (command === 'blind-pairs' && !flags.help) return runBlindPairs(positional)
  if (command === 'anytime' && !flags.help) return runAnytimeCommand(process.argv.slice(3))
  if (command === 'page-judge') return await runPageJudgeCommand(process.argv.slice(3))
  if (command === 'later-fix') return await runLaterFixCommand(process.argv.slice(3))
  if (flags.help === 'true') {
    process.stdout.write(`${HELP}\n`)
    return 0
  }

  switch (command) {
    case 'run':
    case 'replay': {
      if (positional.length !== 1) throw new Error(`${command} requires one path`)
      const path = positional[0]!
      const result =
        command === 'replay'
          ? replayMeasurementSuite(path)
          : await runMeasurementSuite(
              JSON.parse(readFileSync(path, 'utf8')),
              flags.out ?? 'eval-runs',
            )
      process.stdout.write(`${JSON.stringify(result)}\n`)
      const report = 'report' in result ? result.report : result
      return report.controls.some((c) => c.status === 'refused') ? 2 : 0
    }
    case 'serve': {
      const port = parsePort(flags.port ?? '5005')
      const host = flags.host ?? '127.0.0.1'
      const llm = resolveCliLlmConfig()
      const { server } = await startServerAsync({
        port,
        host,
        ...(llm.chat ? { chat: llm.chat } : {}),
        ...(llm.model ? { judgeModel: llm.model } : {}),
      })
      // Keep process alive on SIGINT/SIGTERM
      const shutdown = (sig: string) => {
        // eslint-disable-next-line no-console
        console.log(`[agent-eval] received ${sig}, shutting down`)
        server.close(() => process.exit(0))
        // Force exit after 5s if close hangs
        setTimeout(() => process.exit(1), 5000).unref()
      }
      process.on('SIGINT', () => shutdown('SIGINT'))
      process.on('SIGTERM', () => shutdown('SIGTERM'))
      // Block forever
      await new Promise(() => {})
      return 0
    }
    case 'rpc': {
      const [method] = positional
      const llm = resolveCliLlmConfig()
      return await runRpcOnce(method, {
        ...(llm.chat ? { chat: llm.chat } : {}),
        ...(llm.model ? { judgeModel: llm.model } : {}),
      })
    }
    case 'rpc-batch': {
      const [method] = positional
      const llm = resolveCliLlmConfig()
      return await runRpcBatch(method, {
        ...(llm.chat ? { chat: llm.chat } : {}),
        ...(llm.model ? { judgeModel: llm.model } : {}),
      })
    }
    case 'openapi': {
      const out = flags.out ?? 'openapi.json'
      const spec = buildOpenApi(handleVersion().version)
      writeFileSync(out, `${JSON.stringify(spec, null, 2)}\n`, 'utf-8')
      // eslint-disable-next-line no-console
      console.log(`[agent-eval] wrote OpenAPI 3.1 spec to ${out}`)
      return 0
    }
    case 'rollout-release': {
      // The subcommand owns its own flag grammar (multi-value --formats,
      // boolean --include-proposers) — pass raw argv through untouched.
      return await runRolloutReleaseCli(process.argv.slice(3))
    }
    case 'analyst-benchmark': {
      return await runAnalystBenchmarkCommand(process.argv.slice(3))
    }
    case 'supervisor-run': {
      // The subcommand owns its own flag grammar; pass raw argv through.
      return await runSupervisorRunCommand(process.argv.slice(3))
    }
    case 'skill-usage': {
      return await runSkillUsageCommand(process.argv.slice(3))
    }
    case 'procedure-registry': {
      return await runProcedureRegistryCommand(process.argv.slice(3))
    }
    case 'version': {
      process.stdout.write(`${JSON.stringify(handleVersion(), null, 2)}\n`)
      return 0
    }
    case '--version': {
      process.stdout.write(`${handleVersion().version}\n`)
      return 0
    }
    case 'help':
    case '--help':
    case '-h':
    case '':
      process.stdout.write(`${HELP}\n`)
      return 0
    default:
      process.stderr.write(`unknown command: ${command}\n${HELP}\n`)
      return 1
  }
}

const FLAGS_BY_COMMAND: Record<string, ReadonlySet<string>> = {
  run: new Set(['help', 'out']),
  replay: new Set(['help']),
  serve: new Set(['help', 'host', 'port']),
  rpc: new Set(['help']),
  'rpc-batch': new Set(['help']),
  openapi: new Set(['help', 'out']),
  version: new Set(['help']),
  help: new Set(),
  '--help': new Set(),
  '-h': new Set(),
  'blind-pairs': new Set(['help']),
  '--version': new Set(),
  '': new Set(),
}

function assertKnownFlags(command: string, flags: Record<string, string>): void {
  // These subcommands parse their own argv.
  if (
    command === 'rollout-release' ||
    command === 'analyst-benchmark' ||
    command === 'supervisor-run' ||
    command === 'skill-usage' ||
    command === 'procedure-registry' ||
    command === 'real-work' ||
    command === 'later-fix' ||
    command === 'page-judge' ||
    command === 'anytime' ||
    command === 'search'
  ) {
    return
  }
  const allowed = FLAGS_BY_COMMAND[command]
  if (!allowed) return
  const unknown = Object.keys(flags).filter((flag) => !allowed.has(flag))
  if (unknown.length > 0) {
    throw new Error(`unknown flag for ${command || 'help'}: --${unknown[0]}`)
  }
}

function parsePort(raw: string): number {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`--port must be an integer from 0 to 65535; received ${JSON.stringify(raw)}`)
  }
  return port
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[agent-eval] cli error:', err)
    process.exitCode = 1
  })
