const text = (v) => typeof v === 'string' && v.trim().length > 0;
const nonempty = (v) => text(v) || (Array.isArray(v) && v.length > 0 && v.every(text));
// Files and interfaces read the same when a step leaves them out and when it
// lists none, as a step that only runs a check does.
const optionalList = (v) => v === undefined || nonempty(v) || (Array.isArray(v) && v.every(text));
export const idOk = (id) => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(id);
const listed = (plan) => Array.isArray(plan) && plan.length > 0;
// Each gap names the step and field to correct, in the index of the array sent.
function planGaps(plan) {
  if (!listed(plan)) return ['plan'];
  const gaps = [];
  plan.forEach((task, i) => {
    const at = 'plan[' + i + ']';
    if (!task || typeof task !== 'object') gaps.push(at);
    else {
      if (!text(task.title)) gaps.push(at + '.title');
      if (!nonempty(task.steps)) gaps.push(at + '.steps');
      for (const k of ['files', 'interfaces']) if (!optionalList(task[k])) gaps.push(at + '.' + k);
    }
  });
  return gaps;
}
export function missing(c) {
  if (!c || typeof c !== 'object') return ['contract'];
  const gaps = ['goal', 'facts', 'scope', 'requirements', 'tests'].filter((k) => !nonempty(c[k]));
  if (c.baseline?.repository !== undefined && !text(c.baseline.repository)) gaps.push('baseline.repository');
  if (Array.isArray(c.tests) && new Set(c.tests.map((t) => String(t).trim())).size !== c.tests.length)
    gaps.push('tests');
  if (c.risk !== undefined && !['low', 'normal', 'high'].includes(c.risk)) gaps.push('risk');
  if (c.risk === 'high')
    for (const k of ['intent', 'non_goals', 'approach', 'plan', 'edge_cases', 'compatibility', 'blockers'])
      if (k === 'plan' ? !listed(c.plan) : !nonempty(c[k])) gaps.push(k);
  for (const k of ['intent', 'non_goals', 'approach'])
    if (c[k] !== undefined && !nonempty(c[k])) gaps.push(k);
  if (c.plan !== undefined) gaps.push(...planGaps(c.plan));
  for (const k of ['workspace', 'branch', 'head']) if (!text(c.baseline?.[k])) gaps.push('baseline.' + k);
  if (!/^[0-9a-f]{7,64}$/i.test(c.baseline?.head ?? '')) gaps.push('baseline.head');
  if (typeof c.baseline?.dirty !== 'boolean' && !text(c.baseline?.dirty)) gaps.push('baseline.dirty');
  if (
    !Array.isArray(c.checks) ||
    !c.checks.length ||
    c.checks.some((v) => !idOk(v?.id) || !text(v.title)) ||
    new Set(c.checks.map((v) => v.id)).size !== c.checks.length
  )
    gaps.push('checks');
  return [...new Set(gaps)];
}

const items = (v) =>
  v === undefined || v === null
    ? []
    : [v]
        .flat()
        .map((x) => String(x).trim())
        .filter(Boolean);
const bullets = (v) => items(v).map((x) => '- ' + x);
// A titled part of the plan, separated from the previous part by a blank line.
const part = (title, lines) => (lines.length ? ['', '## ' + title, ...lines] : []);
const block = (label, lines) => (lines.length ? [label, ...lines] : []);

// The implementer receives the whole design and plan. Evidence collection and
// review stay with the lead and with Bridge.
export function dispatchText({ contract: c, feedback, retry_head, fix = [] }) {
  const base = c.baseline;
  const defects = [
    ...items(fix),
    ...(feedback ?? []).filter((x) => x.result === 'fail').map((x) => x.reason),
  ];
  const opening = [
    '# ' + c.goal,
    '',
    '你是本单的实现者，按下面的计划完成开发、自测和修复。',
    '',
    '工作目录 ' +
      (base.repository || base.workspace) +
      '，分支 ' +
      base.branch +
      '，起点提交 ' +
      (retry_head || base.head) +
      '。',
  ];
  if (base.dirty !== false) {
    const existing = text(base.dirty) ? base.dirty : '以 git status 为准';
    opening.push('派发前已有改动（' + existing + '），保留这些改动。');
  }
  const tests = items(c.tests);
  const plan = (c.plan ?? []).flatMap((task, i) => [
    '',
    '### 任务 ' + (i + 1) + '：' + task.title,
    ...block('文件', bullets(task.files)),
    ...block('接口', bullets(task.interfaces)),
    ...block(
      '步骤',
      items(task.steps).map((x, n) => n + 1 + '. ' + x),
    ),
  ]);
  return [
    ...opening,
    ...part('背景与现状', bullets(c.facts)),
    ...part('目的', items(c.intent)),
    ...part('范围', [...bullets(c.scope), ...bullets(c.non_goals).map((x) => '- 非目标：' + x.slice(2))]),
    ...part('方案', items(c.approach)),
    ...part(
      '行为要求',
      items(c.requirements).map(
        (x, i) => 'R' + (i + 1) + '. ' + x.replace(/^R\d+[.、:：]?\s*/i, ''),
      ),
    ),
    ...part('异常与边界', bullets(c.edge_cases)),
    ...part('兼容要求', bullets(c.compatibility)),
    ...part('遇到以下情况停下并说明', bullets(c.blockers)),
    ...part('实施计划', plan),
    ...part('修复要求（历次累计，逐条有效）', bullets(defects)),
    ...part('自测', [
      ...(tests.length ? ['按顺序执行，完整输出留在命令结果里，或写入下列命令指定的日志文件。'] : []),
      ...tests.map((x) => '    ' + x),
    ]),
    '',
    '完成实现和自测，修复发现的问题，按项目习惯提交，最后简述做了什么、测试结果和待解决的问题。',
  ].join('\n');
}
