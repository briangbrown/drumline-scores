import { addDays, denverLocalToUtc } from '../time'

// ---------------------------------------------------------------------------
// Cron expansion for the simulated scheduler
//
// Expands the five-field cron expressions from score-sync.yml (written in
// America/Denver, as the workflow declares) into concrete fire times.
// ---------------------------------------------------------------------------

type CronFields = {
  minutes: Array<number>
  hours: Array<number>
  daysOfMonth: Set<number> | null // null = any
  months: Set<number> | null
  daysOfWeek: Set<number> | null
}

function parseField(field: string, min: number, max: number): Array<number> {
  const values = new Set<number>()
  for (const part of field.split(',')) {
    const [rangePart, stepPart] = part.split('/')
    const step = stepPart ? parseInt(stepPart, 10) : 1
    let lo: number
    let hi: number
    if (rangePart === '*') {
      lo = min
      hi = max
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-').map((s) => parseInt(s, 10))
      lo = a
      hi = b
    } else {
      lo = parseInt(rangePart, 10)
      hi = stepPart ? max : lo
    }
    if (isNaN(lo) || isNaN(hi) || isNaN(step) || step < 1 || lo < min || hi > max) {
      throw new Error(`Unsupported cron field "${field}"`)
    }
    for (let v = lo; v <= hi; v += step) values.add(v)
  }
  return [...values].sort((a, b) => a - b)
}

function parseCron(expression: string): CronFields {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) throw new Error(`Expected 5 cron fields: "${expression}"`)
  const [min, hour, dom, mon, dow] = fields
  return {
    minutes: parseField(min, 0, 59),
    hours: parseField(hour, 0, 23),
    daysOfMonth: dom === '*' ? null : new Set(parseField(dom, 1, 31)),
    months: mon === '*' ? null : new Set(parseField(mon, 1, 12)),
    daysOfWeek: dow === '*' ? null : new Set(parseField(dow, 0, 6)),
  }
}

function matchesDate(fields: CronFields, isoDate: string): boolean {
  const [y, m, d] = isoDate.split('-').map((s) => parseInt(s, 10))
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  if (fields.months && !fields.months.has(m)) return false
  // Standard cron: when both day fields are restricted, either may match.
  if (fields.daysOfMonth && fields.daysOfWeek) {
    return fields.daysOfMonth.has(d) || fields.daysOfWeek.has(weekday)
  }
  if (fields.daysOfMonth) return fields.daysOfMonth.has(d)
  if (fields.daysOfWeek) return fields.daysOfWeek.has(weekday)
  return true
}

/** Fire times (UTC instants) for a Denver-time cron between two dates, inclusive. */
function expandCron(expression: string, fromDate: string, toDate: string): Array<Date> {
  const fields = parseCron(expression)
  const times: Array<Date> = []
  for (let date = fromDate; date <= toDate; date = addDays(date, 1)) {
    if (!matchesDate(fields, date)) continue
    for (const hour of fields.hours) {
      for (const minute of fields.minutes) times.push(denverLocalToUtc(date, hour, minute))
    }
  }
  return times
}

type WorkflowSchedule = {
  sessionCrons: Array<string>
  syncCrons: Array<string>
  keepaliveCrons: Array<string>
}

/**
 * Read the cron entries from score-sync.yml and classify them the way the
 * workflow does: a cron named in the SYNC_SESSION expression starts a
 * session, one named in the keepalive job's `if:` is the keepalive, and the
 * rest run a single sync pass. Reading the real file means the replay tests
 * fail if the workflow's crons and expressions drift apart.
 */
function readWorkflowSchedule(workflowYaml: string): WorkflowSchedule {
  const crons = [...workflowYaml.matchAll(/-\s*cron:\s*'([^']+)'/g)].map((m) => m[1])
  const sessionLine = workflowYaml.split('\n').find((l) => l.includes('SYNC_SESSION:')) ?? ''
  const keepaliveIf = workflowYaml.match(/keepalive:\s*\n\s*if:\s*([^\n]+)/)?.[1] ?? ''
  const schedule: WorkflowSchedule = { sessionCrons: [], syncCrons: [], keepaliveCrons: [] }
  for (const cron of crons) {
    if (sessionLine.includes(`'${cron}'`)) schedule.sessionCrons.push(cron)
    else if (keepaliveIf.includes(`'${cron}'`)) schedule.keepaliveCrons.push(cron)
    else schedule.syncCrons.push(cron)
  }
  return schedule
}

export { parseCron, expandCron, readWorkflowSchedule }
export type { CronFields, WorkflowSchedule }
