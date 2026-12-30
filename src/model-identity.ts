/**
 * What a model id says about itself. It imports nothing, so a run executor can load it at startup
 * without the profile and run-record schemas.
 */

/** Model sentinel for a vendor-locked harness that supports none of the swept models:
 *  it carries no provider prefix, so `harnessSupportsModel` accepts it and the harness
 *  resolves it to its own native default model at runtime. Lets `expandProfileAxes`
 *  snap-instead-of-drop without a per-harness flagship table that would rot as router
 *  catalogs change. */
export const HARNESS_NATIVE_MODEL = 'default'

/**
 * The one snapshot grammar for provider model ids: the pinned name and its snapshot token, or
 * nothing for a moving alias. A routing tier (`:free`, `:batch`) may follow the snapshot. Pinned
 * forms: one opaque `@token`, a Vertex-style `:date-token` or Bedrock-style `:0` revision, a valid
 * ISO or compact date, Router's `-MMDD`, otherwise a `-YYMM` release (`devstral-2512`), and Claude
 * ids from 4.6 on, which Anthropic serves under one fixed id with no dated form (`claude-sonnet-5`,
 * `claude-sonnet-4.6`; the id is its own snapshot, token `''`).
 * Routing selectors such as `@preset/name`, impossible dates, a token ending in `.` or `-`,
 * surrounding whitespace and older Claude aliases (`claude-sonnet-4-5`) pin nothing.
 */
export function modelSnapshot(model: string): { name: string; snapshot: string } | undefined {
  if (model.trim() !== model) return undefined
  const id = model.replace(/:(?:batch|free)$/iu, '')
  const tagged =
    /^([^@]+)@([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)$/u.exec(id) ??
    /^(.+):(date-[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?|\d(?:[\d._-]*\d)?)$/iu.exec(id)
  if (tagged) return { name: tagged[1]!, snapshot: tagged[2]! }
  const dated =
    /^(.+)-(\d{4})-(\d{2})-(\d{2})$/u.exec(id) ??
    /^(.+)-(\d{4})(\d{2})(\d{2})$/u.exec(id) ??
    /^(.+)-()(\d{2})(\d{2})$/u.exec(id)
  if (dated && validSnapshotDate(dated[2] || undefined, dated[3]!, dated[4]!))
    return { name: dated[1]!, snapshot: id.slice(dated[1]!.length + 1) }
  const release = /^(.+)-(2\d(?:0[1-9]|1[0-2]))$/u.exec(id)
  if (release) return { name: release[1]!, snapshot: release[2]! }
  const claude = /(?:^|\/)claude-[a-z]+-(\d{1,2})(?:[.-](\d{1,2}))?$/iu.exec(id)
  if (claude && Number(claude[1]) * 100 + Number(claude[2] ?? 0) >= 406)
    return { name: id, snapshot: '' }
  return undefined
}

/** Whether a model id pins a snapshot under {@link modelSnapshot}. */
export function modelHasSnapshot(model: string): boolean {
  return modelSnapshot(model) !== undefined
}

function validSnapshotDate(year: string | undefined, month: string, day: string): boolean {
  const monthNumber = Number(month)
  const dayNumber = Number(day)
  if (!Number.isInteger(monthNumber) || monthNumber < 1 || monthNumber > 12) return false

  const yearNumber = year === undefined ? undefined : Number(year)
  const leapYear =
    yearNumber === undefined ||
    (yearNumber % 4 === 0 && (yearNumber % 100 !== 0 || yearNumber % 400 === 0))
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return Number.isInteger(dayNumber) && dayNumber >= 1 && dayNumber <= daysInMonth[monthNumber - 1]!
}
