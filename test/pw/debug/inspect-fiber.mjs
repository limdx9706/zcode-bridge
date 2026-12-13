// 调试工具：从指定 DOM 节点沿 React fiber 向上，返回各层函数组件名与选定 props（仅未压缩的调试包）。
export function inspectComponentProps(locator, { propNames, maxDepth = 80 } = {}) {
  return locator.evaluate((el, { propNames, maxDepth }) => {
    const fiberKey = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    let fiber = fiberKey ? el[fiberKey] : null;
    const rows = [];
    let depth = 0;
    const show = v => (typeof v === 'function' ? '[fn]'
      : v && typeof v === 'object' ? JSON.stringify(v, (k, x) => (typeof x === 'function' ? '[fn]' : x)).slice(0, 140) : String(v));
    while (fiber && depth < maxDepth) {
      const type = fiber.type;
      const name = typeof type === 'function' ? (type.displayName || type.name || '(anon)') : typeof type === 'string' ? `host:${type}` : null;
      const props = fiber.memoizedProps;
      if (name && !name.startsWith('host:') && props && typeof props === 'object') {
        const picked = {};
        for (const key of propNames) if (key in props) picked[key] = show(props[key]);
        if (Object.keys(picked).length) rows.push(`${name}: ${JSON.stringify(picked)}`);
      }
      fiber = fiber.return;
      depth += 1;
    }
    return rows;
  }, { propNames, maxDepth });
}
