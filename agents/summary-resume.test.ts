/**
 * Flag-and-resume for a failed Summarizer. SYNTHETIC tasks in a temp pipeline
 * folder only; the Summarizer stays required (see required-agents.test.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SUMMARY_FLAG_FILE, summaryResumable, flagSummaryFailure, summaryFlagged, clearSummaryFlag,
  findSummaryResumeTask, prepareSummaryResume,
} from './summary-resume.js';
import { pipelineExitCode } from './required-agents.js';
import type { AgentName, AgentStatus, PipelineTask } from '../lib/types.js';

const AGENTS: AgentName[] = ['researcher', 'data-checker', 'predictor', 'trade-analyst', 'summarizer', 'code-checker', 'final-reviewer'];
const T0 = Date.parse('2026-12-12T10:00:00.000Z');

function task(id: string, name = 'Jane Doe', createdAt = new Date(T0).toISOString()): PipelineTask {
  const agents = Object.fromEntries(AGENTS.map(a => [a, { status: 'pending' as AgentStatus, retries: 0 }])) as PipelineTask['agents'];
  return { taskId: id, createdAt, updatedAt: createdAt, status: 'initializing', target: { name, type: 'politician' }, agents };
}
function summaryFailed(t: PipelineTask): PipelineTask {
  t.agents.researcher.status = 'complete';
  t.agents['data-checker'].status = 'complete';
  t.agents.predictor.status = 'skipped';
  t.agents['trade-analyst'].status = 'complete';
  t.agents.summarizer = { status: 'failed', retries: 1, output: { error: 'claude CLI timed out after 120000ms' } };
  t.status = 'failed';
  return t;
}
function pipeDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'civiclens-resume-')); }
function save(dir: string, t: PipelineTask, artifacts = ['researcher', 'data-checker'], flag = true) {
  fs.mkdirSync(path.join(dir, t.taskId), { recursive: true });
  fs.writeFileSync(path.join(dir, t.taskId, 'state.json'), JSON.stringify(t));
  for (const a of artifacts) fs.writeFileSync(path.join(dir, t.taskId, `${a}.json`), '{}');
  if (flag) flagSummaryFailure(dir, t);
}

test('a summary failure is flagged with the error and the resume command, and still fails the run', () => {
  const dir = pipeDir();
  try {
    const t = summaryFailed(task('task-1765533600000-aaaaaaaa'));
    save(dir, t, undefined, false);
    const flag = flagSummaryFailure(dir, t);
    assert.equal(flag.attempts, 2);
    assert.equal(flag.error, 'claude CLI timed out after 120000ms');
    assert.equal(flag.resume, 'npx tsx agents/pipeline.ts "Jane Doe"');
    assert.ok(summaryFlagged(dir, t.taskId));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, t.taskId, SUMMARY_FLAG_FILE), 'utf-8')).taskId, t.taskId);
    assert.notEqual(pipelineExitCode(t), 0, 'flagging must not turn a required failure into success');
  }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the next run for the same member resumes the flagged task', () => {
  const dir = pipeDir();
  try {
    const t = summaryFailed(task('task-1765533600000-aaaaaaaa'));
    save(dir, t);
    save(dir, summaryFailed(task('task-1765533600001-bbbbbbbb', 'Someone Else')));
    assert.equal(findSummaryResumeTask(dir, 'jane doe', T0 + 60_000), t.taskId);
  }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('no resume when research is 24h old, artifacts are missing, the flag is gone, or a newer run exists', () => {
  const dir = pipeDir();
  try {
    const t = summaryFailed(task('task-1765533600000-aaaaaaaa'));
    save(dir, t);
    assert.equal(findSummaryResumeTask(dir, 'Jane Doe', T0 + 24 * 60 * 60 * 1000), null, 'stale research');

    fs.rmSync(path.join(dir, t.taskId, 'data-checker.json'));
    assert.equal(findSummaryResumeTask(dir, 'Jane Doe', T0 + 60_000), null, 'missing upstream artifact');
    fs.writeFileSync(path.join(dir, t.taskId, 'data-checker.json'), '{}');

    clearSummaryFlag(dir, t.taskId);
    assert.equal(findSummaryResumeTask(dir, 'Jane Doe', T0 + 60_000), null, 'flag cleared');
    flagSummaryFailure(dir, t);

    const newer = task('task-1765533700000-cccccccc');
    newer.status = 'failed';
    newer.agents.researcher.status = 'failed';
    save(dir, newer, [], false);
    assert.equal(findSummaryResumeTask(dir, 'Jane Doe', T0 + 60_000), null, 'newest task decides');
  }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('only summary-only failures are resumable', () => {
  const upstream = summaryFailed(task('t'));
  upstream.agents['data-checker'].status = 'failed';
  assert.equal(summaryResumable(upstream), false);
  const fine = summaryFailed(task('t'));
  fine.agents.summarizer.status = 'complete';
  assert.equal(summaryResumable(fine), false);
  assert.equal(summaryResumable(summaryFailed(task('t'))), true);
});

test('resume resets the summary and later checks but keeps earlier results', () => {
  const t = summaryFailed(task('t'));
  t.agents['code-checker'].status = 'complete';
  prepareSummaryResume(t);
  assert.deepEqual(t.agents.summarizer, { status: 'pending', retries: 0 });
  assert.equal(t.agents['code-checker'].status, 'pending');
  assert.equal(t.agents['final-reviewer'].status, 'pending');
  assert.equal(t.agents.researcher.status, 'complete');
  assert.equal(t.agents['trade-analyst'].status, 'complete');
  assert.equal(t.agents.predictor.status, 'skipped');
});
