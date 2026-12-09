/**
 * Tests for the `lock-check` node of the bundled `fork-upstream-sync-body` workflow.
 *
 * The node's bash runs for real, after the real `prepare` node wrote its helper scripts,
 * with a fake `gh` that answers from environment variables. No test reaches the network.
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerBuiltinProviders } from '@archon/providers';
import { parseWorkflow } from '../loader';
import { substituteWorkflowVariables } from '../executor-shared';
import type { DagNode } from '../schemas';

const NAME = 'fork-upstream-sync-body';
const YAML_PATH = join(
  import.meta.dir,
  '..',
  '..',
  '..',
  '..',
  '.archon/workflows/defaults',
  `${NAME}.yaml`
);
const RUN_ID = 'abcdef0123456789abcdef0123456789';
const FORK = 'kevinle128/paseo';
const SHA = 'a'.repeat(40);

registerBuiltinProviders();

function bashOf(id: string): string {
  const result = parseWorkflow(readFileSync(YAML_PATH, 'utf-8'), `${NAME}.yaml`);
  if (result.workflow === null) throw new Error(result.error.error);
  const node = result.workflow.nodes.find((n: DagNode) => n.id === id);
  if (node === undefined || !('bash' in node)) throw new Error(`node ${id} has no bash`);
  return node.bash;
}

function render(body: string, artifactsDir: string, message: string): string {
  const { prompt } = substituteWorkflowVariables(
    body,
    RUN_ID,
    message,
    artifactsDir,
    'main',
    'docs/',
    undefined,
    undefined,
    undefined,
    undefined,
    { shellSafe: true, stateDir: join(artifactsDir, 'state') }
  );
  return prompt;
}

// Answers with canned GitHub JSON. A `--jq` filter is applied by the real jq, as gh does, so the
// filters of the node are tested, not only the script around them.
const FAKE_GH = `#!/bin/bash
printf '%s\\n' "gh $*" >> "$FAKE_LOG"
filter=""
for ((i = 1; i < $#; i++)); do
  if [ "\${!i}" = --jq ]; then j=$((i + 1)); filter="\${!j}"; fi
done
emit() { if [ -n "$filter" ]; then jq -r "$filter" <<<"$1"; else printf '%s\\n' "$1"; fi; }
case "$1 $2" in
  "issue list") emit "$FAKE_ISSUES" ;;
  "issue view")
    case "$*" in
      *"--json body"*) emit "$FAKE_ISSUE_JSON" ;;
      *"--json comments"*) emit "$FAKE_COMMENTS_JSON" ;;
    esac ;;
  "issue close") ;;
  "api -i") ;;
  "api repos/"*)
    if [ -z "$FAKE_COMPARE_JSON" ]; then exit 1; fi
    emit "$FAKE_COMPARE_JSON" ;;
  *) echo "fake gh: unexpected call: $*" >&2; exit 99 ;;
esac
`;

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Scenario {
  issues?: object[];
  bodyLine?: string;
  compare?: string;
  failures?: number;
  message?: string;
}

interface Outcome {
  code: number;
  stdout: string;
  state: Record<string, string>;
  calls: string[];
}

/** n resolver failure comments between comments that must not be counted. */
function commentsOf(failures: number): Array<{ body: string }> {
  const failure = { body: 'Automatic upstream sync resolution failed at check.\n\nRun: x' };
  return [
    { body: 'The report in the issue body was replaced by run y.' },
    { body: 'See: Automatic upstream sync resolution failed (quoted in the middle)' },
    ...Array.from({ length: failures }, () => failure),
  ];
}

