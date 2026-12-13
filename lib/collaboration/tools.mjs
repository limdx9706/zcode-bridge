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
    'Dispatch one development stage to ZCode and hold this call until the result. ZCode receives contract as its plan and does the implementation, tests and summary. Write it for an implementer who has only the repository and your text. Evidence comes back in the same call. wait=false returns after dispatch, for a task you resume later with zcode_task_inspect(view=wait).',
    ['task_id', 'session_id', 'contract'],
    {
      task_id: string,
      session_id: string,
      model: {type:'string',description:'Optional provider/model from view=models for this dispatch or rework. Omit for session selection.'},
      effort: {type:'string',description:'Optional thinking level for this dispatch or rework, one of the efforts that view=models lists for the model. With model it selects both. Alone it applies to the model the session uses now. Omit for the default level of the model.'},
      version: integer,
      depends_on: strings,
      wait: {
        type: 'boolean',
        description: 'true holds the call until the result. false returns after dispatch.',
      },
      auto_compact: {
        type: 'boolean',
        description: 'Compact the ZCode session once the result is captured. Default on.',
      },
      timeout_ms: {
        type: 'integer',
        description:
          'Budget of this wait in ms. Unset: the whole budget of the host. A later wait on the same task uses the whole budget.',
      },
      goal: {
        type: 'boolean',
        description: 'Run the contract as a native Goal (up to 4000 characters rendered). A Goal runs with the model and thinking level of the session, so omit model and effort for it.',
      },
      auto_approve: { type: 'boolean' },
      contract: {
        type: 'object',
        required: ['goal', 'facts', 'baseline', 'scope', 'requirements', 'tests', 'checks'],
        description:
          'goal: the outcome in one sentence. intent: why and what success looks like. non_goals. facts: current behavior with file paths and revisions. baseline {workspace,repository?,branch,head,dirty}: workspace is the session root, repository the Git root. scope. approach: the design you chose and why. requirements: behavioral rules R1.. with trigger and result. plan [{title,files,interfaces,steps}] in build order. edge_cases, compatibility, blockers. tests: commands that prove the task. checks: an array of unique review criterion names (strings). risk=high for money, permissions, persisted data, concurrency or deployments; it requires intent, non_goals, approach, plan, edge_cases, compatibility and blockers.',
      },
    },
  ),
  tool(
    'inspect',
    'Read and recover work. list: tasks. wait: hold until the task finishes, asks a question or fails. evidence: the review pack of the current attempt with increment, execution history, test results, missing items. Read it once after restarting to restore automatic review bindings. execution: current attempt events, offset/limit in events, q searches command/path/tool/state/browser result, fields selects columns. Use refs for a batch, or ref for a single output paged by character. status: device only. Use contract with task_id for task status. contract: the contract of a task. history: a session. devices, sessions, models with the thinking levels of each model and the current model and level of the desktop, status, reconcile, goal, probe, recall and metrics as named.',
    ['view'],
    {
      view: {
        type: 'string',
        enum: [
          'evidence',
          'execution',
          'contract',
          'recall',
          'metrics',
          'probe',
          'wait',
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
      timeout_ms: {
        type: 'integer',
        description:
          'view=probe: how long to hold. view=wait: a bound for one wait; a later wait on the same task uses the whole budget.',
      },
      operation_id: string,
      include_state: { type: 'boolean' },
      ref: string,
      refs: {...strings, minItems:1,maxItems:20,description:'execution: read 1–20 distinct outputs together. Optional limit per output, 16000 characters shared equally. Continue one with ref and offset set to next_offset.'},
      offset: integer,
      limit: {...integer, description:'execution: event count for a list, character count per output for ref or refs.'},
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
    'Record your review of the current attempt. checks has one entry per contract check: id (the id the receipt lists for it), result pass|fail|skip, reason naming the file, behavior and test you verified. Bridge binds the current review version, delivered test reports and opened events automatically. Critical or Important defect: decision changes_requested, a reason with file, trigger, actual and expected result, rework=true, and fix for what the correction must add. Bridge sends it with the original contract and waits. Ready to merge: accepted. A task that will not be continued: decision abandoned with reason.',
    ['task_id', 'decision'],
    {
      task_id: string,
      retry_head: string,
      review_id: {type:"string",description:"Managed automatically by Bridge."},
      model: {type:'string',description:'Optional provider/model from view=models for this dispatch or rework. Omit for session selection.'},
      effort: {type:'string',description:'Optional thinking level for this dispatch or rework, one of the efforts that view=models lists for the model. With model it selects both. Alone it applies to the model the session uses now. Omit for the default level of the model.'},
      rework: { type: 'boolean', description: 'Send the correction and wait for the new result.' },
      fix: {
        type: 'object',
        description:
          '{requirements?: string[], tests?: string[]} the correction adds to the original contract. tests are shell commands run on the final revision; a test case to add belongs in requirements.',
      },
      reviewer_tests: {
        ...rows,
        description:
          'A missing test you ran or read yourself: [{command,revision,exit:0,summary}]. Bridge links it automatically.',
      },
      decision: { type: 'string', enum: ['accepted', 'changes_requested', 'abandoned'] },
      reason: { type: 'string', description: 'For decision abandoned: why the task will not be continued.' },
      checks: {
        ...rows,
        description: '[{id,result:pass|fail|skip,reason,evidence?:[ref],authorization?:explicit user waiver}]',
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
// The call that records test logs read on the lead's machine. The MCP process
// makes it after reading a log; it is not a tool the model calls.
export const attestTool = 'zcode_task_attest';
export const attestRoute = '/v1/tasks/attest';
