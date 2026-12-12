export function historyPage(response, { message_id, tool_call_id, cursor, fields, limit = 20 }) {
  if (!response.messages) return response;
  let rows = response.messages;
  const id = (m) => m.id ?? m.info?.messageId ?? m.info?.id;
  if (cursor) {
    const end = rows.findIndex((m) => id(m) === cursor);
    if (end < 0) return { ok: false, error: 'history-window-miss' };
    rows = rows.slice(0, end);
  }
  if (message_id) rows = rows.filter((m) => id(m) === message_id);
  if (tool_call_id)
    rows = rows
      .map((m) => ({
        ...m,
        parts: (m.parts ?? []).filter(
          (p) => p.type === 'tool' && (p.callID ?? p.toolCallId) === tool_call_id,
        ),
      }))
      .filter((m) => m.parts.length);
  if ((message_id || tool_call_id) && !rows.length) return { ok: false, error: 'history-window-miss' };
  const page = rows.slice(-limit);
  return {
    ...response,
    window_limited: true,
    next_cursor: rows.length > limit ? id(page[0]) : null,
    messages: fields
      ? page.map((m) => Object.fromEntries(Object.entries(m).filter(([k]) => fields.includes(k))))
      : page,
  };
}
