const text = (v) => typeof v === 'string' && v.trim().length > 0;
const nonempty = (v) => text(v) || (Array.isArray(v) && v.length > 0 && v.every(text));
export const idOk = (id) => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(id);
export function missing(c) {
  if (!c || typeof c !== 'object') return ['contract'];
  const gaps = ['goal', 'facts', 'scope', 'requirements', 'tests'].filter((k) => !nonempty(c[k]));
  if (c.baseline?.repository !== undefined && !text(c.baseline.repository)) gaps.push('baseline.repository');
  if (Array.isArray(c.tests) && new Set(c.tests.map((t) => String(t).trim())).size !== c.tests.length)
    gaps.push('tests');
  if (c.risk !== undefined && !['low', 'normal', 'high'].includes(c.risk)) gaps.push('risk');
  if (c.risk === 'high')
    for (const k of ['edge_cases', 'compatibility', 'blockers']) if (!nonempty(c[k])) gaps.push(k);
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
export function verificationCommands(task) {
  const { baseline, tests } = task.contract;
  const cwd = baseline.repository;
  const cd = cwd ? "cd '" + cwd.replaceAll("'", "'\\''") + "' && " : '';
  return [tests]
    .flat()
    .map(
      (test) =>
        cd +
        'git rev-parse HEAD && git diff --stat ' +
        baseline.head +
        ' HEAD && ' +
        (task.diff_preview
          ? 'git log -8 --oneline '+baseline.head+'..HEAD && git diff --no-ext-diff --no-textconv -U1 '+baseline.head+' HEAD | head -c 4096 && echo && echo BRIDGE_TEST_'+task.command_id+' && '
          : '') +
        '( ' +
        test.trim() +
        ' ); rc=$?; echo BRIDGE_EXIT_' +
        task.command_id +
        '=$rc; exit "$rc"',
    );
}
export function dispatchText(task) {
  return [
    'Bridge Spec v1 · ' + task.task_id + ' / attempt ' + task.attempt,
    '请独立完成本单。先核对工作区、分支、基线和已有改动。事实冲突影响范围或设计时停下，说明阻塞和所需信息。',
    JSON.stringify(task.contract, null, 2),
    ...(task.feedback ? ['本轮针对以下缺口修正并逐项报告。', JSON.stringify(task.feedback)] : []),
    '按范围实现、自测、修复、分阶段提交。检查每个验收场景、异常与兼容性，审查实际 diff，保留用户已有修改。',
    '提交后把下列每一行原样作为独立的前台 Bash 调用，保留完整输出。完成后逐项报告验收编号、提交、测试与偏离、剩余风险。交给主 Agent 审查。',
    ...verificationCommands(task),
  ].join('\n');
}
