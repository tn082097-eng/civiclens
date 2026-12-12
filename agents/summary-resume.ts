/**
 * Flag a failed Summarizer and let the next run resume at the summary step.
 *
 * The Summarizer stays a REQUIRED agent (see required-agents.ts): a failure
 * after its retry still ends the run non-zero. What changes is the cost of the
 * rerun. Before, a rerun started a new task and re-fetched every primary source
 * even though the Researcher and Data Checker artifacts were already on disk.
 *
 * Now a failure writes a visible flag (summary-failed.json in the task folder),
 * and the next plain run for the same member reuses that task from the summary
 * step, as long as its research is under 24h old and its upstream artifacts are intact.
 * `--force` still starts from scratch.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { PipelineTask } from '../lib/types.js';

export const SUMMARY_FLAG_FILE = 'summary-failed.json';
export const RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface SummaryFailureFlag {
  taskId: string;
  member: string;
  flaggedAt: string;
  attempts: number;
  error: string | null;
  resume: string;
}

/** Upstream required work is done and only the summary failed. */
export function summaryResumable(task: PipelineTask): boolean {
  return task.status === 'failed'
    && task.agents.researcher?.status === 'complete'
    && task.agents['data-checker']?.status === 'complete'
    && task.agents.summarizer?.status === 'failed';
}

export function flagSummaryFailure(pipeDir: string, task: PipelineTask): SummaryFailureFlag {
  const output = task.agents.summarizer?.output as { error?: unknown } | undefined;
  const flag: SummaryFailureFlag = {
    taskId: task.taskId,
    member: task.target.name,
    flaggedAt: new Date().toISOString(),
    attempts: (task.agents.summarizer?.retries ?? 0) + 1,
    error: typeof output?.error === 'string' ? output.error : null,
    resume: `npx tsx agents/pipeline.ts "${task.target.name}"`,
  };
  fs.writeFileSync(path.join(pipeDir, task.taskId, SUMMARY_FLAG_FILE), JSON.stringify(flag, null, 2));
  return flag;
}

export function summaryFlagged(pipeDir: string, taskId: string): boolean {
  return fs.existsSync(path.join(pipeDir, taskId, SUMMARY_FLAG_FILE));
}

/** Drop the flag once a resumed run has produced the summary. */
export function clearSummaryFlag(pipeDir: string, taskId: string): void {
  fs.rmSync(path.join(pipeDir, taskId, SUMMARY_FLAG_FILE), { force: true });
}

/**
 * The task to resume for this member, or null. Only the member's NEWEST task is
 * considered, so a later run (successful or not) is never skipped over.
 */
export function findSummaryResumeTask(
  pipeDir: string, name: string, now = Date.now(), maxAgeMs = RESUME_MAX_AGE_MS,
): string | null {
  if (!fs.existsSync(pipeDir)) return null;
  const dirs = fs.readdirSync(pipeDir).sort().reverse();
  for (const taskId of dirs) {
    const stateFile = path.join(pipeDir, taskId, 'state.json');
    if (!fs.existsSync(stateFile)) continue;
    let task: PipelineTask;
    try { task = JSON.parse(fs.readFileSync(stateFile, 'utf-8')); }
    catch { continue; }
    if (task.target?.name?.toLowerCase() !== name.toLowerCase()) continue;
    // Newest task for this member decides.
    if (!summaryResumable(task) || !summaryFlagged(pipeDir, taskId)) return null;
    // Age from when the research was fetched, so repeated resumes never stretch it.
    if (now - new Date(task.createdAt).getTime() >= maxAgeMs) return null;
    for (const artifact of ['researcher', 'data-checker'])
      if (!fs.existsSync(path.join(pipeDir, taskId, `${artifact}.json`))) return null;
    return taskId;
  }
  return null;
}

/** Reset the summary and everything after it so the resumed run redoes them. */
export function prepareSummaryResume(task: PipelineTask): void {
  for (const agent of ['summarizer', 'code-checker', 'final-reviewer'] as const)
    task.agents[agent] = { status: 'pending', retries: 0 };
}
