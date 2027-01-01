/**
 * 大屏高频问题的单行展示内化：原文永不改写，只在生成大屏展示文本这一层做过滤与精炼。
 * 纯函数、无外部依赖、无状态，便于独立测试；不调用大模型，避免轮询接口的延迟 / 费用 / 结果漂移。
 */

// 句首称呼 / 问候：连分隔符与跟在其后的笑声、语气词一起剥掉，例如「老师好，」「您好，」「hi,」「你好哈哈哈」。
// 尾巴字符集必须包含「哈/呵/嘻」等：手机端常见的「你好哈哈哈」正是「问候 + 笑声」连写，没有分隔符。
const salutation = /^(?:(?:各位|尊敬)?(?:老师|同学们|同学|领导|专家|主持人|大家|评委|教练)?(?:好|您好|你们好)?|(?:hi|hello|hey))[哈呵嘿嘻嘎呀啊哦嗯吧呢么~～\s，,。.！!、：:；;\-]+/i;
// 句首铺垫 / 口头禅：剥掉后疑问主干仍在，例如「我想请教一下，」「请问一下」。
const filler = /^(?:我想(?:请教一下|请教|咨询一下|咨询|问一下|问下|了解一下|了解)|请问一下|想问一下|想问下|咨询一下|打扰一下|不好意思)[\s，,、：:]*/;

// 判定用标记：含「什么是 / 是什么 / 请问」这类"问 + 主语"结构，能识别提问意图。
// 「打算 / 计划」已移除：它们是动作意图而非疑问标记，「我打算明天复习」会被误判成提问。
const questionMarkers = [
  '为什么', '为何', '怎么回事', '怎么', '怎样', '如何', '是否', '能否', '能不能', '会不会',
  '是不是', '要不要', '行不行', '对不对', '好不好', '可不可以', '有没有', '哪些', '哪个',
  '什么时候', '何时', '哪里', '哪儿', '多久', '多少', '什么是', '是什么', '请问', '想问', '啥', '咋',
];
// 单字疑问：数量（「今天几号」「几点下课」「几天后」）与方位（「暗反应在哪一步」）。
// 「哪」排除「哪怕」，「几」排除「几乎」——两者都是让步/程度连词，不是提问。
const questionPatterns = /哪(?!怕)|几(?!乎)/u;
// 英文疑问词必须带词边界：否则 show / somewhat 里会命中 how / what，把陈述句判成提问。
const englishQuestionMarkerSource = '\\b(?:what|why|how|when|where|which|whether|can we|could we)\\b';
const englishQuestionMarker = new RegExp(englishQuestionMarkerSource, 'i');
// 明确的人身攻击 / 侮辱表达：命中即不上大屏（仍存档、手机高频列表仍可见）。
// 有意保持收敛，避免误伤正常提问；词库如需扩充只改这里。
const offensiveWords = [
  '傻逼', '煞笔', '傻叉', '智障', '白痴', '弱智', '脑残', '去死', '滚蛋',
  'fuck you', 'fuck off', 'shit',
];

// 随堂心得留言墙过滤词：脏话 + 敏感政治话题。内置基础词库，收敛避免误伤正常心得。
// 与高频问题共用 offensiveWords，另加敏感政治类；问候语/打招呼不受此过滤影响（照常上墙）。
const reflectionSensitiveWords = [
  // 人身攻击 / 脏话（复用并补充常见变体）
  '傻逼', '煞笔', '傻叉', '智障', '白痴', '弱智', '脑残', '去死', '滚蛋', '妈的', '尼玛', '草泥马',
  'fuck you', 'fuck off', 'shit', 'bitch', 'asshole',
  // 敏感政治话题：仅拦截明确的攻击性/煽动性表述，不拦截正常课程讨论词汇
  '台独', '港独', '疆独', '藏独', '法轮功', '六四',
];

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

