export function normalizeId(value) {
  return String(value ?? '').trim().replace(/(@im\.wechat)+$/, '@im.wechat');
}

export function maskId(value) {
  const s = String(value ?? '');
  if (!s) return '(none)';
  if (s.length <= 10) return s.slice(0, 2) + '…';
  return s.slice(0, 4) + '…' + s.slice(-8);
}

/**
 * Prefix added to every user prompt relayed through ACP.
 *
 * The ACP agent runs outside the interactive DSH Desktop session and has the
 * same local tools. This note keeps it focused on answering the user instead of
 * inspecting (or waiting on) the relay process itself.
 */
export function buildWechatPrompt(userText) {
  return [
    '【来自微信 ClawBot 的私聊消息】',
    '你正在通过微信与用户对话。请直接回答下面的用户消息；不要查询、等待或修改你自己所在的微信桥接程序的状态、日志、健康检查或会话记录，也不要等待自己的回复完成——你就是正在生成这条回复的助手。',
    '如果用户问到此前的任务，可以查看工作区里的相关任务文件和定时任务，基于事实简短回答；不知道就直说。回答会原样发到微信，请用纯文本、尽量简明。',
    '',
    userText,
  ].join('\n');
}

/** Split a long reply into WeChat-friendly text messages. */
export function splitReply(text, limit = 1800) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  if (normalized.length <= limit) return [normalized];

  const chunks = [];
  let rest = normalized;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n\n', limit);
    if (cut < limit * 0.45) cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.45) cut = limit;
    if (cut <= 0) cut = limit;
    // Do not split a UTF-16 surrogate pair (e.g. an emoji).
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

/** Extract text and non-text kinds from an iLink/ClawBot inbound message. */
export function extractMessageText(msg) {
  const items = Array.isArray(msg?.item_list) ? msg.item_list : [];
  const texts = [];
  const kinds = [];
  for (const item of items) {
    if (item?.type === 1 && typeof item.text_item?.text === 'string') {
      texts.push(item.text_item.text);
    } else if (item?.type === 2) kinds.push('图片');
    else if (item?.type === 3) kinds.push('语音');
    else if (item?.type === 4) kinds.push('文件');
    else if (item?.type === 5) kinds.push('视频');
    else if (item?.type !== undefined) kinds.push(`type=${item.type}`);
  }
  return { text: texts.join('\n').trim(), kinds };
}

/** Human-readable "provider/model" from an ACP opaque model value. */
export function formatModelValue(value) {
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length >= 2) return parsed.slice(0, 2).join('/');
  } catch {}
  return String(value ?? '');
}

/** Provider/model pairs from an ACP `configOptions` array. */
export function modelChoices(configOptions) {
  const modelOption = (configOptions || []).find((option) => option.id === 'model');
  const groups = Array.isArray(modelOption?.options) ? modelOption.options : [];
  return groups.flatMap((group) =>
    (group.options || []).map((choice) => ({
      provider: group.group || group.name || '',
      providerName: group.name || group.group || '',
      id: (() => {
        try {
          const parsed = JSON.parse(choice.value);
          return Array.isArray(parsed) ? String(parsed[1] ?? '') : '';
        } catch { return ''; }
      })(),
      name: choice.name || choice.value,
      value: choice.value,
      description: choice.description,
      current: choice.value === modelOption?.currentValue,
    })),
  );
}
