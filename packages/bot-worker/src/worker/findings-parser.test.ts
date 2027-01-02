import { describe, expect, it } from 'vitest';
import { parseFindingsPayload } from './findings-parser.js';

describe('parseFindingsPayload', () => {
  it('extracts and validates a FindingsPayload object from the findings tag', () => {
    const payload = parseFindingsPayload(`
      analysis before
      <findings>
      {
        "summary": "One real issue.",
        "crossRepoSearch": {
          "status": "searched",
          "trigger": "manifest",
          "rationale": "The diff renamed a Convex query listed in the Manifest, so sibling consumers were checked.",
          "searchedRepos": ["acme/consumer"]
        },
        "findings": [
          {
            "severity": "P1",
            "confidence": 4,
            "agentKey": "logic",
            "anchor": {
              "repo": "acme/widget",
              "path": "src/index.ts",
              "lineStart": 12,
              "lineEnd": 14
            },
            "crossRepoReferences": [
              {
                "repo": "acme/consumer",
                "path": "src/orders.ts",
                "line": 31
              }
            ],
            "summary": "The cache key ignores the tenant id.",
            "evidence": "The lookup only uses userId, so two tenants can collide.",
            "suggestedFix": "Include tenantId in the key.",
            "category": "logic"
          }
        ]
      }
      </findings>
      trailing notes
    `);

    expect(payload.summary).toBe('One real issue.');
    expect(payload.crossRepoSearch).toEqual({
      status: 'searched',
      trigger: 'manifest',
      rationale:
        'The diff renamed a Convex query listed in the Manifest, so sibling consumers were checked.',
      searchedRepos: ['acme/consumer'],
    });
    expect(payload.findings).toHaveLength(1);
    expect(payload.findings[0]).toMatchObject({
      severity: 'P1',
      confidence: 4,
      agentKey: 'logic',
      anchor: {
        repo: 'acme/widget',
        path: 'src/index.ts',
        lineStart: 12,
        lineEnd: 14,
      },
      crossRepoReferences: [{ repo: 'acme/consumer', path: 'src/orders.ts', line: 31 }],
      category: 'logic',
    });
  });

  it('validates an anchor-only same-Repo finding without cross-repo references', () => {
    const payload = parseFindingsPayload(`<findings>{
      "crossRepoSearch": {
        "status": "skipped",
        "trigger": "none",
        "rationale": "Only tests changed; no cross-repo contract risk was detected."
      },
      "findings": [{
        "severity": "P2",
        "confidence": 3,
        "agentKey": "test-coverage",
        "anchor": {
          "repo": "acme/widget",
          "path": "src/cache.test.ts",
          "lineStart": 9,
          "lineEnd": 9
        },
        "summary": "The changed cache branch has no regression test.",
        "evidence": "No test covers tenant-specific cache keys.",
        "category": "test-coverage"
      }]
    }</findings>`);

    expect(payload.findings[0]).toEqual({
      severity: 'P2',
      confidence: 3,
      agentKey: 'test-coverage',
      anchor: {
        repo: 'acme/widget',
        path: 'src/cache.test.ts',
        lineStart: 9,
        lineEnd: 9,
      },
      summary: 'The changed cache branch has no regression test.',
      evidence: 'No test covers tenant-specific cache keys.',
      category: 'test-coverage',
    });
  });

  it('coerces a near-miss confidence to a valid 0-5 score', () => {
    const withConfidence = (confidence: string) => `<findings>{
      "crossRepoSearch": { "status": "skipped", "trigger": "none", "rationale": "n/a" },
      "findings": [{
        "severity": "P1",
        "confidence": ${confidence},
        "agentKey": "test-coverage",
        "anchor": { "repo": "acme/widget", "path": "src/a.ts", "lineStart": 1, "lineEnd": 1 },
        "summary": "x",
        "evidence": "y",
        "category": "test-coverage"
      }]
    }</findings>`;

    expect(parseFindingsPayload(withConfidence('3.7')).findings[0]?.confidence).toBe(4);
    expect(parseFindingsPayload(withConfidence('7')).findings[0]?.confidence).toBe(5);
    expect(parseFindingsPayload(withConfidence('-2')).findings[0]?.confidence).toBe(0);
    expect(parseFindingsPayload(withConfidence('"4"')).findings[0]?.confidence).toBe(4);
  });

  it('rejects a non-numeric confidence', () => {
    expect(() =>
      parseFindingsPayload(`<findings>{
        "crossRepoSearch": { "status": "skipped", "trigger": "none", "rationale": "n/a" },
        "findings": [{
          "severity": "P1",
          "confidence": "high",
          "agentKey": "logic",
          "anchor": { "repo": "acme/widget", "path": "src/a.ts", "lineStart": 1, "lineEnd": 1 },
          "summary": "x",
          "evidence": "y",
          "category": "logic"
        }]
      }</findings>`),
    ).toThrow(/confidence must be a number/);
  });

  it('rejects malformed output with an actionable error', () => {
    expect(() =>
      parseFindingsPayload(`<findings>{
        "crossRepoSearch": {
          "status": "skipped",
          "trigger": "none",
          "rationale": "No cross-repo contract risk was detected."
        },
        "findings": [{
          "severity": "P9",
          "confidence": 4,
          "agentKey": "logic",
          "anchor": {
            "repo": "acme/widget",
            "path": "src/index.ts",
            "lineStart": 12,
            "lineEnd": 14
          },
          "summary": "Bad severity.",
          "evidence": "Bad severity.",
          "category": "logic"
        }]
      }</findings>`),
    ).toThrow(/severity/i);
  });

  // A skip mislabelled with a real trigger is telemetry noise, not a structural
  // fault — normalize it and keep the findings rather than discarding the run
  // (the failure mode that lost a Codex security run's output in practice).
  it('normalizes a skipped Cross-Repo Search with a stray trigger, keeping findings', () => {
    const payload = parseFindingsPayload(`<findings>{
      "crossRepoSearch": {
        "status": "skipped",
        "trigger": "diff-judgment",
        "rationale": "Local-only change."
      },
      "findings": [{
        "severity": "P2",
        "confidence": 3,
        "agentKey": "security",
        "anchor": { "repo": "acme/widget", "path": "src/a.ts", "lineStart": 1, "lineEnd": 1 },
        "summary": "x",
        "evidence": "y",
        "category": "security"
      }]
    }</findings>`);

    expect(payload.crossRepoSearch).toEqual({
      status: 'skipped',
      trigger: 'none',
      rationale: 'Local-only change.',
    });
    expect(payload.findings).toHaveLength(1);
  });

  it('normalizes a searched Cross-Repo Search labelled trigger:none to diff-judgment', () => {
    const payload = parseFindingsPayload(`<findings>{
      "crossRepoSearch": {
        "status": "searched",
        "trigger": "none",
        "rationale": "Checked siblings for the renamed query."
      },
      "findings": []
    }</findings>`);

    expect(payload.crossRepoSearch).toMatchObject({
      status: 'searched',
      trigger: 'diff-judgment',
    });
  });

  // The pairing is lenient; an unknown trigger value is still a real malformation.
  it('still rejects an unknown Cross-Repo Search trigger value', () => {
    expect(() =>
      parseFindingsPayload(`<findings>{
        "crossRepoSearch": {
          "status": "searched",
          "trigger": "magic",
          "rationale": "n/a"
        },
        "findings": []
      }</findings>`),
    ).toThrow(/trigger must be one of/);
  });

  it('uses the final findings block when earlier narration contains an example', () => {
    const payload = parseFindingsPayload(`
      Example:
      <findings>{"summary":"Example only.","crossRepoSearch":{"status":"skipped","trigger":"none","rationale":"Example only."},"findings":[]}</findings>

      Final answer:
      <findings>{"summary":"Real result.","crossRepoSearch":{"status":"skipped","trigger":"none","rationale":"No cross-repo contract risk was detected."},"findings":[]}</findings>
    `);

    expect(payload).toEqual({
      summary: 'Real result.',
      crossRepoSearch: {
        status: 'skipped',
        trigger: 'none',
        rationale: 'No cross-repo contract risk was detected.',
      },
      findings: [],
    });
  });

  it('rejects empty findings from an Agent that says it did not review', () => {
    expect(() =>
      parseFindingsPayload(`<findings>{
        "reviewed": false,
        "summary": "I cannot perform this review.",
        "crossRepoSearch": { "status": "skipped", "trigger": "none", "rationale": "Not searched." },
        "findings": []
      }</findings>`),
    ).toThrow('Agent did not review the diff: I cannot perform this review.');
  });

  it('keeps findings even when the Agent marks the review as not done', () => {
    const payload = parseFindingsPayload(`<findings>{
      "reviewed": false,
      "crossRepoSearch": { "status": "skipped", "trigger": "none", "rationale": "Not searched." },
      "findings": [{
        "severity": "P1",
        "confidence": 4,
        "agentKey": "logic",
        "anchor": { "repo": "acme/widget", "path": "src/a.ts", "lineStart": 1, "lineEnd": 1 },
        "summary": "Wrong key.",
        "evidence": "The lookup ignores the tenant.",
        "category": "logic"
      }]
    }</findings>`);

    expect(payload.findings).toHaveLength(1);
  });

  it('rejects output with no findings tag', () => {
    expect(() => parseFindingsPayload('no structured output')).toThrow(/<findings>/);
  });
});
