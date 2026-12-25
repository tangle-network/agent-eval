import { describe, expect, it } from 'vitest'
import {
  type FindingSubject,
  findingSubjectGrammarPromptFor,
  parseFindingSubject,
  renderFindingSubject,
} from './finding-subject'

describe('parseFindingSubject — knowledge loci', () => {
  it('rejects malformed wiki slug (uppercase / underscore)', () => {
    expect(parseFindingSubject('agent-knowledge:wiki:InvoiceShape')).toBeNull()
    expect(parseFindingSubject('agent-knowledge:wiki:invoice_shape')).toBeNull()
  })

  it('rejects malformed wiki anchor heading', () => {
    expect(parseFindingSubject('agent-knowledge:wiki:slug#Heading_With_Caps')).toBeNull()
  })
})

describe('parseFindingSubject — runtime surfaces', () => {
  it.each(['skill:CodeReview', 'mcp:Linear', 'hook:', 'subagent:', 'workflow:'])(
    'rejects malformed runtime subject %s',
    (raw) => {
      expect(parseFindingSubject(raw)).toBeNull()
    },
  )

  it('rejects tool-doc with uppercase tool name', () => {
    expect(parseFindingSubject('tool-doc:ListInvoices')).toBeNull()
  })

  it('rejects new-tool with empty name', () => {
    expect(parseFindingSubject('new-tool:')).toBeNull()
  })

  it('rejects rag without corpus or doc id', () => {
    expect(parseFindingSubject('rag:irs-rulings')).toBeNull()
    expect(parseFindingSubject('rag:irs-rulings:')).toBeNull()
  })
})

describe('parseFindingSubject — cluster labels (failure-mode)', () => {
  it('rejects an overly long label', () => {
    expect(parseFindingSubject('a'.repeat(81))).toBeNull()
  })
})

describe('parseFindingSubject — boundary cases', () => {
  it('returns null for whitespace-only string', () => {
    expect(parseFindingSubject('   ')).toBeNull()
  })

  it('trims leading/trailing whitespace before parsing', () => {
    expect(parseFindingSubject('  system-prompt:request-classification  ')).toEqual({
      kind: 'system-prompt',
      section: 'request-classification',
    })
  })
})

describe('renderFindingSubject', () => {
  it('round-trips every parseable subject', () => {
    const cases: Array<FindingSubject> = [
      { kind: 'knowledge.wiki', slug: 'invoice-shape' },
      { kind: 'knowledge.wiki', slug: 'invoice-shape', heading: 'line-items' },
      { kind: 'knowledge.claim', topic: 'cap-table-shape' },
      { kind: 'knowledge.raw', sourceId: 'irs-pub-501-2024' },
      { kind: 'knowledge.stale', slug: 'old-vat-rates' },
      { kind: 'system-prompt', section: 'request-classification' },
      { kind: 'skill', name: 'linear-triage' },
      { kind: 'tool-doc', tool: 'list_invoices' },
      { kind: 'tool-doc', tool: 'list_invoices', aspect: 'examples' },
      { kind: 'new-tool', name: 'diff_csv' },
      { kind: 'mcp', server: 'linear' },
      { kind: 'mcp', server: 'linear', tool: 'get_issue' },
      { kind: 'hook', name: 'post-tool-use' },
      { kind: 'subagent', name: 'reviewer' },
      { kind: 'workflow', name: 'linear-ticket' },
      { kind: 'rollout-policy', field: 'maxTurns' },
      { kind: 'agent-profile', field: 'model' },
      { kind: 'code', path: 'src/dispatch.ts' },
      { kind: 'rag', corpus: 'irs-rulings', docId: 'rev-rul-2024-12' },
      { kind: 'memory', key: 'last-customer-id' },
      { kind: 'scaffolding', concern: 'retry-policy' },
      { kind: 'output-schema', field: 'filing_year' },
      { kind: 'websearch.outdated', topic: 'capital-gains-rates-2023' },
      { kind: 'prior-run-summary', topic: 'cost-basis-method' },
      { kind: 'cluster', label: 'tool-call-loop' },
    ]
    for (const s of cases) {
      const rendered = renderFindingSubject(s)
      const reparsed = parseFindingSubject(rendered)
      expect(reparsed).toEqual(s)
    }
  })
})

describe('KIND_EXPECTED_SUBJECTS', () => {
  it('rejects an unknown analyst kind instead of emitting an empty grammar', () => {
    expect(() => findingSubjectGrammarPromptFor('unknown')).toThrow(/unknown analyst kind/)
  })
})
