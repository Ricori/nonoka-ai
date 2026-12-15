import type { ToolDef } from '@/service/llm';

const keywords = '补充同义词、别名或具体名称，不重复 query。';
const wait = '约一两分钟后系统自动发图和 caption。调用后先接一句对方想画的东西或玩笑（听得出答应了即可），不用交代进度，勿声称完成、描述结果或贴链接。';
const caption = '随图发出的一句话，20 字内，接对方想画的东西或当时的玩笑，不用放哪张图都行的套话。此时还没看到图，勿描述画面细节，勿提等待。';

const descriptions = new Map<string, [string, Record<string, string>]>([
  ['recall_memory', ['查群友身份、近况、喜好或关系。', {
    query: '自然语言描述要查的档案信息。',
    about: '群内称呼，省略查所有人。',
    keywords,
    overview: '仅整体介绍人物时为 true，查具体事实时关闭。',
  }]],
  ['recall_chat', ['查群内过往原话、发言人或是否聊过某事。', {
    query: '自然语言描述要找的发言。',
    speaker: '发言人的群内称呼，省略查所有人。',
    keywords,
    days: '回溯天数，默认及上限 45，更早的原文已归档。',
  }]],
  ['draw_image', [`应邀画图或想分享画面时用。${wait}`, {
    prompt: '中英文详述画面、构图和风格，不写年龄或年级。',
    caption,
  }]],
  ['edit_image', [`按请求修改群友发送或引用的图片，系统自动提供底图。${wait}`, {
    prompt: '描述修改后的画面，不写年龄或年级。',
    caption,
  }]],
  ['reminder', [
    '管理本群单次定时提醒/定时查询（1 分钟～7 天，不支持循环）。到点系统会自动唤醒你结合当时聊天并可联网查后再 @ 对方，现在别提前执行。系统时间为东京时间，群友未注时区默认按北京时间（+08:00），相对时间优先用 delay_minutes。',
    {
      action: 'set 新建 / list 查看 / cancel 取消（改时间先 cancel 再 set）。',
      delay_minutes: 'set 可选：多少分钟后触发，相对时间优先用此项。',
      at: 'set 可选：绝对时间如 YYYY-MM-DD HH:mm 或 HH:mm，缺省按北京时间，日本时间附 +09:00。',
      task: 'set 必填：到点要提醒或要查的事，80 字内。',
      context_note: 'set 可选：当时的简短背景备注，120 字内。',
      fallback: 'set 可选：服务异常时的兜底台词，60 字内，勿写 @。',
      id: 'cancel 可选：要取消的提醒 ID，对方仅有一条时可省。',
      for_user: '多人同时提问时选填目标群友昵称。',
    },
  ]],
]);

/** 只替换说明，复用已有字段、枚举和必填约束，不修改共享的原始工具。 */
export function compactTool(tool: ToolDef): ToolDef {
  const copy = descriptions.get(tool.name);
  const { properties } = tool.input_schema as { properties?: Record<string, object> };
  if (!copy || !properties) return tool;
  const [description, fields] = copy;
  const params = Object.entries(properties).map(([key, schema]) => [
    key, Object.hasOwn(fields, key) ? { ...schema, description: fields[key] } : schema,
  ]);
  return { ...tool, description, input_schema: { ...tool.input_schema, properties: Object.fromEntries(params) } };
}
