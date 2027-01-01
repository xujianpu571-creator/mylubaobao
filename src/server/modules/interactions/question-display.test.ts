import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isAssistantRequest, isQuestionIntent, isReflectionHidden, isScreenHidden } from './question-display.ts';

test('随堂心得过滤契约：拦截脏话与敏感政治，但保留问候语与简短打招呼', () => {
  // 高频区会隐藏的纯问候语，心得区必须保留（留言墙展示所有真实发言）。
  for (const greeting of ['老师好', '大家好', '你好', 'hi', '谢谢老师', '同学们好']) {
    assert.equal(isReflectionHidden(greeting), false, greeting + ' 应上心得墙');
    assert.equal(isScreenHidden(greeting), true, greeting + ' 不上高频区');
  }
  // 正常心得照常展示。
  assert.equal(isReflectionHidden('今天学到了很多，收获很大'), false);
  assert.equal(isReflectionHidden('这个案例很有启发'), false);
  // 脏话与敏感政治话题拦截。
  assert.equal(isReflectionHidden('真是个傻逼'), true);
  assert.equal(isReflectionHidden('fuck off'), true);
  assert.equal(isReflectionHidden('支持台独'), true);
  // 空白不上墙。
  assert.equal(isReflectionHidden('   '), true);
});

test('意图路由：疑问主干优先算问题（含边界征集意见句）', () => {
  for (const text of [
    '如何提高互动？', '老师好，为什么不能增加互动环节？', '能不能增加一些参与感的方式',
    '这个安排合理吗', '大家觉得这样安排可以吗', '有没有考虑过时间问题', '想了解一下课程安排',
    '关于考核方式请指教', 'How do we handle this?',
    // 「什么是 X」「X 在哪一步」「今天几号」是最常见的真问题句式，必须保留。
    '什么是暗反应', '暗反应在哪一步', '会不会考', '啥时候交作业', '今天几号', '几点下课',
    '我可以提问吗？', '说话要算数的逻辑是什么', '今天的问题如何',
    // 带感想词但确有疑问：疑问优先于感想，不能被吃掉。
    '我感觉收到很慢怎么办',
  ]) {
    assert.equal(isQuestionIntent(text), true, `应判问题：${text}`);
  }
});

test('意图路由：寒暄、附和、称赞、乱敲一律不进高频区（更严档契约）', () => {
  for (const text of [
    // 用户实测问题：问候与笑声连写，没有分隔符
    '你好哈哈哈', '老师好呀', '同学们好哈哈', '哈哈哈哈哈哈',
    // 附和应答
    '收到', '好的', '好嘞', '嗯嗯',
    // 称赞感叹
    '太棒了', '厉害', '666',
    // 乱敲 / 测试
    'asdf', '测试一下',
    // 在线确认
    '有人吗', '在吗',
    // 拿不准的短句（更严档明确不收）
    '第二问', '最高频', '听不清', '声音有点小',
    // 意图/陈述误命中防护
    '我打算明天复习', '哪怕失败也要试', '我什么都不知道',
    'showing the result', 'somewhat unclear',
  ]) {
    assert.equal(isQuestionIntent(text), false, `不应进高频：${text}`);
    // 原文仍需上心得墙（违规词除外），这里只校验未被两张隐藏表误伤。
    assert.equal(isReflectionHidden(text), false, `仍应上心得墙：${text}`);
  }
});

test('意图路由：纯问候与感想/陈述不进高频区，但照常上心得墙', () => {
  for (const text of [
    '老师好', '大家好', '谢谢老师', '今天学到了很多，收获很大', '这节课讲得很好',
    '听完感觉不错', '我的感受是节奏有点快', '深受启发', '很感动，印象深刻',
  ]) {
    assert.equal(isQuestionIntent(text), false, `应判非问题：${text}`);
    assert.equal(isReflectionHidden(text), false, `仍应上心得墙：${text}`);
  }
});

test('意图路由：违规表达既不进高频也不上心得墙（存档不变）', () => {
  for (const text of ['真是个傻逼', 'fuck you', '支持台独']) {
    assert.equal(isQuestionIntent(text), false, `违规不应进高频：${text}`);
    assert.equal(isReflectionHidden(text), true, `违规不应上心得墙：${text}`);
  }
});

test('意图路由：纯表情、纯符号与纯数字不上高频区', () => {
  for (const text of ['😀😀😀', '👍', '❤️❤️', '🎉🎉🎉', '😭', '🙏', '+++', '※※※', '1', '888', '!!!', '。。。']) {
    assert.equal(isScreenHidden(text), true, `应判无效发言：${text}`);
    assert.equal(isQuestionIntent(text), false, `不应进高频区：${text}`);
  }
});

test('意图路由：表情加真问题仍进高频区，表情加问候仍算问候', () => {
  for (const text of ['😀 这是为什么', '老师🙏 这个方案可行吗', '👍怎么报名？']) {
    assert.equal(isQuestionIntent(text), true, `应判问题：${text}`);
  }
  for (const text of ['🙏老师好', '👍👍谢谢老师', '😊大家好']) {
    assert.equal(isQuestionIntent(text), false, `应判非问题：${text}`);
  }
});

test('鲁宝宝求助识别：句首祈使请求算提问，不带问号也回复', () => {
  for (const text of [
    '帮我结构化总结一下今天的课堂纪要。', '总结一下今天的重点', '请梳理本场纪要',
    '鲁宝宝，帮我总结一下', '讲讲黎曼和', '麻烦解释一下这一步', '写一下解题步骤',
    '介绍一下量子纠缠', '介绍下黑洞', '讲一下光合作用', '解释下这道题', '分析一下这个现象',
    '举个例子说明一下', '算一下这道题', '证明勾股定理', '翻译这句话', '对比一下两种方法', '推荐一本书',
    '我想了解一下黑洞', '我想知道量子纠缠是怎么回事', '想问一下相对论',
  ]) {
    assert.equal(isAssistantRequest(text), true, `应判求助：${text}`);
  }
  for (const text of [
    '这节课收获很大，讲得很好', '老师帮我总结得很好', '整理了笔记', '总结完了',
    '今天学到了很多', '老师好', '哈哈哈哈', '😀😀😀', '真是个傻逼',
    '我想了解一下。', '讲得很好，学到了很多', '介绍得很清楚',
  ]) {
    assert.equal(isAssistantRequest(text), false, `不应判求助：${text}`);
  }
  // 高频问题区口径不变：这些祈使请求仍不算「高频问题」，只有鲁宝宝回复认。
  assert.equal(isQuestionIntent('帮我结构化总结一下今天的课堂纪要。'), false);
});
