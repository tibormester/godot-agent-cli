function shortened(text, max) {
  return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + '…';
}

function publicText(content, user, limit = 320, preserveWhitespace = false) {
  const parts = typeof content === 'string' ? [content] :
    (Array.isArray(content) ? content : []).filter(c => ['input_text', 'output_text', 'text', 'Text'].includes(c?.type)).map(c => c.text);
  const rendered = [];
  for (let text of parts) {
    if (typeof text !== 'string' || !text.trim()) continue;
    // IDE context and runtime instructions are sometimes serialized as user messages.
    if (user && /^# (?:Context from my IDE setup|Files mentioned by the user):/i.test(text.trim())) {
      text = text.split(/#{1,3} My request for Codex:\s*/i)[1] || '';
    }
    if (!text.trim() || /<\/?(?:environment_context|user_instructions|instructions|permissions|collaboration_mode|skills(?:_instructions)?|system|developer|subagent|turn_aborted|app-context|agent_notification|image|user_query|context_summary)\b/i.test(text) ||
        /^\s*# (?:AGENTS\.md instructions|Files mentioned by the user)/i.test(text)) continue;
    if (user && /^\s*(?:<[\w:-]+[\s>]|Message Type: (?:MESSAGE|NEW_TASK)|You are now a newly spawned child agent)/i.test(text)) continue;
    const cleaned = text.replace(/(?:\bBearer\s+|\bsk-(?:proj-)?)[\w.+\/-]{10,}/gi, '[redacted]')
      .replace(/\b((?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
      .replace(preserveWhitespace ? /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g : /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ');
    const normalized = (preserveWhitespace ? cleaned : cleaned.replace(/\s+/g, ' ')).trim();
    if (normalized) {
      if (!preserveWhitespace) return shortened(normalized, limit);
      rendered.push(normalized);
    }
  }
  return shortened(rendered.join('\n\n'), limit);
}

module.exports = {shortened, publicText};
