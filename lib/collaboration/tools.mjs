const string = { type: 'string' };
const natural = { type: 'integer', minimum: 0 };
const strings = { type: 'array', items: string };
const device = { ...string, description: 'Device ref from devices. Explicit new submissions set the Hub credential default. Existing tasks stay on their device.' };
const model = { ...string, description: 'Exact id from models. Omit to use the session selection.' };
const effort = { ...string, description: 'One of that model’s efforts. Alone, applies to the session model.' };
const detail = { type: 'string', enum: ['compact', 'standard', 'full'], description: 'Compact by default. Standard includes recent trace. Full expands session messages.' };
const timeout_ms = { ...natural, description: 'Omit for the full wait. For probe, the duration to verify.' };

function tool(action, description, required, fields) {
  return {
    name: 'zcode_task_' + action,
    description,
    inputSchema: { type: 'object', required, additionalProperties: false, properties: { ...fields, device } },
  };
}

const delivery = {
  task_id: { ...string, description: 'Stable id for this outcome. Reuse on recovery.' },
  session_id: string,
  model, effort, version: natural, depends_on: strings, wait: { type: 'boolean' }, timeout_ms: { ...timeout_ms, minimum: 250 },
  auto_compact: { type: 'boolean', description: 'Compact after capture. On by default when waiting.' },
  goal: { type: 'boolean', description: 'Native Goal uses the session model and effort. Rendered brief up to 4000 characters.' },
  auto_approve: { type: 'boolean' },
};

const submit = tool('submit',
  'Send one self-contained assignment and wait for delivery and review evidence. Leave timeout_ms unset. Use wait=false only for work you will resume later.',
  ['task_id', 'session_id', 'workspace', 'task', 'self_test', 'acceptance'], {
    ...delivery,
    workspace: { ...string, description: 'Session workspacePath from sessions.' },
    repository: { ...string, description: 'Git root when different from workspace.' },
    head: { ...string, description: 'Starting commit to check.' },
    task: { ...string, description: 'In the user’s first person, give the outcome, relevant code, decisions, steps, scope and behavior to preserve.' },
    self_test: { ...string, description: 'Discriminating inputs, expected results and when verification is sufficient.' },
    acceptance: { ...string, description: 'Your independent review criteria. Returned to you, separate from the executor brief.' },
    detail,
  });

export function submission({ workspace, repository, head, task, self_test, acceptance, ...options }, policy) {
  const baseline = { workspace };
  if (repository !== undefined) baseline.repository = repository;
  if (head !== undefined) baseline.head = head;
  return { ...options, policy, contract: { baseline, task, self_test, acceptance } };
}

export const modelQuery = ['q', 'limit', 'session_id'];

const selectors = {
  task_id: string, session_id: string, workspace: string, operation_id: string, command_id: string,
  message_id: string, tool_call_id: string, include_state: { type: 'boolean' },
  ref: string, refs: { ...strings, minItems: 1, maxItems: 20, uniqueItems: true },
  offset: natural, limit: { type: 'integer', minimum: 1 }, cursor: string, fields: strings,
  q: string, open_only: { type: 'boolean' }, timeout_ms,
};

const views = {
  list: { optional: ['workspace','session_id','q','open_only','offset','limit'], help: 'newest tasks, 5 by default. q matches task id' },
  status: { required: ['task_id'], help: 'task state and next step' },
  wait: { optional: ['task_id','operation_id','timeout_ms'], help: 'task_id resumes a delivery with evidence. operation_id alone waits for transport. Omit timeout_ms (minimum 250)' },
  contract: { required: ['task_id'], help: 'brief and review' },
  evidence: { required: ['task_id'], help: 'restore review binding after restart' },
  execution: { required: ['task_id'], optional: ['q','fields','offset','limit','ref','refs'],
    help: 'list events with q (literal text in command, path, tool, state or output) and fields, or read output with ref + offset or refs + limit (characters per output)' },
  devices: { tool: 'zcode_list_devices' },
  device_status: { tool: 'zcode_status' },
  sessions: { tool: 'zcode_list_sessions', optional: ['workspace','q','limit'] },
  models: { tool: 'zcode_list_models', optional: modelQuery, help: 'q matches id or name. session_id gives its selection, default is desktop' },
  history: { tool: 'zcode_read_session', required: ['session_id'], optional: ['include_state','limit','cursor','message_id','tool_call_id','fields'] },
  goal: { tool: 'zcode_goal_get', required: ['session_id'] },
  reconcile: { tool: 'zcode_reconcile_send', required: ['session_id','command_id'] },
  probe: { optional: ['timeout_ms','ref'] },
  recall: { required: ['ref'], optional: ['offset','limit'] },
  metrics: {},
};

function usage(view) {
  const { required = [], optional = [], help } = views[view];
  return [view, ...required, optional.length && '[' + optional.join(',') + ']', help && '— ' + help].filter(Boolean).join(' ');
}

export function inspectionTool(readonly = false) {
  const names = Object.keys(views).filter(view => !readonly || (views[view].tool && view !== 'reconcile'));
  const keys = new Set(names.flatMap(name => [...(views[name].required ?? []), ...(views[name].optional ?? [])]));
  return tool('inspect',
    'Choose a view. Required fields follow the name, options in brackets.\n' + names.map(usage).join('\n'),
    ['view'], { view: { type: 'string', enum: names }, ...Object.fromEntries([...keys].map(key => [key, selectors[key]])), detail });
}

export function inspection(args) {
  const { device, view, ...fields } = args;
  if (!Object.hasOwn(views, view)) throw Error('Choose view from ' + Object.keys(views).join(', '));
  const { required = [], optional = [], tool } = views[view];
  const keys = Object.keys(fields);
  if (required.some(key => !keys.includes(key)) || keys.some(key => !required.includes(key) && !optional.includes(key)))
    throw Error(usage(view));
  if (view === 'wait' && !fields.task_id && !fields.operation_id) throw Error(usage(view));
  return tool ? { name: tool, args: { ...fields, ...(device === undefined ? {} : { device }) } }
    : { name: 'zcode_task_inspect', args };
}

const review = tool('review',
  'Accept verified work with review. For concrete defects, choose rework with review and fix to dispatch and wait. Abandon with reason. The current attempt is bound automatically.',
  ['task_id','decision'], {
    task_id: string,
    decision: { type: 'string', enum: ['accepted','rework','abandoned'] },
    review: { ...string, description: 'For accepted or rework, give findings, evidence and limits. Kept in the task record.' },
    fix: { ...string, description: 'For rework, tell ZCode the trigger, expected behavior, edit scope and retest.' },
    reason: { ...string, description: 'Why this task is being abandoned.' },
    model, effort, detail,
  });

export const taskTools = [submit, inspectionTool(), review];
export const taskRoutes = Object.fromEntries(taskTools.map(t => [t.name, '/v1/tasks/' + t.name.slice(11)]));
export const taskFields = {
  [submit.name]: [...Object.keys(delivery), 'device', 'contract', 'policy'],
  [review.name]: [...Object.keys(review.inputSchema.properties), 'review_id','retry_head'],
  zcode_task_inspect: ['view', 'device', ...Object.keys(selectors)],
};