function runLockCheck(s: Scenario): Outcome {
  const root = mkdtempSync(join(tmpdir(), 'sync-body-'));
  roots.push(root);
  const bin = join(root, 'bin');
  const artifacts = join(root, 'artifacts');
  mkdirSync(bin);
  mkdirSync(artifacts);
  writeFileSync(join(bin, 'gh'), FAKE_GH);
  chmodSync(join(bin, 'gh'), 0o755);
  const log = join(root, 'calls.log');
  writeFileSync(log, '');
  const message = s.message ?? 'Nightly upstream sync';
  const block = JSON.stringify({ schema: 1, upstream_sha: SHA });
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    HOME: root,
    WORKFLOW_ID: RUN_ID,
    USER_MESSAGE: message,
    INPUTS_UPSTREAM_REPO: 'getpaseo/paseo',
    INPUTS_UPSTREAM_BRANCH: 'main',
    INPUTS_FORK_REPO: FORK,
    INPUTS_BUILD_WORKFLOW: 'fork-desktop-build.yml',
    INPUTS_BUILD_MODE: 'dispatch',
    INPUTS_BUILD_INPUTS: '',
    INPUTS_WORKFLOW_ALLOWLIST: '',
    INPUTS_RELEASE_TAG_GLOB: 'v*',
    INPUTS_LIGHT_CHECKS: '[none]\ntrue',
    INPUTS_TOOL_SETUP: ':',
    FAKE_LOG: log,
    FAKE_ISSUES: JSON.stringify(s.issues ?? []),
    FAKE_ISSUE_JSON: JSON.stringify({
      body: `${s.bodyLine ?? `<!-- fork-sync-conflict:v1 ${block} -->`}\n\nReport text on later lines.`,
    }),
    FAKE_COMPARE_JSON:
      s.compare === undefined || s.compare === '' ? '' : JSON.stringify({ status: s.compare }),
    FAKE_COMMENTS_JSON: JSON.stringify({ comments: commentsOf(s.failures ?? 0) }),
  };
  const run = (script: string) =>
    spawnSync('bash', ['-c', render(script, artifacts, message)], { env, encoding: 'utf8' });

  const prepare = run(bashOf('prepare'));
  if (prepare.status !== 0) throw new Error(`prepare failed: ${prepare.stderr}`);
  const lock = run(bashOf('lock-check'));
  const state = JSON.parse(readFileSync(join(artifacts, 'sync', 'state.json'), 'utf8')) as Record<
    string,
    string
  >;
  return {
    code: lock.status ?? -1,
    stdout: lock.stdout,
    state,
    calls: readFileSync(log, 'utf8').split('\n').filter(Boolean),
  };
}

const OPEN_ISSUE = [{ number: 7, url: `https://github.com/${FORK}/issues/7`, labels: [] }];
const closed = (o: Outcome) => o.calls.some(c => c.startsWith('gh issue close 7'));

describe('fork-upstream-sync-body lock-check', () => {
  it('goes on without a pause when no conflict issue is open', () => {
    const o = runLockCheck({});
    expect(o.code).toBe(0);
    expect(o.state.next).toBe('fetch');
    expect(o.state.resolve).toBeUndefined();
  });

  it('closes the issue and goes on when main already contains the upstream commit', () => {
    for (const status of ['ahead', 'identical']) {
      const o = runLockCheck({ issues: OPEN_ISSUE, compare: status, failures: 3 });
      expect(o.code).toBe(0);
      expect(closed(o)).toBe(true);
      expect(o.calls).toContain(`gh api repos/${FORK}/compare/${SHA}...main --jq .status`);
      expect(o.state.next).toBe('fetch');
      expect(o.state.outcome).toBe('');
    }
  });

  it('stays paused and runs the resolver again while it failed fewer than 3 times', () => {
    for (const failures of [0, 1, 2]) {
      const o = runLockCheck({ issues: OPEN_ISSUE, compare: 'diverged', failures });
      expect(o.code).toBe(0);
      expect(closed(o)).toBe(false);
      expect(o.state).toMatchObject({
        next: 'done',
        outcome: 'paused',
        issue: '7',
        resolve: 'true',
      });
    }
  });

  it('stays paused without a resolver run after 3 failures', () => {
    const o = runLockCheck({ issues: OPEN_ISSUE, compare: 'diverged', failures: 3 });
    expect(o.code).toBe(0);
    expect(closed(o)).toBe(false);
    expect(o.state).toMatchObject({ next: 'done', outcome: 'paused', issue: '7' });
    expect(o.state.resolve).toBeUndefined();
    expect(JSON.parse(o.stdout)).toMatchObject({ resolver_failures: 3, resolver_retry: false });
  });

  it('does not close the issue when the comparison fails or the sha is malformed', () => {
    const failed = runLockCheck({ issues: OPEN_ISSUE, compare: '', failures: 1 });
    expect(failed.code).toBe(0);
    expect(closed(failed)).toBe(false);
    expect(failed.state).toMatchObject({ outcome: 'paused', resolve: 'true' });
    const malformed = runLockCheck({ issues: OPEN_ISSUE, bodyLine: 'not a machine block' });
    expect(malformed.code).toBe(0);
    expect(closed(malformed)).toBe(false);
    expect(malformed.calls.some(c => c.startsWith('gh api repos/'))).toBe(false);
    expect(malformed.state).toMatchObject({ outcome: 'paused', resolve: 'true' });
  });

  it('changes nothing in a dry run', () => {
    const contained = runLockCheck({ issues: OPEN_ISSUE, compare: 'ahead', message: 'dry-run' });
    expect(contained.code).toBe(0);
    expect(closed(contained)).toBe(false);
    expect(contained.state).toMatchObject({ next: 'done', outcome: 'paused' });
    expect(contained.state.resolve).toBeUndefined();
    const retry = runLockCheck({ issues: OPEN_ISSUE, compare: 'diverged', message: 'dry-run' });
    expect(retry.code).toBe(0);
    expect(retry.state).toMatchObject({ next: 'done', outcome: 'paused' });
    expect(retry.state.resolve).toBeUndefined();
  });
});
