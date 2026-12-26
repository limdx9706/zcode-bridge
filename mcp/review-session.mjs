// Bind the decision to the attempt delivered to this client.
export function reviewSession() {
  const books = new Map();
  function observe(raw, args, detail) {
    if (!raw?.ok) return raw;
    if (raw.review_id && raw.evidence) {
      const device = raw.device ?? args.device;
      const key = JSON.stringify([device, raw.task_id, raw.session_id]);
      books.set(key, {task:raw.task_id, device, alias:args.device, token:raw.review_id});
      if (books.size > 128) books.delete(books.keys().next().value);
    }
    if (args.view === 'execution' && detail === 'compact' && (raw.event || raw.events || raw.outputs)) {
      const {event,events,outputs,offset,total,next_offset,counts} = raw;
      return {ok:true,event,events,outputs,offset,total,next_offset,counts};
    }
    return raw;
  }
  function prepare(args) {
    if (args.decision === 'abandoned') return {args};
    const matches = [...books.values()].filter(b => b.task === args.task_id &&
      (!args.device || b.device === args.device || b.alias === args.device));
    if (matches.length !== 1) return {
      error: 'read-evidence-first', next_action: 'inspect_evidence',
      inspect: { view: 'evidence', task_id: args.task_id, device: args.device },
    };
    const [b] = matches;
    return {args:{...args,device:b.device ?? args.device,review_id:b.token}};
  }
  return {observe,prepare};
}
