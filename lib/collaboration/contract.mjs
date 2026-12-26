const text = v => typeof v === 'string' && v.trim().length > 0;
export const idOk = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(id);

export const actions = {
  queued: 'wait', prepared: 'reconcile_send', running: 'wait', tracking_lost: 'resume_wait',
  blocked: 'inspect_blocker', interrupted: 'inspect_interruption', evidence_incomplete: 'collect_evidence',
  ready_for_review: 'inspect_evidence', changes_requested: 'resubmit',
  accepted: 'continue', abandoned: 'continue',
};
export const isOpen = task => task.status !== 'accepted' && task.status !== 'abandoned';

export function reviewIssue({ decision, review, fix, reason, model, effort, retry_head }) {
  if (decision !== 'rework' && [fix, model, effort, retry_head].some(v => v !== undefined))
    return 'To send a correction, choose decision=rework with review and fix.';
  if (decision === 'abandoned') return text(reason) ? null : 'Give the reason for abandoning this task.';
  if (!['accepted', 'rework'].includes(decision)) return 'Choose accepted, rework or abandoned.';
  if (!text(review)) return 'Write your findings in review.';
  if (decision === 'rework' && !text(fix)) return 'Write the correction and retest for ZCode in fix.';
  return null;
}

export function missing(c) {
  const gaps = ['task', 'self_test', 'acceptance'].filter(key => !text(c?.[key]));
  const base = c?.baseline;
  if (!text(base?.workspace)) gaps.push('baseline.workspace');
  if (base?.repository !== undefined && !text(base.repository)) gaps.push('baseline.repository');
  if (base?.head !== undefined && !/^[0-9a-f]{7,64}$/i.test(base.head)) gaps.push('baseline.head');
  return gaps;
}

export function dispatchText({contract, retry_head, fix = []}) {
  const {baseline, task, self_test} = contract;
  const head = retry_head || baseline.head;
  return [
    '你负责开发、自测和修复。工作目录 ' + (baseline.repository || baseline.workspace) + '。',
    head && '核对起点提交 ' + head + '。',
    '保留工作区已有修改，沿用项目中满足要求的做法。遇到影响设计的事实冲突时先停下，说明情况，等我决定。',
    task,
    (fix.length ? '## 原单自测背景\n' : '## 自测\n') + self_test,
    fix.length > 1 && '## 历次修复背景\n' + fix.slice(0, -1).join('\n\n'),
    fix.length && '## 本轮修复及复测要求（以本轮范围为准）\n' + fix.at(-1),
    '按项目习惯提交，简述实现、自测结果和待解决的问题。',
  ].filter(Boolean).join('\n\n');
}
