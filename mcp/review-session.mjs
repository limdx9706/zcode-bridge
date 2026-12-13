// One ledger per stdio client. Only events returned to this client count as reads.
// The task service rechecks the review token, digest and references at commit time.
export function reviewSession() {
  const books = new Map();
  const find = (task, device, token) => {
    const entries = [...books.values()].filter(b => b.task === task &&
      (!device || b.device === device || b.alias === device) && (!token || b.token === token));
    return entries.length === 1 ? entries[0] : undefined;
  };
  function observe(raw, args, detail) {
    if (!raw?.ok) return raw;
    if (raw.review_id && raw.evidence && Array.isArray(raw.checks)) {
      const device = raw.device ?? args.device;
      const key = JSON.stringify([device, raw.task_id, raw.session_id]);
      const prior = books.get(key);
      const reads = prior?.token === raw.review_id ? prior.reads : new Set();
      const ev = raw.evidence;
      for (const log of ev.logs ?? []) if (log.ref && log.output) reads.add(log.ref);
      books.set(key, {task:raw.task_id, device, alias:args.device, token:raw.review_id,
        operation:raw.operation_id, checks:raw.checks, reads, version:raw.version,
        status:raw.review_status ?? raw.status, action:raw.next_action,
        tests:Object.values(ev.refs ?? {}), increment:ev.increment});
      if (books.size > 128) books.delete(books.keys().next().value);
    }
    if (args.view !== 'execution' || !(raw.event || raw.events || raw.outputs)) return raw;
    const b = find(raw.task_id,raw.device,raw.review_id);
    if (!b || !raw.review_id || b.operation !== raw.operation_id ||
        b.version !== raw.version) return raw;
    for (const ev of raw.outputs ?? (raw.event ? [raw.event] : []))
      if (ev.ref && typeof ev.output === 'string') b.reads.add(ev.ref);
    if (detail !== 'compact') return {...raw,status:b.status,next_action:b.action};
    const {event,events,outputs,offset,total,next_offset,counts} = raw;
    return {ok:true,event,events,outputs,offset,total,next_offset,counts};
  }
  function prepare(args) {
    if (args.decision === 'abandoned') return {args};
    const b = find(args.task_id,args.device,args.review_id);
    if (!b) return args.review_id ? {args} : {error:'read-evidence-first', next_action:'inspect_evidence'};
    const checks = [];
    const seen = new Set();
    const invalid = [];
    for (const c of Array.isArray(args.checks) ? args.checks : []) {
      const matches = b.checks.filter(spec => c?.check !== undefined ?
        spec.title === c.check : spec.id === c?.id);
      if (matches.length !== 1 || seen.has(matches[0].id)) {
        invalid.push(c?.check ?? c?.id ?? null);
        continue;
      }
      const id = matches[0].id;
      seen.add(id);
      checks.push({...c,id});
    }
    const missing = b.checks.filter(c=>!seen.has(c.id)).map(c=>c.title);
    if (invalid.length || (missing.length && args.decision === 'accepted'))
      return {error:'invalid-check',unknown_or_duplicate:invalid,missing_checks:missing,
        expected_checks:b.checks,next_action:'correct_checks'};
    const manual = Array.isArray(args.reviewer_tests) ? args.reviewer_tests : [];
    const sources = [...new Set([...b.reads,...b.tests,...manual.map((_,i)=>'reviewer:'+i)])];
    const automatic = checks.filter(c=>c.result==='pass' && c.evidence===undefined);
    if (automatic.length && !sources.length && args.decision==='accepted')
      return {error:'review-required',next_action:'read_execution_outputs',missing_checks:automatic.map(c=>c.check ?? c.id)};
    for (const c of automatic) c.evidence = sources;
    return {args:{...args,device:b.device ?? args.device,review_id:b.token,checks}};
  }
  return {observe,prepare};
}
