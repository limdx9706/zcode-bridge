// hub 面等待引擎（0.7.0，R11 hub 面接线）：把剩余预算透传 service.inspect（readState）。
// 可独立导入测试；server.mjs 用 contextFor 注入目标解析。
export function createHubWaitEngine({ waitEngine, service, getContextByRef } = {}) {
  return {
    register: fields => waitEngine.register(fields),
    get: operationId => waitEngine.get(operationId),
    wait: async (_binder, operationId, options = {}) => {
      const entry = waitEngine.get(operationId);
      if (!entry) throw Object.assign(new Error(`等待句柄不存在：${operationId}`), { code: 'operation-unknown' });
      const targetCtx = getContextByRef(entry.target);
      return waitEngine.wait({
        readHistory: op => targetCtx.up.callRead(`hist-summ:${op.session_id}`, 20,
          environment => service.history(environment, { session_id: op.session_id, limit: 60 })),
        readState: (op, { budgetMs } = {}) => targetCtx.up.call(10,
          environment => service.inspect(environment, { session_id: op.session_id, budgetMs: budgetMs ?? null })),
      }, operationId, options);
    },
  };
}
