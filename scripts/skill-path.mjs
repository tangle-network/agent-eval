import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// A filtered checkout can supply the same file from outside the repository.
// Published references always name the tracked document.
export const skillDocument = '.claude/skills/agent-eval/SKILL.md'
export const skillOverride = process.env.AGENT_EVAL_SKILL_PATH
export const skillPath = skillOverride
  ? resolve(skillOverride)
  : fileURLToPath(new URL(`../${skillDocument}`, import.meta.url))
