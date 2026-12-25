import type { Delay } from './delays.js';
import { during, type Phase } from './phases.js';
import type { Complaint, ServiceProcess } from './service-process.js';
import type { Answer } from './stack.js';

export function reportCalls(answers: readonly Answer[], phases: readonly Phase[]) {
  const calls = Map.groupBy(answers, ({ call }) => call);
  return phases.flatMap(({ name: phase }) =>
    [...calls].flatMap(([call, all]) => {
      const group = during(phases, phase, all);
      const failed = group.filter(({ status }) => status >= 400).length;
      return group.length === 0
        ? []
        : [{ phase, call, failed, ...summaryOf(group.map(({ tookMs }) => tookMs)) }];
    }),
  );
}

export function reportDelays(delays: readonly Delay[], phases: readonly Phase[]) {
  return phases.map(({ name: phase }) => ({
    phase,
    ...summaryOf(during(phases, phase, delays).map(({ tookMs }) => tookMs)),
  }));
}

export function reportComplaints(complaints: readonly Complaint[], phases: readonly Phase[]) {
  return phases.flatMap(({ name: phase }) =>
    [...Map.groupBy(during(phases, phase, complaints), ({ message }) => message)].map(
      ([message, { length: count, 0: first }]) => ({ phase, message, count, first: detailsOf(first) }),
    ),
  );
}

export function reportMemory(processes: readonly ServiceProcess[]) {
  return processes.map(({ name, mostMemoryMb, memoryMb }) => ({ name, mostMemoryMb, memoryMb }));
}

export function reportFailures(answers: readonly Answer[]): Record<string, number> {
  const reasons = answers.flatMap(({ call, status, problem }) =>
    problem === undefined ? [] : [`${String(status)} ${call} ${messageOf(problem)}`],
  );
  return countEach(reasons);
}

function countEach(items: readonly string[]): Record<string, number> {
  const groups = Map.groupBy(items, (item) => item);
  return Object.fromEntries([...groups].map(([item, { length }]) => [item, length]));
}

export function p95(values: readonly number[]): number {
  return summaryOf(values).p95;
}

function summaryOf(values: readonly number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (share: number) =>
    Math.round(sorted[Math.min(Math.floor(sorted.length * share), sorted.length - 1)] ?? NaN);
  return { count: values.length, p50: at(0.5), p95: at(0.95), max: at(1) };
}

function detailsOf(complaint: Complaint | undefined): string {
  const known = ['timestamp', 'severity', 'level', 'message', 'at'];
  const details = Object.entries(complaint ?? {}).filter(([name]) => !known.includes(name));
  return JSON.stringify(Object.fromEntries(details)).slice(0, 300);
}

function messageOf(problem: string): string {
  try {
    const { error } = JSON.parse(problem) as { error?: { message?: string } };
    return error?.message ?? problem;
  } catch {
    return problem;
  }
}
