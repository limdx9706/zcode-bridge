const string = { type: 'string' },
  integer = { type: 'integer', minimum: 0 },
  strings = { type: 'array', items: string };
const rows = { type: 'array', items: { type: 'object' } };
function tool(action, description, required, fields) {
  return {
    name: 'zcode_task_' + action,
    description,
    inputSchema: {
      type: 'object',
      required,
      additionalProperties: false,
      properties: { device: string, ...fields },
    },
  };
}
export const taskTools = [
  tool(
    'submit',
    'Dispatch one standalone development stage. Reuse task_id and current version for rework. Waits and returns review evidence by default. wait=false for background.',
    ['task_id', 'session_id', 'contract'],
    {
      task_id: string,
      session_id: string,
      version: integer,
      depends_on: strings,
      wait:{type:'boolean'},auto_compact:{type:'boolean'},timeout_ms:integer,
      goal: {
        type: 'boolean',
        description: 'Use native Goal for this task (max 4000 characters including rendered contract).',
      },
      auto_approve: { type: 'boolean' },
      contract: {
        type: 'object',
        required: ['goal', 'facts', 'baseline', 'scope', 'requirements', 'tests', 'checks'],
        description:
          'baseline {workspace,repository?,branch,head,dirty} (workspace is session root, repository is Git root), checks [{id,title}], tests = exact shell command(s). risk high requires compatibility, edge_cases and blockers.',
      },
    },
  ),
  tool(
    'inspect',
    'Use list to find tasks, wait with task_id or operation_id to resume, probe for host timeout checks. Inspect evidence by task_id before review, execution with ref for logs, recall with ref for saved output. history requires session_id.',
    ['view'],
    {
      view: {
        type: 'string',
        enum: [
          'evidence',
          'execution',
          'contract',
          'recall',
          'metrics', 'probe', 'wait',
          'list',
          'sessions',
          'devices',
          'models',
          'history',
          'status',
          'reconcile',
          'goal',
        ],
      },
      task_id: string,
      timeout_ms: integer,
      operation_id:string,
      include_state: { type: 'boolean' },
      ref: string,
      offset: integer,
      limit: integer,
      workspace: string,
      q: string,
      session_id: string,
      command_id: string,
      message_id: string,
      tool_call_id: string,
      fields: strings,
      cursor: string,
      detail: { type: 'string', enum: ['compact', 'standard', 'full'] },
    },
  ),
  tool(
    'review',
    'Compare every check with observed evidence. Cite refs and reasons. Return defects with reproduction steps for rework.',
    ['task_id', 'review_id', 'decision', 'checks'],
    {
      task_id: string,
      review_id: string,
      decision: { type: 'string', enum: ['accepted', 'changes_requested'] },
      checks: {
        ...rows,
        description: '[{id,result:pass|fail|skip,reason,evidence:[ref],authorization?:explicit user waiver}]',
      },
    },
  ),
];
export const views = {
  sessions: 'zcode_list_sessions',
  devices: 'zcode_list_devices',
  models: 'zcode_list_models',
  history: 'zcode_read_session',
  status: 'zcode_status',
  reconcile: 'zcode_reconcile_send',
  goal: 'zcode_goal_get',
};
export const taskRoutes = Object.fromEntries(taskTools.map((t) => [t.name, '/v1/tasks/' + t.name.slice(11)]));