// emoji、图形符号、变体选择符、连接符与肤色修饰：本身不构成发言内容。
// 必须先把它们剥掉，才能区分「一串表情」与「表情 + 真问题」。
const emojiPattern = /[\p{Extended_Pictographic}\p{Emoji_Component}\u{FE0F}\u{200D}\u{20E3}\u{1F3FB}-\u{1F3FF}]/gu;
// 标点与纯符号：不承载语义，判定时与空白一并剥掉（含中英文引号、括号与连字符）。
const symbolPattern = /[\s，,。.！!？?~～…、；;：:"'“”‘’（）()《》<>\[\]【】\-—–+*#@&%$^_=|/\\]+/g;

/** 只留可读内容（汉字/字母/数字），用于判断「是否只是一串表情或符号」。 */
function readableText(value: string): string {
  return value.replace(emojiPattern, '').replace(symbolPattern, '');
}

/** 纯问候语、无意义串、表情串与侮辱性表达不上大屏；原文仍完整入库，手机高频列表不做此过滤。 */
export function isScreenHidden(text: string): boolean {
  const normalized = normalize(text);
  if (!normalized) return true;
  const lower = normalized.toLowerCase();
  if (offensiveWords.some(word => lower.includes(word.toLowerCase()))) return true;

  const stripped = normalized.replace(salutation, '').replace(filler, '')
    .replace(/^(?:谢谢|感谢|多谢|辛苦了)(?:大家|老师|各位|你|您)?[\s，,。.！!？?~～]*/, '')
    .trim();
  const readable = readableText(stripped);
  // 纯表情 / 纯符号 / 只剩标点：没有可读内容，不是一条发言，不上大屏。
  if (!readable) return true;
  // 剥完仍不含任何汉字、字母或数字（如「※※」「++++」），同样不算发言。
  if (!/[\p{L}\p{N}]/u.test(readable)) return true;
  if (/^(?:好|您好|你好|嗨|hi|hello|同学们|同学|老师|大家|主持人|谢谢|感谢)+$/iu.test(readable)) return true;
  if (/^[哈嘿嗯哦啊呀吧呢吗么]+$/iu.test(readable)) return true;
  return false;
}

/**
 * 敏感内容统一判定（脏话 / 人身攻击 / 敏感政治）：心得墙、学伴输出与课堂纪要共用同一词表。
 * 纯函数、不调模型；命中即视为需拦截内容。
 */
export function containsSensitiveContent(text: string): boolean {
  const normalized = normalize(text);
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  return reflectionSensitiveWords.some(word => lower.includes(word.toLowerCase()));
}

/**
 * 随堂心得留言墙的过滤契约：只拦截脏话与敏感政治话题，纯问候语、打招呼照常展示。
 * 与高频问题（isScreenHidden）刻意分离：高频区去掉问候语避免刷屏，心得区保留所有真实发言。
 */
export function isReflectionHidden(text: string): boolean {
  const normalized = normalize(text);
  if (!normalized) return true;
  return containsSensitiveContent(normalized);
}

/**
 * 学伴输出过滤：与心得墙共用脏话 / 敏感词表；命中则拒绝发送（记失败），不回退成假内容。
 * 纯函数、不调模型。
 */
export function isBotOutputBlocked(text: string): boolean {
  const normalized = normalize(text);
  if (!normalized) return true;
  return containsSensitiveContent(normalized);
}

/**
 * 内容意图路由：判断一条手机发言该进「高频问题」还是只进「随堂心得」。
 * 契约（用户确认）：疑问主干优先——带明确疑问词/问号/求建议的一律算问题，宁可多收也不漏真问题；
 * 纯问候与感想/陈述不算问题（问候仍照常上心得墙，见 isReflectionHidden）；违规交给现有过滤契约。
 * 纯函数、不调大模型、结果确定，原文零改写。
 */
// 感想 / 陈述主干：命中且无疑问特征时不进高频区（只进心得墙）。
const reflectionMarkers = [
  '我觉得', '我个人觉得', '我感觉', '感受到', '我的感受', '心得体会', '收获很大', '收获颇丰', '学到了', '学到很多',
  '很受益', '深受启发', '很感动', '印象深刻', '讲得很好', '讲得很棒', '很精彩', '非常精彩', '感谢老师', '谢谢老师',
  '今天收获', '这节课', '听完', '感觉不错', '体验很好',
];
// 疑问语气词：句末的「吗/呢/吧/么」配合疑问主干；单独的「吧/呢」也可能只是陈述，故与上下文疑问特征共同判定。
const questionTail = /[吗呢么]\s*[？?]?$/u;
const hasQuestionMark = /[？?]/u;

/**
 * 明确非提问发言：寒暄、附和、称赞、纯笑声、乱敲、在线确认。
 * 一律整句匹配（剥掉标点空白后全等），不用 includes——否则「我感觉收到很慢怎么办」会被「收到」误杀。
 */
const smallTalkWholeLine = [
  // 附和应答：只应一声，没有内容
  /^(?:收到|好的|好滴|好嘞|好|明白了|明白|知道了|懂了|了解了|了解|行|可以|没问题|ok|okay|嗯|嗯嗯|对|是|是的|没错|同感|附议|同意)$/i,
  // 称赞感叹
  /^(?:太棒了|真棒|很棒|棒|厉害|牛|优秀|绝了|精彩|好听|漂亮|爱了|支持|赞同|加油|真好|不错|太好了|很赞|赞|给力)$/i,
  // 致谢
  /^(?:谢谢|谢谢老师|感谢|多谢|辛苦了|老师辛苦|辛苦了老师|谢谢大家)$/i,
  // 在线 / 设备确认：不是对内容提问
  /^(?:有人吗|在吗|在不在|听得到吗|听得见吗|看得到吗|能看到吗|卡了吗|还在吗)$/i,
  // 乱敲 / 测试串
  /^(?:asdf|qwer|zxcv|test|testing|测试|测试一下|试一试|试试|aaa+|abcd?|1234?)$/i,
];
// 纯笑声 / 语气串联写（可任意长，含「哈哈哈哈哈哈」这类）：不承载任何语义。
const laughterOnly = /^(?:哈+|呵+|嘿+|嘻+|嘎+|嗯+|哦+|啊+|呀+|额+|呃+|em+|233+|6+|h+|hhh+|xd+)$/i;

/** 是否属于明确的非提问发言（上述任一规则整句命中，或纯笑声语气串）。 */
export function isSmallTalk(text: string): boolean {
  const readable = readableText(normalize(text));
  if (!readable) return true;
  if (laughterOnly.test(readable)) return true;
  return smallTalkWholeLine.some(rule => rule.test(readable));
}

/** 是否带明确疑问特征（问号 / 疑问词 / 求建议 / 句末疑问语气）。 */
function hasQuestionSignal(normalized: string): boolean {
  if (hasQuestionMark.test(normalized)) return true;
  const lower = normalized.toLowerCase();
  if (questionMarkers.some(marker => lower.includes(marker))) return true;
  if (questionPatterns.test(normalized)) return true;
  if (englishQuestionMarker.test(lower)) return true;
  if (questionTail.test(normalized)) return true;
  // 求建议 / 请教类：即使不含标准疑问词，也是明确的问题意图。
  return /(?:想了解|了解一下|请介绍|帮忙看看|请指教|求建议|有什么建议|怎么看)/u.test(normalized);
}

/**
 * 内容意图路由：判断一条手机发言该进「高频问题」还是只进「随堂心得」。
 * 契约（2026-12-12 用户确认改为「更严档」）：必须有明确疑问特征才算问题。
 * 拿不准的短句一律不进高频区（「第二问」「最高频」这类标签式提问也在此列），
 * 但原文仍完整入库，手机提问历史、随堂心得墙、档案导出都不受影响。
 * 纯函数、不调大模型、结果确定，原文零改写。
 */
// 句首祈使求助（「帮我结构化总结…」「请梳理本场纪要」「讲讲这道题」「介绍一下量子纠缠」）：常有「请/帮我/鲁宝宝」等称呼，
// 但不带问号，也不是陈述感想。高频问题区仍用更严的 isQuestionIntent，只有鲁宝宝回复认这类请求。
const assistantRequestLead = /^(?:(?:鲁宝宝|老师)[，,]?\s*)?(?:请|麻烦)?(?:你)?(?:帮我|给我|帮忙)?(?:结构化|简单|详细|大概)?(?:总结|梳理|概括|归纳|整理|讲讲|说说|列一下|划重点|写一?下|算一下|证明|翻译|推荐|聊聊|谈谈|展开讲讲|展开说说|讲一下|说一下|解释一下|解释下|说明一下|说明下|介绍一下|介绍下|分析一下|分析下|举例说明|举个例子|举例子|对比一下|对比下|评价一下|谈一下|聊一下)(?!得|了|过|的|着|完)/u;
// 「我想知道 / 我想了解一下 / 请教一下 + 内容」：明确的知识求助（若剥掉口头禅后没有内容则不算）。
const assistantWantLead = /^(?:(?:鲁宝宝|老师)[，,]?\s*)?(?:我)?(?:想|想要)?(?:了解|知道|问|请教)(?:一下|下)?\s*[^\s，,。.！!？?、：:；;]/u;

/** 是否是对鲁宝宝的直接求助/祈使请求（学生请学伴总结、梳理、讲解；不含问号的也算）。 */
export function isAssistantRequest(text: string): boolean {
  const normalized = normalize(text);
  if (!normalized) return false;
  if (isScreenHidden(normalized) || isReflectionHidden(normalized)) return false;
  if (isSmallTalk(normalized)) return false;
  const stripped = normalized.replace(salutation, '').replace(filler, '').trim();
  if (!stripped) return false;
  if (assistantRequestLead.test(stripped)) return true;
  return assistantWantLead.test(normalized.replace(salutation, '').trim());
}

// ---- 高频问题语义评估（LLM 异步补充）的展示规则：纯函数、确定性，供 store 融合层直接使用 ----

/** 低于该分值且无第二人支持的问题在大屏高频条降权（不上默认大屏位）；置顶或 ≥2 人支持仍展示。 */
export const assessmentLowValueThreshold = 40;
/** 无评估 / 评估失败时的中性分值：同人数排序与无评估时的现有顺序保持一致。 */
export const assessmentNeutralValue = 50;

/** 是否低价值：非提问意图，或分值低于阈值。无评估（undefined）一律视为不降权，退回规则行为。 */
export function isLowValueAssessment(assessment: { intent: string; value: number } | undefined): boolean {
  if (!assessment) return false;
  return assessment.intent !== 'question' || assessment.value < assessmentLowValueThreshold;
}

export function isQuestionIntent(text: string): boolean {
  const normalized = normalize(text);
  if (!normalized) return false;
  // 违规 / 纯问候 / 无意义串本就不上高频区；脏话与敏感政治分别由两张词库覆盖，这里一并排除。
  if (isScreenHidden(normalized) || isReflectionHidden(normalized)) return false;
  // 寒暄、附和、称赞、乱敲：明确不是提问，只进心得墙。
  if (isSmallTalk(normalized)) return false;
  // 疑问主干优先：带疑问特征即算问题，即使同时含「我觉得」「我感觉」等感想词
  // （「我感觉收到很慢怎么办」是真问题，不能被感想词吃掉）。
  if (hasQuestionSignal(normalized)) return true;
  // 明确感想 / 陈述主干且无疑问特征：不进高频区。
  const stripped = normalized.replace(salutation, '').replace(filler, '').trim();
  if (reflectionMarkers.some(marker => stripped.includes(marker))) return false;
  // 严格档：其余一律不算问题（宁可少收，避免「你好哈哈哈」这类刷屏）。
  return false;
}
