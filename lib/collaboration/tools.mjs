const string = { type: 'string' },
  integer = { type: 'integer', minimum: 0 },
  strings = { type: 'array', items: string };
function tool(action, description, required, fields) {
  return {
    name: 'zcode_task_' + action,
    description,
    inputSchema: {
      type: 'object',
      required,
      additionalProperties: false,
      properties: { device: { ...string, description: 'Use a device_ref from view=devices. A new task accepted with an explicit device sets the default for that Hub credential. Existing tasks retain their device.' }, ...fields },
    },
  };
}
export const taskTools = [
  tool(
    'submit',
    'Dispatch one development stage to ZCode and hold this call until the result. ZCode receives contract as its plan and does the implementation, tests and summary. Write it for an implementer who has only the repository and your text. Evidence comes back in the same call. wait=false returns after dispatch, for a task you resume later with zcode_task_inspect(view=wait). When this host cannot hold a long wait (a wait keeps returning early with unknown or a short budget), do not chain re-waits: dispatch with wait=false, end the turn and report the task_id and the resume step to the user.',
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
        required: ['baseline','task','self_test','acceptance'],
        additionalProperties: false,
        properties: {
          baseline: {type:'object',required:['workspace'],properties:{
            workspace:{...string,description:'Session workspace.'},
            repository:{...string,description:'Target Git root when different from workspace.'},
            head:{...string,description:'Optional starting commit to verify.'},
          }},
          task:{...string,description:'Markdown for ZCode, written in the voice of the user, first person, as the user asking for the work. Describe one verifiable outcome, current code, decisions, boundaries, preserved behavior and implementation steps.'},
          self_test:{...string,description:'Specify inputs that expose the likely defect, expected results, focused checks and when to stop or broaden testing.'},
          acceptance:{...string,description:'For your independent review: source requirement, counterexample and where to verify the outcome. Returned to you with the work.'},
        },
      },
    },
  ),
  tool(
    'inspect',
    'Read and recover work. list: tasks. wait: hold until the task finishes, asks a question or fails. When this host cannot hold a long wait (a wait keeps returning early with unknown or a short budget), do not chain re-waits: end the turn and report the task_id and the resume step to the user. evidence: the review pack of the current attempt with increment, execution history, observed outputs and gaps. Read it once after restarting to restore automatic review bindings. execution: current attempt events, offset/limit in events, q searches command/path/tool/state/browser result, fields selects columns. Use refs for a batch, or ref for a single output paged by character. status: device only. Use contract with task_id for task status. contract: the contract of a task. history: a session. devices, sessions, models with the thinking levels of each model and the current model and level of the desktop, status, reconcile, goal, probe, recall and metrics as named.',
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
    'Review the actual changes, test assertions and outputs against requirements. Trace execution for specific doubts. Bridge binds the current attempt. Accept with review, request a correction with review, fix and rework=true, or abandon with reason.',
    ['task_id', 'decision'],
    {
      task_id: string,
      model: {type:'string',description:'Optional provider/model from view=models for this dispatch or rework. Omit for session selection.'},
      effort: {type:'string',description:'Optional thinking level for this dispatch or rework, one of the efforts that view=models lists for the model. With model it selects both. Alone it applies to the model the session uses now. Omit for the default level of the model.'},
      rework: { type: 'boolean', description: 'Send the correction and wait for the new result. When this host cannot hold a long wait, do not chain re-waits: send the correction, end the turn and report the task_id to the user.' },
      review: {...string,description:'For accepted or changes_requested, explain what you checked, the result and remaining gaps.'},
      fix: {...string,description:'Group confirmed defects with triggers, expected behavior, edit boundaries and the current retest scope.'},
      decision: { type: 'string', enum: ['accepted', 'changes_requested', 'abandoned'] },
      reason: { type: 'string', description: 'For decision abandoned: why the task will not be continued.' },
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
