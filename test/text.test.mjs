import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWechatPrompt, extractMessageText, formatModelValue, modelChoices, normalizeId, splitReply,
} from '../src/text.mjs';

test('splitReply returns one chunk for a short reply', () => {
  assert.deepEqual(splitReply('你好，世界', 1800), ['你好，世界']);
  assert.deepEqual(splitReply('   \n ', 1800), []);
});

test('splitReply chunks a long reply without exceeding the limit', () => {
  const text = Array.from({ length: 30 }, (_, i) => `第 ${i} 段：` + '内容'.repeat(80)).join('\n\n');
  const chunks = splitReply(text, 1000);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 1000);
  assert.equal(chunks.join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
});

test('splitReply avoids splitting a surrogate pair', () => {
  const text = 'a'.repeat(999) + '😀' + 'b'.repeat(200);
  const chunks = splitReply(text, 1000);
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const code = chunk.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = chunk.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, 'high surrogate must have a low surrogate');
        i++;
      } else {
        assert.ok(!(code >= 0xdc00 && code <= 0xdfff), 'orphaned low surrogate');
      }
    }
  }
});

test('buildWechatPrompt includes the user text and the self-reference guard', () => {
  const prompt = buildWechatPrompt('帮我查一下任务');
  assert.match(prompt, /来自微信 ClawBot/);
  assert.match(prompt, /不要查询、等待或修改/);
  assert.ok(prompt.endsWith('帮我查一下任务'));
});

test('extractMessageText collects text and records media kinds', () => {
  const msg = { item_list: [
    { type: 1, text_item: { text: '第一行' } },
    { type: 1, text_item: { text: '第二行' } },
    { type: 2 }, { type: 4 },
  ] };
  assert.deepEqual(extractMessageText(msg), { text: '第一行\n第二行', kinds: ['图片', '文件'] });
  assert.deepEqual(extractMessageText({}), { text: '', kinds: [] });
});

test('normalizeId fixes doubled suffix', () => {
  assert.equal(normalizeId(' abc@im.wechat@im.wechat '), 'abc@im.wechat');
});

test('formatModelValue and modelChoices decode opaque ACP model values', () => {
  const v = JSON.stringify(['deepseek-official', 'deepseek-v4-flash']);
  assert.equal(formatModelValue(v), 'deepseek-official/deepseek-v4-flash');
  const options = [{
    id: 'model', currentValue: v,
    options: [{ group: 'deepseek-official', name: 'DeepSeek API', options: [{ value: v, name: 'DeepSeek-V4-Flash' }] }],
  }];
  const choices = modelChoices(options);
  assert.equal(choices.length, 1);
  assert.equal(choices[0].provider, 'deepseek-official');
  assert.equal(choices[0].id, 'deepseek-v4-flash');
  assert.equal(choices[0].current, true);
});
