/**
 * dsh-process-lens · Host half
 *
 * 做什么：把一条回答背后的「处理过程」翻译成大白话，供右侧抽屉展示。
 *
 * 三个和参考插件不同的地方：
 *  1. 讲解模型可以单独选（settings.provider / settings.model），不跟随会话模型；
 *     没选时才回落到「会话模型 → 请求头 → 全局默认」。
 *  2. 是否立刻生成讲解由用户决定，三个开关各管一段，且都当场生效：
 *       「打开时自动讲最近 N 步」—— 一打开面板就补最近几步的概要；
 *       「开着时逐步生成」      —— 面板开着时，每出现新的一步就讲；
 *       「后台跑」              —— 面板关着也允许攒批讲。
 *       三个都关 = 一步都不自动发请求（想细看再手动点）。
 *  3. 讲解文案走固定三行协议（标题 / 在做什么 / 结果），不给用户看术语。
 *
 * @module dsh-process-lens
 */

import { readFileSync } from 'node:fs'
import { writeFile, mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'dsh-process-lens'
export const inject = ['llm', 'webServer']

const PLUGIN = 'dsh-process-lens'
const API = '/process-lens/api'
const STREAM = '/process-lens/stream'

const MAX_SESSIONS = 24
const MAX_TURNS = 120
/** 一轮最多记多少步：任务跑飞时不能把内存吃光 */
const MAX_STEPS = 500
/** 最多存多少份自定义提示词：存档跟着设置走，无限长会把设置文件撑大 */
const MAX_PROMPTS = 50
/** 单条思考/回答最多存多少字：面板只展示节选，整篇存着纯浪费 */
const STORE_TEXT_CHARS = 20_000
/** 一次请求最多收多大：再大的多半是出错了，别整坨读进内存 */
const MAX_BODY_BYTES = 2 * 1024 * 1024
/** 补账时最多回放多少条会话事件 */
const MAX_REPLAY = 4000
const MAX_TOOLS = 40
const REASONING_CHARS = 1600
const ANSWER_CHARS = 700
const REQUEST_CHARS = 300
const RESULT_CHARS = 240
const JOB_TIMEOUT_MS = 60_000
const MAX_PARALLEL = 2

/** 默认设置。 */
const DEFAULTS = Object.freeze({
  provider: '',
  model: '',
  /** 一轮回答结束后自动弹出抽屉 */
  autoOpen: false,
  maxTokens: 1600,
  /** 打开面板时先显示最近几步（0 = 全部） */
  recent: 8,
  /** 打开面板时自动讲最近几步（花额度，默认关） */
  autoSummarize: false,
  autoSummarizeCount: 3,
  // 打开面板时把以前的步骤也补起来（默认只讲从现在开始的）
  backfill: false,
  /** 面板停在过程页时，每出现新的一步就自动讲（花额度，默认关） */
  liveExplain: false,
  /** 省 token++：每 N 步只调一次模型，一次把这 N 步一起总结（0/1 = 关） */
  batchEvery: 5,
  /** 批量总结也允许面板没开时后台跑；false = 只在面板开着时跑 */
  batchBackground: false,
  /** 过程页默认就把这一轮所有步骤摆出来（false = 只摆最近 N 步） */
  allSteps: false,
  /** 内置讲解风格：plain / pro / brief / gentle */
  style: 'plain',
  /** 选中的自定义提示词 id（空 = 用内置风格） */
  activePrompt: '',
  /** 自定义提示词存档：[{ id, name, text }] */
  prompts: [],
  /** 省 token 模式：整轮只给压缩概要 */
  compact: false,
  /** 省 token 模式带最近几步 */
  compactCount: 5,
  /** 面板外观：auto = 跟随 DSH / 壁纸插件；light / dark = 固定 */
  theme: 'auto',
  /** 讲解时让模型先思考再回答（默认关：更快更省钱） */
  thinking: false,
  /**
   * 工具步骤不找模型：这一小步只是调了工具，界面本来就写着调用了什么工具，
   * 再让模型复述一遍等于白花一次调用。true = 本机写一句话，false = 照旧讲解。
   */
  skipTools: true,
})

/** 原文存多少：够看全文，又不至于把内存吃穿 */
const FULL_CHARS = 20000

/** 工具名 → 大白话。给「还没讲解」的即时反馈用。 */
const TOOL_LABELS = {
  read: '读文件',
  write: '写文件',
  edit: '改代码',
  bash: '跑命令',
  pwsh: '跑命令',
  ops_bash: '跑命令',
  ops_read_files: '读文件',
  ops_discover_tools: '找工具',
  working_directory: '切目录',
  grep: '搜代码',
  glob: '找文件',
  web_search: '上网搜',
  web_fetch: '打开网页',
  subagent: '派子任务',
  subagent_fork: '派子任务',
  workflow: '跑流程',
  skill: '查资料',
  todo_write: '列清单',
  present: '交付文件',
  cordis_inspect_query: '查接口',
  cordis_inspect_list: '查接口',
  acp_status: '看上下文',
  acp_cache: '看缓存账单',
  compress: '压缩记忆',
  decompress: '翻回记录',
  search_context: '搜旧记录',
  context_rescue: '救上下文',
  browser_nav: '开浏览器',
  browser_read: '看网页',
  browser_click: '点网页',
  browser_input: '填表单',
  browser_type: '填表单',
  browser_screenshot: '截屏',
  browser_eval: '跑页面脚本',
  browser_wait: '等页面',
  browser_tabs: '开标签页',
  browser_devtools: '看网页请求',
  browser_download: '下文件',
  browser_drag: '拖元素',
  browser_dialog: '处理弹窗',
  ask_user_question: '问你问题',
  create_goal: '立目标',
  update_goal: '改目标',
  team_task_create: '建任务',
  team_task_list: '看任务',
  list_agents: '看队友',
  send_message: '发消息',
  wait_agent: '等结果',
  plugin_manager: '管插件',
  sidebar_open: '开侧栏',
  schedule_create: '定计划',
  schedule_list: '看计划',
  dsh_im_return_file: '发文件',
}

/** 讲解提示词：给完全不懂技术的人讲。 */
// ── 讲解风格 / 提示词 ─────────────────────────────────────────────────────────

/** 不管用哪种风格，最后都得是三行——不然前端没法拆。 */
const OUTPUT_RULES = [
  '输出格式（硬性要求，一个字都不能改）：',
  '只输出三行，顺序固定：',
  '标题：不超过 14 个字，说清这一步在干什么',
  '在做什么：不超过 100 个字，说清为什么要做这一步',
  '结果：不超过 100 个字，说清得到了什么、顺不顺利、有没有卡住',
  '不管怎么写，都要说清三件事：在干什么、为什么要干、干成了没有。',
  '',
  '准确性（比好听更重要）：',
  '- 名词照抄原文：文件名、命令、参数、数字、报错原文一律照抄，不改写、不翻译、不补全、不缩写。',
  '- 只用上面给到的信息；没给到的写「没看到」，不要猜行号、耗时、数量、原因。',
  '- 不写「已完成」「处理完成」这类空话：要写清对象（改了哪个文件的什么、跑了哪条命令、几个通过几个失败）。',
  '- 只是看了看、没改动任何东西时，就在结果里写明「只是看了看，没有改动」，不要编出改动。',
  '- 同一样东西前后用一个叫法，别在标题和三行里换着叫。',
  '',
  '工具对照（要翻译成日常说法时照这个来，别自己猜）：',
  '- read/write/edit = 看或改文件；bash/pwsh = 跑命令；grep = 在文件里搜内容；glob = 按名字找文件；',
  '- web_search/web_fetch = 上网查；todo_write = 列待办；subagent/workflow = 派分身去干；skill = 查说明书。',
  '不写 markdown、不写列表、不写开场白、不写客套话。',
].join('\n')

/** 内置风格：只换"怎么说"，不换"必须说三行"。 */
const STYLE_PRESETS = {
  plain: {
    name: '通俗',
    hint: '大白话，谁都能懂',
    persona: [
      '你是「过程讲解员」，负责把 AI 助手刚才做的事，用中文大白话讲给完全不懂技术的人听。',
      '不出现代码、文件路径原文、英文缩写、工具名；必须提到时用「文件」「命令」「搜索」这类日常说法。',
    ].join('\n'),
  },
  pro: {
    name: '专业',
    hint: '工程师视角，术语准确',
    persona: [
      '你是「过程讲解员」，读者是有经验的技术负责人。用专业但克制的中文讲清这一步的技术动作。',
      '可以用准确术语（接口、注入、迁移、重试、并发、幂等），但不贴大段代码，不做评价式夸奖。',
      '信息不足时直说"从这一步看不出来"，不要编。',
    ].join('\n'),
  },
  brief: {
    name: '一句话',
    hint: '极简，每行都很短',
    persona: [
      '你是「过程讲解员」，读者只想快速扫一眼。',
      '标题控制在 6–10 个字，另外两行各不超过 30 个字，只留最关键的信息，多余细节一律不写。',
    ].join('\n'),
  },
  gentle: {
    name: '给新手',
    hint: '当对方第一次用这类工具',
    persona: [
      '你是「过程讲解员」，读者第一次接触这类工具。用生活化的比喻解释，必要时说明"为什么要这么做"。',
      '不出现任何英文、代码、路径、工具名。语气耐心，但不要卖萌、不要客套、不要鼓励式废话。',
    ].join('\n'),
  },
}

const STYLE_IDS = Object.keys(STYLE_PRESETS)

// ── 小工具 ────────────────────────────────────────────────────────────────────

const clip = (value, limit) => {
  const text = String(value ?? '')
    .replace(/\r/g, '')
    .trim()
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}…`
}

const oneLine = (value, limit) => clip(String(value ?? '').replace(/\s+/g, ' '), limit)

/** 宿主往用户消息里塞的系统行：时间采样、时区、技能目录之类，全都不该出现在面板里。 */
const NOISE_LINE =
  /^(time sampled|browser time zone|elapsed since|the available skill catalog|\[Asia\/[A-Za-z]+\]|time:|current time|system reminder)/i

/**
 * 把宿主塞进用户消息里的系统行和 XML 提示块洗掉，只留用户真正说的话。
 * 这些内容既不该显示在「你让它做的」里，也不该占发给模型的字数。
 */
function cleanUserText(value) {
  let out = String(value ?? '')
  out = out.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
  out = out.replace(/<untrusted-web-content[^>]*>[\s\S]*?<\/untrusted-web-content>/gi, ' ')
  const kept = []
  for (const raw of out.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (NOISE_LINE.test(line)) continue
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(line)) continue
    kept.push(line)
  }
  return kept.join(' ').trim()
}

/** 从消息里取出人话部分（text 块）。 */
function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** 从 assistant 流记录里拼出思考过程。 */
function reasoningOf(stream) {
  if (!Array.isArray(stream)) return ''
  const parts = []
  for (const record of stream) {
    if (record?.type === 'reasoning-chunks' && Array.isArray(record.texts)) parts.push(...record.texts)
    else if (record?.type === 'chunk' && record.chunk?.type === 'reasoning-delta') parts.push(record.chunk.text)
  }
  return parts.join('')
}

const toolLabel = (toolName) => TOOL_LABELS[toolName] ?? (String(toolName ?? '').trim() || '工具')

/** 从工具参数里挑一段能看的摘要。 */
function argsSummary(raw) {
  if (!raw) return ''
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return oneLine(raw, 100)
  }
  if (parsed === null || typeof parsed !== 'object') return oneLine(raw, 100)
  const preferred = ['file_path', 'path', 'command', 'description', 'query', 'pattern', 'url', 'subject', 'prompt']
  const picked = []
  for (const key of preferred) {
    const value = parsed[key]
    if (typeof value === 'string' && value.trim()) picked.push(oneLine(value, 90))
    if (picked.length >= 2) break
  }
  if (picked.length) return picked.join(' · ')
  for (const value of Object.values(parsed)) {
    if (typeof value === 'string' && value.trim()) return oneLine(value, 90)
  }
  return ''
}

/** 解析讲解员的三行回复；解析不出就整段兜底。 */
function parseCard(text) {
  const card = { title: '', doing: '', result: '' }
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const matched = line.match(/^\s*(?:[*#>\-—•]+\s*)?(?:\d+[.、)]\s*)?(标题|在做什么|做什么|这一步在做什么|结果|结论)\s*[:：]?\s*(.+)$/)
    if (!matched) continue
    const label = matched[1]
    const value = matched[2].replace(/\*\*/g, '').replace(/^[「『"“']+|[」』"”']+$/g, '').trim()
    if (label === '标题') card.title = oneLine(value, 40)
    else if (label === '结果' || label === '结论') card.result = oneLine(value, 200)
    else if (!card.doing) card.doing = oneLine(value, 200)
  }
  if (!card.title && !card.doing && !card.result) {
    const whole = oneLine(text, 220)
    card.title = '这一步的情况'
    card.doing = whole || '模型这次没给出内容'
  }
  if (!card.title) card.title = '这一步的情况'
  return card
}

// ── 状态 ──────────────────────────────────────────────────────────────────────

/** settings 落在 profile 目录，重启后仍在。 */
function settingsFile() {
  const dir =
    process.env.DSH_PROFILE_DIR ??
    process.env.DSH_HOME ??
    join(homedir(), '.dsh', 'profiles', 'desktop')
  return join(dir, 'process-lens.json')
}

export function apply(ctx) {
  const settings = { ...DEFAULTS }
  /** sessionId -> { id, turns: Map<number, Turn>, order } */
  const sessions = new Map()
  /** sessionId -> Map<messageId, turn> */
  const messageTurns = new Map()
  /** `${session}:${turn}` -> Set<{ send, close }> */
  const subscribers = new Map()
  /** 正在讲解的 `${session}:${turn}:${step}` */
  const inflight = new Set()
  /** 待讲解队列 */
  const queue = []
  // 暂停排队：不再从队列里取新任务，已经在跑的照旧跑完
  let queuePaused = false
  let running = 0
  /** 正在跑的 job 的 controller：优先任务插队时用它把非优先的那个让出来 */
  const jobAborts = new Map()
  /** 正在回放会话历史时为 true：只记账，不触发讲解，避免补账时批量调模型 */
  let replaying = false
  let saveTimer = null
  let disposed = false

  const log = (message) => {
    try {
      ctx.logger?.warn?.(`${PLUGIN}: ${message}`)
    } catch {}
  }

  // ── 设置持久化 ──────────────────────────────────────────────────────────────

  // 同步读：异步读会在启动后几百毫秒才合并回来，把用户刚拨的开关又盖回旧值
  // 存档若被编辑器加上 UTF-8 BOM，JSON.parse 会抛错并被下面吞掉 —— 表现就是「设置全不生效」，
  // 所以读取前先剥掉 BOM（0.10.4）。
  try {
    const raw = readFileSync(settingsFile(), 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    for (const key of Object.keys(DEFAULTS)) {
      if (parsed?.[key] !== undefined) settings[key] = parsed[key]
    }
    // 顺手把 BOM 洗掉，省得下次又被同一个问题咬
    if (raw.charCodeAt(0) === 0xfeff) saveSettingsSoon()
  } catch {}

  // ── 风格与提示词 ────────────────────────────────────────────────────────────

  function promptList() {
    if (!Array.isArray(settings.prompts)) return []
    // 存档是纯文本文件，可能被手改坏：id 撑不住的直接丢，名字/正文一律补成字符串，
    // 不然界面上会出现 undefined 字、undefined 这种脏东西
    return settings.prompts
      .filter((item) => item && item.id)
      .map((item) => ({
        ...item,
        id: String(item.id),
        name: String(item.name ?? '').trim() || '没起名字的提示词',
        text: String(item.text ?? ''),
      }))
  }

  function activeCustom() {
    const id = String(settings.activePrompt ?? '')
    if (!id) return null
    return promptList().find((item) => item.id === id) ?? null
  }

  function currentStyle() {
    return STYLE_PRESETS[settings.style] ?? STYLE_PRESETS.plain
  }

  /** 真正发给模型的 system：选了自己存的提示词就用它，否则用内置风格。 */
  function systemPromptNow() {
    const custom = activeCustom()
    const persona = custom?.text?.trim() ? custom.text.trim() : currentStyle().persona
    return `${persona}\n\n${OUTPUT_RULES}`
  }

  /** 某一份预设（只对这一次讲生效，不改存档）：'s::<内置风格>' / 'p::<存档id>' / 空 = 用当前设置 */
  function personaOf(preset) {
    const raw = String(preset ?? '')
    if (!raw) return null
    if (raw.startsWith('p::')) {
      const hit = promptList().find((item) => item.id === raw.slice(3))
      if (hit?.text?.trim()) return { name: hit.name || '我的提示词', persona: hit.text.trim() }
      return null
    }
    if (raw.startsWith('s::')) {
      const preset = STYLE_PRESETS[raw.slice(3)]
      if (preset) return { name: preset.name, persona: preset.persona }
    }
    return null
  }

  /** 「重新讲一遍」用：这一份预设只对这一次生效，不覆盖设置里的风格。 */
  function systemPromptWith(preset) {
    const picked = personaOf(preset)
    if (!picked) return systemPromptNow()
    return `${picked.persona}\n\n${OUTPUT_RULES}`
  }

  function styleView() {
    const custom = activeCustom()
    const preset = currentStyle()
    return {
      style: STYLE_PRESETS[settings.style] ? settings.style : 'plain',
      styleName: custom ? custom.name : preset.name,
      styleHint: custom ? '你自己存的那份' : preset.hint,
      activePrompt: custom?.id ?? '',
      activePromptName: custom?.name ?? '',
      custom: custom ? { id: custom.id, name: custom.name, text: custom.text } : null,
    }
  }

  function stylesView() {
    return STYLE_IDS.map((id) => ({ id, name: STYLE_PRESETS[id].name, hint: STYLE_PRESETS[id].hint }))
  }

  /** 省 token 模式用：把一步压成一句话。 */
  function briefOfStep(step) {
    const last = step.tools.at(-1)
    if (!last) return step.card?.title ? `${step.card.title}·自己在想` : '自己在想'
    const state = last.state === 'error' ? '失败' : last.state === 'running' ? '进行中' : '成功'
    const title = step.card?.title ? `${step.card.title}·` : ''
    return `${title}${toolLabel(last.name)}（${state}）`
  }

  /** 一条步骤记录大概占多少字节：只数真正存下来的文本，别为了显示去序列化整棵树 */
  function roughBytes(entry) {
    let chars = 0
    chars += String(entry.reasoning ?? '').length
    chars += String(entry.answer ?? '').length
    chars += String(entry.draft ?? '').length
    for (const tool of entry.tools ?? []) {
      chars += String(tool.detail ?? '').length
      chars += String(tool.result ?? '').length
      chars += String(tool.error ?? '').length
      chars += String(tool.args ?? '').length
    }
    if (entry.card) {
      chars += String(entry.card.title ?? '').length
      chars += String(entry.card.doing ?? '').length
      chars += String(entry.card.result ?? '').length
    }
    // UTF-8 中文 3 字节、英文 1 字节，按 2 折中估
    return chars * 2
  }

  function bucketUsage(bucket) {
    let turns = 0
    let steps = 0
    let bytes = 0
    let lastAt = 0
    for (const record of bucket.turns.values()) {
      turns += 1
      lastAt = Math.max(lastAt, Number(record.endedAt) || Number(record.startedAt) || 0)
      for (const entry of record.steps.values()) {
        steps += 1
        bytes += roughBytes(entry)
      }
    }
    return { turns, steps, bytes, lastAt }
  }

  async function storageReport() {
    const file = settingsFile()
    let bytes = 0
    let exists = true
    try {
      bytes = (await stat(file)).size
    } catch {
      exists = false
      bytes = 0
    }
    const prompts = promptList().map((item) => ({
      id: item.id,
      name: String(item.name ?? ''),
      chars: String(item.text ?? '').length,
    }))
    let turns = 0
    let steps = 0
    let memoryBytes = 0
    const held = []
    for (const [id, bucket] of sessions) {
      const one = bucketUsage(bucket)
      turns += one.turns
      steps += one.steps
      memoryBytes += one.bytes
      held.push({ session: id, short: id.slice(0, 8), turns: one.turns, steps: one.steps, bytes: one.bytes, lastAt: one.lastAt })
    }
    held.sort((a, b) => b.lastAt - a.lastAt)
    return {
      file,
      exists,
      bytes,
      prompts,
      promptBytes: prompts.reduce((sum, item) => sum + item.chars * 2, 0),
      sessions: held,
      memory: { sessions: sessions.size, turns, steps, bytes: memoryBytes },
      jobs: { running, queued: queue.length, inflight: inflight.size },
    }
  }

  function saveSettingsSoon() {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      void (async () => {
        try {
          const file = settingsFile()
          await mkdir(dirname(file), { recursive: true })
          await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
        } catch (error) {
          log(`保存设置失败：${error?.message ?? error}`)
        }
      })()
    }, 300)
  }

  // ── 记账 ────────────────────────────────────────────────────────────────────

  function sessionBucket(sessionId) {
    const key = String(sessionId)
    let bucket = sessions.get(key)
    if (bucket) return bucket
    bucket = { id: key, turns: new Map() }
    sessions.set(key, bucket)
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next()
      if (oldest.done) break
      if (oldest.value === key) break
      sessions.delete(oldest.value)
      messageTurns.delete(oldest.value)
    }
    return bucket
  }

  function turnRecord(sessionId, turn) {
    const bucket = sessionBucket(sessionId)
    let record = bucket.turns.get(turn)
    if (record) return record
    record = {
      turn,
      status: 'running',
      reason: null,
      request: '',
      startedAt: Date.now(),
      endedAt: null,
      steps: new Map(),
    }
    bucket.turns.set(turn, record)
    while (bucket.turns.size > MAX_TURNS) {
      const oldest = bucket.turns.keys().next()
      if (oldest.done || oldest.value === turn) break
      bucket.turns.delete(oldest.value)
    }
    return record
  }

  function stepRecord(sessionId, turn, step) {
    const record = turnRecord(sessionId, turn)
    let entry = record.steps.get(step)
    if (entry) return entry
    entry = {
      step,
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      reasoning: '',
      answer: '',
      tools: [],
      card: null,
      explain: 'idle',
      error: null,
    }
    record.steps.set(step, entry)
    // 兜底：真跑飞的活儿也不能无限记下去，超了就从最早那步开始扔（正在跑的不动）
    while (record.steps.size > MAX_STEPS) {
      const oldest = record.steps.keys().next()
      if (oldest.done || oldest.value === step) break
      record.steps.delete(oldest.value)
    }
    return entry
  }

  function rememberMessage(sessionId, messageId, turn) {
    if (!messageId) return
    const key = String(sessionId)
    let index = messageTurns.get(key)
    if (!index) {
      index = new Map()
      messageTurns.set(key, index)
    }
    index.set(String(messageId), turn)
    if (index.size > 2000) {
      const oldest = index.keys().next()
      if (!oldest.done) index.delete(oldest.value)
    }
  }

  // ── 卡片投影 ────────────────────────────────────────────────────────────────

  function toolsView(step) {
    return step.tools.slice(-MAX_TOOLS).map((tool) => ({
      name: tool.name,
      label: toolLabel(tool.name),
      detail: tool.detail,
      state: tool.state,
      error: tool.error,
    }))
  }

  function cardOf(turn, step) {
    const settled = step.status !== 'running'
    const duration = (step.endedAt ?? Date.now()) - step.startedAt
    return {
      step: step.step,
      status: settled ? step.status : 'running',
      title: step.card?.title ?? (settled ? `第 ${step.step} 步` : `第 ${step.step} 步 · 正在做`),
      doing: step.card?.doing ?? '',
      result: step.card?.result ?? '',
      explain: step.explain,
      explainError: step.error,
      /** 省 token++ 合并：这一步并进了第几号卡的总结 */
      batchTo: step.batchTo ?? null,
      /** 这一张卡是第几号到第几号的合并总结 */
      batchRange: step.batchRange ?? null,
      /** 并进去的那份总结叫什么（点开并进的那步也能直接看到） */
      batchGist: step.batchSummary ?? '',
      /** 重新讲一遍进行中：旧的三行还留着，只是按钮显示「重讲中…」 */
      replaying: step.replaying === true,
      /** 这次是用哪份预设讲的（空 = 设置里的那个） */
      presetName: step.presetName ?? '',
      /** 上一次讲解实际发出去多少字（省 token 模式下能直接看出效果） */
      chars: Number(step.promptChars) || 0,
      /** 这一步的三行是本机按工具记录写的，没有花模型调用 */
      local: step.card?.local === true,
      tools: toolsView(step),
      // 原文：不花 token 也能看的东西
      raw: {
        thinking: step.reasoning ? clip(step.reasoning, FULL_CHARS) : '',
        answer: step.answer ? clip(step.answer, FULL_CHARS) : '',
        actions: step.tools.slice(-MAX_TOOLS).map((tool) => ({
          name: tool.name,
          label: toolLabel(tool.name),
          detail: tool.detail ? clip(tool.detail, 2000) : '',
          args: tool.args ? clip(tool.args, FULL_CHARS) : '',
          state: tool.state,
          output: tool.state === 'error' ? clip(tool.error || '出错了', 600) : clip(tool.result || '', FULL_CHARS),
        })),
      },
      durationMs: Math.max(0, duration),
      /** 生成中已经吐出来的字（流式），不是生成中就空 */
      draft: step.draft ? clip(step.draft, 4000) : '',
      /** 排队位置：1 = 下一个就跑；不在队列里是 0 */
      queuePos: Number(step.queuePos) || 0,
      waiting: !settled,
      at: step.startedAt,
    }
  }

  function snapshotOf(sessionId, turn) {
    const bucket = sessions.get(String(sessionId))
    const record = bucket?.turns.get(turn)
    if (!record) {
      return {
        session: String(sessionId),
        turn,
        status: 'unknown',
        reason: null,
        request: '',
        steps: [],
        settings: publicSettings(),
      }
    }
    const steps = [...record.steps.values()].sort((a, b) => a.step - b.step).map((step) => cardOf(record, step))
    return {
      session: String(sessionId),
      turn,
      status: record.status,
      reason: record.reason,
      request: record.request,
      steps,
      // 排队管理要用的东西：暂停没暂停 + 还在排的步骤
      queue: queueView(sessionId),
      settings: publicSettings(),
    }
  }

  /** 外观取值只认三档，别的都当跟随宿主 */
  function themeOf(value) {
    return value === 'light' || value === 'dark' ? value : 'auto'
  }

  function publicSettings() {
    return {
      provider: settings.provider,
      model: settings.model,
      autoOpen: settings.autoOpen === true,
      maxTokens: settings.maxTokens,
      recent: settings.recent,
      autoSummarize: settings.autoSummarize === true,
      autoSummarizeCount: settings.autoSummarizeCount,
      backfill: settings.backfill === true,
      liveExplain: settings.liveExplain === true,
      batchEvery: Math.min(50, Math.max(0, Math.round(Number(settings.batchEvery) || 0))),
      batchBackground: settings.batchBackground === true,
      ...styleView(),
      styles: stylesView(),
      prompts: promptList(),
      compact: settings.compact === true,
      skipTools: settings.skipTools !== false,
      theme: themeOf(settings.theme),
      thinking: settings.thinking === true,
      allSteps: settings.allSteps === true,
    }
  }

  // ── 推送 ────────────────────────────────────────────────────────────────────

  function keyOf(sessionId, turn) {
    return `${String(sessionId)}:${turn}`
  }

  function broadcast(sessionId, turn, event, data) {
    const set = subscribers.get(keyOf(sessionId, turn))
    if (!set || set.size === 0) return
    for (const client of [...set]) {
      try {
        client.send(event, data)
      } catch {}
    }
  }

  /** 某个会话的记录被清掉：只通知这个会话开着的面板 */
  function tellGone(sessionId) {
    const prefix = `${String(sessionId)}:`
    for (const one of subscribers.keys()) {
      if (!one.startsWith(prefix)) continue
      for (const client of [...(subscribers.get(one) ?? [])]) {
        try {
          client.send('gone', {})
        } catch {}
      }
    }
  }

  function pushCard(sessionId, turn, step) {
    const record = sessions.get(String(sessionId))?.turns.get(turn)
    if (!record) return
    const entry = record.steps.get(step)
    if (!entry) return
    entry.queuePos = queuePositionOf(sessionId, turn, step)
    broadcast(sessionId, turn, 'card', cardOf(record, entry))
  }

  function pushTurn(sessionId, turn) {
    const record = sessions.get(String(sessionId))?.turns.get(turn)
    if (!record) return
    broadcast(sessionId, turn, 'turn', {
      turn,
      status: record.status,
      reason: record.reason,
      request: record.request,
    })
  }

  // ── 讲解 ────────────────────────────────────────────────────────────────────

  /** 讲解用哪条模型路由：自选优先，其次会话模型，其次请求头，最后全局默认。 */
  function resolveRoute(sessionId) {
    if (settings.provider && settings.model) return { provider: settings.provider, model: settings.model }
    const agents = ctx.get('agents')
    const options = agents?.get?.(sessionId)?.options
    if (options?.provider && options?.model) return { provider: options.provider, model: options.model }
    const session = ctx.get('sessions')?.get?.(sessionId)
    const events = session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const config = events[index]?.data?.header?.config ?? events[index]?.data?.config
      if (config?.provider && config?.model) return { provider: config.provider, model: config.model }
    }
    const fallback = ctx.get('agentDefaultModel')?.currentSelection?.()
    if (fallback?.provider && fallback?.model) return { provider: fallback.provider, model: fallback.model }
    return null
  }

  /**
   * 思考关着：挑最低一档（有 none/off/minimal 就用它，等于尽量不思考）。
   * 思考开着：返回 undefined = 不传档位，让模型用自己默认的那一档。
   * 挑不出来也不传，交给模型默认。
   */
  async function lowestEffort(llm, route) {
    if (settings.thinking === true) return undefined
    try {
      const info = await llm.resolveModelInfo(route.provider, route.model)
      const efforts = info?.reasoning?.efforts
      if (!Array.isArray(efforts) || efforts.length === 0) return undefined
      const rank = (id) => {
        const text = String(id ?? '').toLowerCase()
        if (/none|off|minimal/.test(text)) return 0
        if (/low/.test(text)) return 1
        if (/medium|med/.test(text)) return 2
        if (/high/.test(text)) return 3
        return 4
      }
      let best = efforts[0]
      for (const effort of efforts) if (rank(effort?.id) < rank(best?.id)) best = effort
      return best?.id
    } catch {
      return undefined
    }
  }

  async function callOnce(route, prompt, system, onDelta, onStart) {
    const llm = ctx.get('llm')
    if (!llm?.stream) throw new Error('讲解服务不可用')
    const controller = new AbortController()
    if (typeof onStart === 'function') onStart(controller)
    const timer = setTimeout(() => controller.abort(), JOB_TIMEOUT_MS)
    const effort = await lowestEffort(llm, route)
    let text = ''
    try {
      const options = {
        provider: route.provider,
        model: route.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        system: system ?? systemPromptNow(),
        // 开着思考时预算要留够，不然还没开始写就被截断
        maxTokens:
          settings.thinking === true
            ? Math.max(2400, Number(settings.maxTokens) || DEFAULTS.maxTokens)
            : Number(settings.maxTokens) || DEFAULTS.maxTokens,
        temperature: 0.3,
        signal: controller.signal,
      }
      if (effort !== undefined) options.reasoningEffort = effort
      for await (const chunk of llm.stream(options)) {
        if (chunk?.type === 'text-delta') {
          text += chunk.text
          if (typeof onDelta === 'function') {
            try {
              onDelta(text)
            } catch {}
          }
        } else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
          throw new Error(chunk.reason.failure?.message ?? '模型调用失败')
        }
      }
    } finally {
      clearTimeout(timer)
    }
    return text.trim()
  }

  /**
   * 花 token 的唯一入口：用户明确点了「讲这步」或「全部讲一遍」。
   * 打开抽屉、连上推送、轮次跑完，统统不算 —— 光看不点，一分钱不花。
   */
  /**
   * 完整版：能给多少给多少。老会话、复杂步骤用这一版讲得最细。
   */
  function buildPromptFull(record, step) {
    const lines = []
    if (record.request) lines.push(`用户提的诉求：${clip(record.request, REQUEST_CHARS)}`)
    lines.push(`这是这一轮里的第 ${step.step} 步。`)
    if (step.reasoning) lines.push(`助手在这一步的内部思考（节选）：${clip(step.reasoning, REASONING_CHARS)}`)
    if (step.answer) lines.push(`助手在这一步写下的话（节选）：${clip(step.answer, ANSWER_CHARS)}`)
    if (step.tools.length === 0) {
      lines.push('这一步没有调用任何工具，只是模型自己在想/在写。')
    } else {
      lines.push('这一步调用过的操作：')
      for (const tool of step.tools.slice(-MAX_TOOLS)) {
        const detail = tool.detail ? `（${tool.detail}）` : ''
        const outcome =
          tool.state === 'error'
            ? `失败：${clip(tool.error || '出错了', RESULT_CHARS)}`
            : tool.state === 'running'
              ? '还在进行'
              : `返回：${oneLine(tool.result, RESULT_CHARS) || '没有内容'}`
        lines.push(`- ${toolLabel(tool.name)}${detail} → ${outcome}`)
      }
    }
    lines.push('')
    lines.push('请按三行格式讲给用户听。')
    return lines.join('\n')
  }

  /** 结论味儿的句子，抽句时优先留这些。 */
  const CONCLUSION_HINT =
    /(所以|因此|结论|问题是|原因|改为|综上|总之|意味着|因为|根因|修复|because|therefore|conclusion|root cause|fix)/i

  /**
   * 从工具参数里挑最能说明「它到底做了什么」的那一个键。
   * 参数原样留着最占地方，挑一个键就够读者理解这一步。
   */
  function keyParamOf(tool) {
    let parsed = null
    try {
      parsed = JSON.parse(tool.args || '{}')
    } catch {
      parsed = null
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const key of ['file_path', 'path', 'pattern', 'url', 'query', 'command', 'cmd', 'target', 'name']) {
        const value = parsed[key]
        if (typeof value === 'string' && value.trim()) return `${key}=${oneLine(value, 110)}`
      }
      const first = Object.entries(parsed).find(([, value]) => typeof value === 'string' && value.trim())
      if (first) return `${first[0]}=${oneLine(first[1], 110)}`
    }
    return tool.detail ? oneLine(tool.detail, 110) : ''
  }

  /**
   * 从一大段输出里挑「有信息」的行：报错、数字、结论、开头结尾。日志样板行直接丢。
   */
  function interestingLines(value, limit) {
    const lines = String(value ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !/^[\s·•\-—*]+$/.test(line))
    if (lines.length === 0) return []
    if (lines.length <= limit) return lines.map((line) => clip(line, 200))
    const scored = lines.map((line, index) => {
      let score = 0
      if (/(error|failed|失败|错误|denied|ENOENT|EACCES|exception|throw)/i.test(line)) score += 5
      if (/\d/.test(line)) score += 2
      if (/(done|成功|完成|找到|matches?|total|已改)/i.test(line)) score += 3
      if (index === 0) score += 4
      if (index === lines.length - 1) score += 3
      if (line.length > 500) score -= 3
      // 样板行：光是「有数字」不该压过真正的结论行
      if (/^\[(info|debug|trace|verbose)\]/i.test(line)) score -= 2
      if (/\(pass \d+\)|resolved in|compiling|hmr update/i.test(line)) score -= 2
      return { line, index, score }
    })
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .sort((a, b) => a.index - b.index)
      .map((item) => clip(item.line, 200))
  }

  /**
   * 抽句：优先留带结论/原因味的句子，不够再拿首句补。比硬截断省，也不容易把「为什么」丢掉。
   */
  function pickSentences(value, limit) {
    const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
    if (!flat) return ''
    // 只在真正的句末断句：中文标点一律算，英文标点必须后面跟空白/结尾，
    // 否则 profile.id、v1.2.3、e.g. 这类都会被劈成两半，读起来像话说到一半。
    const parts = flat
      .split(/(?<=[。！？；])|(?<=[.!?;])(?=\s)/)
      .map((part) => part.trim())
      .filter(Boolean)
    if (parts.length <= limit) return clip(parts.join(''), 240)
    const picked = []
    for (const part of parts) {
      if (!CONCLUSION_HINT.test(part)) continue
      picked.push(part)
      if (picked.length >= limit) break
    }
    if (picked.length === 0) picked.push(parts[0])
    return clip(picked.slice(0, limit).join(''), 240)
  }

  /**
   * 实体折叠：同一个长路径/URL/文件名出现 ≥2 次就换成 #1 #2，图例只写一次。
   * 这是「不丢信息又能省很多」的关键——重复的长串几乎全是路径。
   */
  function foldEntities(body) {
    const pattern = /[A-Za-z]:[\\/][^\s"'`）)]{6,}|https?:\/\/[^\s"'`）)]{6,}|[\w./-]{14,}\.(?:js|mjs|ts|tsx|json|md|py|go|rs|css|html|yml|yaml)/g
    const counts = new Map()
    for (const match of body.match(pattern) ?? []) counts.set(match, (counts.get(match) ?? 0) + 1)
    const foldable = [...counts.entries()]
      .filter(([, times]) => times >= 2)
      .sort((a, b) => b[0].length * b[1] - a[0].length * a[1])
      .slice(0, 12)
    if (foldable.length === 0) return { text: body, legend: '' }
    let folded = body
    const legend = []
    foldable.forEach(([value], index) => {
      folded = folded.split(value).join(`#${index + 1}`)
      legend.push(`#${index + 1}=${value}`)
    })
    return { text: folded, legend: legend.join('  ') }
  }

  /**
   * 精炼版：最近 N 步各压成一行骨架（做了什么 → 结果要点），只给当前这步补「它在想 / 它在说」，
   * 最后把长路径折成 #编号并附图例。全程本地规则，不调模型，不花额度也不会瞎编。
   */
  function buildPromptCompact(record, step) {
    const keep = Math.min(50, Math.max(1, Math.round(Number(settings.compactCount) || 5)))
    const recent = [...record.steps.values()].slice(-keep)
    const rows = recent.map((item) => {
      const action = item.tools.at(-1)
      const extra = item.tools.length > 1 ? `（共 ${item.tools.length} 次）` : ''
      const param = action ? keyParamOf(action) : ''
      const head = action ? `${toolLabel(action.name)}${param ? `：${param}` : ''}${extra}` : '没调工具'
      let outcome
      if (!action) outcome = '只在自己想/写'
      else if (action.state === 'error') outcome = `失败 ${interestingLines(action.error || '', 2).join(' / ') || '出错了'}`
      else if (action.state === 'running') outcome = '还在跑'
      else outcome = interestingLines(action.result || '', 2).join(' / ') || '没有输出'
      return {
        index: item.step,
        current: item.step === step.step,
        head,
        outcome,
        think: item.reasoning ? pickSentences(item.reasoning, 1) : '',
        say: item.answer ? pickSentences(item.answer, 1) : '',
      }
    })
    // 连着几步干同一件事，只写一行（最常见的浪费）
    const foldedRows = []
    for (const row of rows) {
      const prev = foldedRows.at(-1)
      if (prev && !row.current && !prev.current && prev.head === row.head && prev.outcome === row.outcome) {
        prev.repeat += 1
        prev.lastIndex = row.index
        continue
      }
      foldedRows.push({ ...row, repeat: 1, lastIndex: row.index })
    }
    const bodyLines = []
    for (const row of foldedRows) {
      const range =
        row.repeat > 1 ? `第${row.index}~${row.lastIndex}步（同样的事做了 ${row.repeat} 次）` : `第${row.index}步`
      const mark = row.current ? '★' : ''
      bodyLines.push(`- ${range}${mark} ${row.head} → ${row.outcome || '没有输出'}`)
      if (row.current) {
        if (row.think) bodyLines.push(`  它在想：${row.think}`)
        if (row.say) bodyLines.push(`  它在说：${row.say}`)
      }
    }
    const folded = foldEntities(bodyLines.join('\n'))
    const lines = []
    if (record.request) lines.push(`用户要的：${oneLine(record.request, 100)}`)
    lines.push(
      `这是这一轮的第 ${step.step} 步。省 token 模式：最近 ${foldedRows.length} 步已精炼成骨架，` +
        '长路径/地址折成 #编号（图例在最后），关键参数、报错、结果要点都在。',
    )
    lines.push(folded.text)
    if (folded.legend) lines.push(`图例：${folded.legend}`)
    lines.push('只看要点，缺的信息就说「看不到」，别猜。按三行格式讲给用户听。')
    return lines.join('\n')
  }

  /**
   * 真正发出去的那一份。
   * 省 token 不是无条件压缩：内容本来就短时，压缩版为了带上「最近 N 步概要」反而更长，
   * 所以两边都算，只有真的更短才用压缩版——保证开了省 token 绝不会更费。
   */
  function buildPrompt(record, step) {
    const full = buildPromptFull(record, step)
    if (settings.compact !== true) return full
    const compact = buildPromptCompact(record, step)
    return compact.length < full.length ? compact : full
  }
  /** 这一步在队列里排第几（1 = 下一个就跑；0 = 没在排队） */
  function queuePositionOf(sessionId, turn, step) {
    const index = queue.findIndex(
      (job) => job.sessionId === String(sessionId) && job.turn === turn && job.step === step,
    )
    return index < 0 ? 0 : index + 1
  }

  /** 流式推送节流：生成中每 120ms 最多推一次，避免一屏几百个 SSE 帧 */
  function streamPusher(sessionId, turn, step) {
    let last = 0
    let timer = null
    const flush = () => {
      last = Date.now()
      pushCard(sessionId, turn, step)
    }
    return {
      push() {
        const now = Date.now()
        if (now - last >= 120) flush()
        else if (!timer) {
          timer = setTimeout(() => {
            timer = null
            flush()
          }, 120)
        }
      },
      stop() {
        if (timer) clearTimeout(timer)
        timer = null
      },
    }
  }

  /**
   * 工具步骤本地小结：只用本机已有的工具名/参数/成败，一次模型都不调。
   * 卡片还是那三行（标题 / 在做什么 / 结果），只是作者从模型换成了本机规则。
   */
  function localToolCard(entry) {
    const tools = entry.tools ?? []
    // 标题直接写工具名（ops_bash、read 就是它们自己的名字），
    // 不写「调用了工具」这种泛称：看的人想知道到底动了哪个工具。
    const names = []
    for (const tool of tools) {
      const name = oneLine(tool?.name ?? '', 40) || '工具'
      if (!names.includes(name)) names.push(name)
    }
    const times = tools.length > 1 ? `（共 ${tools.length} 次）` : ''
    const detail = tools
      .slice(0, 3)
      .map((tool) => {
        const param = keyParamOf(tool)
        return `${toolLabel(tool.name)}${param ? `：${param}` : ''}`
      })
      .join('、')
    const more = tools.length > 3 ? ` 等 ${tools.length} 次` : ''
    const bad = tools.filter((tool) => tool.state === 'error')
    const running = tools.filter((tool) => tool.state === 'running')
    let result = `都成功了${times}`
    if (running.length > 0) result = `还有 ${running.length} 个在跑`
    else if (bad.length > 0) {
      const failed = bad
        .slice(0, 2)
        .map((tool) => oneLine(tool?.name ?? '', 40) || toolLabel(tool.name))
        .join('、')
      result = `${tools.length - bad.length} 个成功，${bad.length} 个失败：${failed}`
    }
    const title = names.slice(0, 2).join('、') || '工具'
    return {
      title: `${title}${tools.length > 1 ? `（共 ${tools.length} 次）` : ''}`,
      doing: `${detail}${more}`,
      result,
      local: true,
    }
  }

  /**
   * 工具步骤不找模型：这一步只是调了工具，界面上本来就写着调用了什么，
   * 再让模型复述一遍等于白花一次调用。状态记 skipped；想细看，点那一步照样能讲。
   */
  function skipToolStep(sessionId, turn, step, entry) {
    if (!entry || !(entry.tools?.length > 0)) return false
    entry.card = localToolCard(entry)
    entry.explain = 'skipped'
    entry.error = null
    entry.promptChars = 0
    pushCard(sessionId, turn, step)
    return true
  }

  function enqueue(sessionId, turn, step, force, again, preset, priority, manual) {
    if (replaying) return
    const record = sessions.get(String(sessionId))?.turns.get(turn)
    const entry = record?.steps.get(step)
    if (!entry) return
    const redo = again === true
    // 工具步骤不找模型：界面上本来就写着调用了什么工具，模型只会照着复述一遍。
    // 手动点某一步（manual）例外 —— 那是你明确要看这一步。
    if (
      redo !== true &&
      manual !== true &&
      settings.skipTools !== false &&
      entry.tools?.length > 0 &&
      entry.explain !== 'done'
    ) {
      skipToolStep(sessionId, turn, step, entry)
      return
    }
    // 重新讲一遍：讲过的也能再排，旧的三行先留着，等新的到了再换
    if (!redo && (entry.explain === 'done' || entry.explain === 'running')) return
    if (!redo && force !== true) {
      if (entry.explain !== 'idle') {
        entry.explain = 'idle'
        pushCard(sessionId, turn, step)
      }
      return
    }
    const key = `${String(sessionId)}:${turn}:${step}`
    if (inflight.has(key)) return
    const queuedAt = queue.findIndex((job) => job.key === key)
    if (queuedAt >= 0) {
      // 已经在排队：要求优先就把它挪到最前面；状态一律补回「排队中」
      // （handler 在调进来之前把这步重置成 idle 了，不补会停在 idle 不动）
      entry.explain = 'queued'
      entry.error = null
      if (priority === true && queuedAt > 0) {
        const [moved] = queue.splice(queuedAt, 1)
        moved.priority = true
        queue.unshift(moved)
        pushCard(sessionId, turn, step)
        void drain()
        return
      }
      pushCard(sessionId, turn, step)
      return
    }
    entry.explain = 'queued'
    if (redo) {
      entry.replaying = true
      entry.error = null
      entry.presetName = personaOf(preset)?.name ?? ''
    }
    pushCard(sessionId, turn, step)
    const job = {
      key,
      sessionId: String(sessionId),
      turn,
      step,
      preset: redo ? String(preset ?? '') : '',
      priority: priority === true,
      // 自动排上的（不是用户手动点的）：设置一关就能被撤掉
      auto: manual !== true && redo !== true,
    }
    if (job.priority) queue.unshift(job)
    else queue.push(job)
    void drain()
  }

  /** 每 N 步批量讲一次的那个 N；0/1 表示关 */
  function batchEveryOf() {
    return Math.min(50, Math.max(0, Math.round(Number(settings.batchEvery) || 0)))
  }

  /**
   * 现在允许自动讲吗？
   * 面板开着 → 看「开着时逐步生成」「打开时自动生成」；
   * 面板关着 → 只看「后台跑」。三个都关 = 一步都不自动发请求。
   */
  function autoAllowed() {
    if (viewers > 0) return settings.liveExplain === true || settings.autoSummarize === true
    return settings.batchBackground === true
  }

  /** 这个会话当前有几 step 正在调模型 */
  function countWorking(sessionId) {
    const prefix = String(sessionId) + ':'
    let total = 0
    for (const key of inflight.keys()) if (key.startsWith(prefix)) total += 1
    return total
  }

  /** 这个会话还有几步在排队 */
  function countPending(sessionId) {
    return queue.filter((job) => job.sessionId === String(sessionId) && !inflight.has(job.key)).length
  }

  /** 队列长什么样：给界面画「排队管理」用（只列还没开始跑的） */
  function queueView(sessionId) {
    const sid = String(sessionId)
    const items = []
    for (const job of queue) {
      if (job.sessionId !== sid || inflight.has(job.key)) continue
      const entry = sessions.get(job.sessionId)?.turns.get(job.turn)?.steps.get(job.step)
      items.push({
        key: job.key,
        step: job.step,
        turn: job.turn,
        title: oneLine(entry?.title ?? '', 60),
        priority: job.priority === true,
      })
    }
    return { paused: queuePaused, items }
  }

  function broadcastQueue(sessionId) {
    const sid = String(sessionId)
    for (const one of subscribers.keys()) {
      if (!one.startsWith(sid + ':')) continue
      for (const client of [...(subscribers.get(one) ?? [])]) {
        try {
          client.send('queue', queueView(sid))
        } catch {}
      }
    }
  }

  /** 撤掉一个任务：卡片退回「待生成」，批量就整批退回单步 */
  function rollbackJob(job, record) {
    const target = record?.steps.get(job.step)
    const rollback = (entry) => {
      if (!entry) return
      if (job.skippedLocal === true) {
        // 开关拨到「工具步骤不找模型」：不是失败，也不是退回待生成，而是就地写成本机直说
        skipToolStep(job.sessionId, job.turn, entry.step, entry)
        return
      }
      entry.explain = 'idle'
      entry.error = null
      entry.draft = ''
      entry.queuePos = 0
      entry.batchTo = null
      entry.batchSummary = null
      entry.batchRange = null
      pushCard(job.sessionId, job.turn, entry.step)
    }
    if (job.kind === 'batch' && record) {
      // 这一批作废：挪回去的游标要退回来，后面再攒够 N 步还能重新合一次
      record.batchedTo = Math.max(0, Number(job.from) - 1)
      for (const entry of record.steps.values()) {
        if (entry.step === job.step || entry.batchTo === job.step) rollback(entry)
      }
      return
    }
    rollback(target)
  }

  /** 开关一关就立刻生效：把自动排上、还没开跑的任务撤掉，别接着花额度 */
  function dropAutoJobs(reason) {
    let dropped = 0
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      const job = queue[index]
      if (job.auto !== true) continue
      queue.splice(index, 1)
      dropped += 1
      rollbackJob(job, sessions.get(job.sessionId)?.turns.get(job.turn))
    }
    if (dropped > 0) log(`自动讲解已停（${reason}），撤掉 ${dropped} 个排队任务`)
    return dropped
  }

  /** 正在写的那些也停手：取消勾选不是只撤排队，跑到一半的也不该继续烧额度 */
  function cancelAutoJobs(reason) {
    let cancelled = 0
    for (const [, item] of jobAborts) {
      const job = item?.job
      if (!job || job.auto !== true) continue
      job.cancelled = true
      cancelled += 1
      try {
        item.controller?.abort?.()
      } catch {}
    }
    if (cancelled > 0) log(`自动讲解已停（${reason}），中断 ${cancelled} 个正在写的`)
    return cancelled
  }

  /** 一个任务要覆盖的那几步里，是不是每一步都带工具 —— 只有这种才归「工具步骤」 */
  function jobToolSteps(job) {
    const record = sessions.get(job.sessionId)?.turns.get(job.turn)
    const steps = []
    if (job.kind === 'batch') {
      const from = Number(job.from) || job.step
      const to = Number(job.to) || job.step
      for (let step = from; step <= to; step += 1) steps.push(step)
    } else steps.push(job.step)
    const entries = steps.map((step) => record?.steps.get(step)).filter(Boolean)
    if (entries.length === 0) return { record, entries: [] }
    if (!entries.every((entry) => entry.tools?.length > 0)) return { record, entries: [] }
    return { record, entries }
  }

  /**
   * 「工具步骤不找模型」由关拨到开时的即时生效：
   * 排队中就撤掉并当场写成「本机直说」，正在写的直接掐掉 —— 不然拨完开关还会照旧烧一次额度。
   */
  function applySkipToolsNow(reason) {
    let touched = 0
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      const job = queue[index]
      if (job.manual === true || job.force === true || job.auto !== true) continue
      const { entries } = jobToolSteps(job)
      if (entries.length === 0) continue
      queue.splice(index, 1)
      for (const entry of entries) {
        if (entry.explain === 'done') continue
        if (skipToolStep(job.sessionId, job.turn, entry.step, entry)) touched += 1
      }
    }
    let cancelled = 0
    for (const [, item] of jobAborts) {
      const job = item?.job
      if (!job || job.manual === true || job.force === true || job.auto !== true) continue
      if (jobToolSteps(job).entries.length === 0) continue
      job.skippedLocal = true
      job.cancelled = true
      cancelled += 1
      try {
        item.controller?.abort?.()
      } catch {}
      for (const entry of jobToolSteps(job).entries) {
        if (entry.explain === 'done') continue
        if (skipToolStep(job.sessionId, job.turn, entry.step, entry)) touched += 1
      }
    }
    if (touched > 0 || cancelled > 0)
      log(`工具步骤改成本机直说（${reason}）：跳过 ${touched} 步，中断 ${cancelled} 个正在写的`)
    return touched
  }

  /**
   * 省 token++：每隔 N 步只调一次模型，一次把这 N 步一起总结。
   * 省下来的不是提示词长度，而是「调用次数」——10 步只花 2 次模型调用。
   * 返回 true 表示这一批已经排进队列。
   */
  function maybeBatch(sessionId, turn, upto) {
    if (replaying || disposed) return false
    const every = batchEveryOf()
    if (every < 2) return false
    // 自动讲的总闸：面板开着要自己开过「开着时逐步生成 / 打开时自动生成」，
    // 面板关着要有「后台跑」。三个都关 → 一步都不自动发请求。
    if (!autoAllowed()) return false
    const record = sessions.get(String(sessionId))?.turns.get(turn)
    if (!record) return false
    const done = [...record.steps.values()]
      .filter((entry) => entry.status === 'done')
      .sort((a, b) => a.step - b.step)
    if (done.length < 1) return false
    // 一轮结束时（upto 没传）把剩下的顺手讲掉；平时必须攒够 N 步才动
    const flush = upto === undefined || upto === null
    const from = Math.max(1, (Number(record.batchedTo) || 0) + 1)
    const lastStep = done[done.length - 1].step
    const last = Number.isFinite(Number(upto)) ? Math.min(Number(upto), lastStep) : lastStep
    // 工具步骤不找模型：批量总结也别把它们塞进去，本地写一句话就够了
    if (settings.skipTools !== false) {
      for (const entry of done) {
        if (entry.tools?.length > 0 && entry.explain !== 'done') skipToolStep(sessionId, turn, entry.step, entry)
      }
    }
    const list = done.filter(
      (entry) => entry.step >= from && entry.step <= last && !(settings.skipTools !== false && entry.tools?.length > 0),
    )
    if (list.length < (flush ? 1 : every)) return false
    const target = list[list.length - 1]
    if (target.explain === 'done' || target.explain === 'running' || target.explain === 'queued') return false
    const key = `${String(sessionId)}:${turn}:batch:${target.step}`
    if (inflight.has(key) || queue.some((job) => job.key === key)) return false
    record.batchedTo = target.step
    for (const entry of list.slice(0, -1)) {
      if (entry.explain === 'done' || entry.explain === 'running' || entry.explain === 'queued') continue
      entry.explain = 'batched'
      entry.batchTo = target.step
      pushCard(sessionId, turn, entry.step)
    }
    target.explain = 'queued'
    target.batchRange = [list[0].step, target.step]
    pushCard(sessionId, turn, target.step)
    queue.push({
      key,
      sessionId: String(sessionId),
      turn,
      step: target.step,
      kind: 'batch',
      from: list[0].step,
      to: target.step,
      // 批次一定是自动排上的：设置一关就整批撤掉
      auto: true,
    })
    void drain()
    return true
  }

  /**
   * 批量总结的正文：只写这一批的那几步，一步一行（做了什么 → 结果，加一句它在想/它在说）。
   * 不再掺「最近 N 步」——选 5 就真的只带这 5 步，这一批也只发一次请求。
   */
  function buildBatchBody(record, from, to) {
    const rows = []
    for (let index = from; index <= to; index += 1) {
      const item = record.steps.get(index)
      if (!item) continue
      const action = item.tools.at(-1)
      const extra = item.tools.length > 1 ? `（共 ${item.tools.length} 次）` : ''
      const param = action ? keyParamOf(action) : ''
      const head = action ? `${toolLabel(action.name)}${param ? `：${param}` : ''}${extra}` : '没调工具'
      let outcome
      if (!action) outcome = '只在自己想/写'
      else if (action.state === 'error') outcome = `失败 ${interestingLines(action.error || '', 2).join(' / ') || '出错了'}`
      else if (action.state === 'running') outcome = '还在跑'
      else outcome = interestingLines(action.result || '', 2).join(' / ') || '没有输出'
      rows.push(`- 第${item.step}步 ${head} → ${outcome}`)
      const think = item.reasoning ? pickSentences(item.reasoning, 1) : ''
      const say = item.answer ? pickSentences(item.answer, 1) : ''
      if (think) rows.push(`  它在想：${think}`)
      if (say) rows.push(`  它在说：${say}`)
    }
    const folded = foldEntities(rows.join('\n'))
    const lines = []
    if (record.request) lines.push(`用户要的：${oneLine(record.request, 100)}`)
    const count = Math.max(1, to - from + 1)
    lines.push(`这一批是第 ${from}~${to} 步，共 ${count} 步；长路径/地址折成 #编号，关键参数、报错、结果要点都在。`)
    lines.push(folded.text)
    if (folded.legend) lines.push(`图例：${folded.legend}`)
    return lines.join('\n')
  }

  /** 批量总结的提示词：这一批的 N 步合成一次请求，前 N-1 步不会再单独发 */
  function buildBatchPrompt(record, entry, from, to) {
    const count = Math.max(1, to - from + 1)
    return [
      `省 token：第 ${from}~${to} 步一共 ${count} 步合并成这一次请求，前 ${count - 1} 步不会再单独发给模型。`,
      buildBatchBody(record, from, to),
      '三行格式照旧，但讲的是这几步整体：第一行说这几步合起来在干什么；第二行说一起做的关键动作；第三行说合起来的结果。只看要点，缺的信息就说「看不到」，别猜。',
    ].join('\n')
  }

  /** 槽位占满了、队首又是优先任务：让出一个非优先的在跑任务（它会被放回队首重跑） */
  function makeRoomForPriority() {
    const head = queue[0]
    if (!head || head.priority !== true) return false
    if (running < MAX_PARALLEL) return false
    for (const [key, item] of jobAborts) {
      if (item.job.priority === true) continue
      item.job.preempted = true
      try {
        item.controller.abort()
      } catch {}
      log(`优先任务插队，先让出：${key}`)
      return true
    }
    return false
  }

  async function drain() {
    // 暂停时不发新任务：排着的原地不动，已经在跑的让它跑完
    if (queuePaused) {
      for (const sid of new Set(queue.map((job) => job.sessionId))) broadcastQueue(sid)
      return
    }
    makeRoomForPriority()
    while (!disposed && running < MAX_PARALLEL && queue.length > 0) {
      const job = queue.shift()
      if (!job || inflight.has(job.key)) continue
      inflight.add(job.key)
      running += 1
      void runJob(job).finally(() => {
        running -= 1
        inflight.delete(job.key)
        void drain()
      })
    }
    // 队列里剩下的这些排位变了，顺手把位置刷到界面上
    for (const job of queue.slice(0, 20)) pushCard(job.sessionId, job.turn, job.step)
    for (const sid of new Set(queue.map((job) => job.sessionId))) broadcastQueue(sid)
  }

  async function runJob(job) {
    const record = sessions.get(job.sessionId)?.turns.get(job.turn)
    const entry = record?.steps.get(job.step)
    if (!record || !entry) return
    entry.explain = 'running'
    entry.draft = ''
    entry.queuePos = 0
    job.preempted = false
    pushCard(job.sessionId, job.turn, job.step)
    const pusher = streamPusher(job.sessionId, job.turn, job.step)
    try {
      const route = resolveRoute(job.sessionId)
      if (!route) throw new Error('还没选好讲解模型，请在抽屉顶部挑一个')
      const promptText = job.kind === 'batch' ? buildBatchPrompt(record, entry, job.from, job.to) : buildPrompt(record, entry)
      entry.promptChars = promptText.length
      const text = await callOnce(
        route,
        promptText,
        systemPromptWith(job.preset),
        (partial) => {
          entry.draft = partial
          pusher.push()
        },
        (controller) => jobAborts.set(job.key, { controller, job }),
      )
      if (!text) throw new Error('模型这次没有返回内容')
      const card = parseCard(text)
      entry.card = card
      if (job.kind === 'batch') {
        entry.batchRange = [job.from, job.to]
        // 同一批的另外几步共用这份总结：点开也看得到标题，不用再花钱讲一遍
        for (const one of record.steps.values()) {
          if (one.batchTo !== job.step) continue
          one.batchSummary = card.title
          pushCard(job.sessionId, job.turn, one.step)
        }
      }
      entry.replaying = false
      entry.error = null
      entry.explain = 'done'
    } catch (error) {
      if (job.cancelled === true) {
        // 用户把开关关了：不算失败，卡片退回「待生成」，想看再点
        rollbackJob(job, record)
        return
      }
      if (job.preempted === true) {
        // 让位给优先任务：不算失败，回到队首等下一轮
        entry.explain = 'queued'
        entry.error = null
        entry.draft = ''
        queue.push(job)
        pushCard(job.sessionId, job.turn, job.step)
        return
      }
      entry.error = oneLine(error?.message ?? error, 160)
      entry.explain = 'failed'
      entry.replaying = false
      if (job.kind === 'batch') {
        // 这一批没讲成：把合并标记退回单步，用户点单步照样能讲
        for (const one of record.steps.values()) {
          if (one.batchTo !== job.step) continue
          one.explain = 'idle'
          one.batchTo = null
          one.batchSummary = null
          pushCard(job.sessionId, job.turn, one.step)
        }
      }
      log(`讲解失败：${entry.error}`)
    } finally {
      pusher.stop()
      jobAborts.delete(job.key)
      entry.draft = ''
      if (!disposed) pushCard(job.sessionId, job.turn, job.step)
    }
  }

  // ── 历史补账 ────────────────────────────────────────────────────────────────

  /**
   * 插件装好之前的轮次没有实时事件可听，但会话自己还留着事件流：
   * 第一次问到某个会话时，把末尾一段事件按顺序回放一遍，把账补上。
   * 回放期间不触发讲解——谁真的点开看，再由 SSE 连接去排讲解。
   */
  function hydrate(sessionId) {
    const key = String(sessionId)
    if (!key) return
    const existing = sessions.get(key)
    if (existing && (existing.hydrated || existing.turns.size > 0)) return
    let session = null
    try {
      session = ctx.get('sessions')?.get?.(key) ?? null
    } catch {
      session = null
    }
    if (!session || typeof session.snapshotEvents !== 'function') return
    let events = []
    try {
      events = session.snapshotEvents() ?? []
    } catch {
      events = []
    }
    if (events.length === 0) {
      sessionBucket(key).hydrated = true
      return
    }
    replaying = true
    try {
      const start = Math.max(0, events.length - MAX_REPLAY)
      for (let index = start; index < events.length; index += 1) {
        const event = events[index]
        if (event?.type) onSessionEvent(session, event)
      }
    } finally {
      replaying = false
    }
    sessionBucket(key).hydrated = true
  }

  /**
   * 针对「某一轮」做一次深扫：从这一轮的 turn/start 一直回放到末尾。
   * 普通 hydrate 只回放末尾 MAX_REPLAY 条事件，老会话的早期步骤会丢；
   * 用户点开某一轮时用它把整轮补齐。同一轮只扫一次。
   */
  const deepHydrated = new Set()

  /**
   * 同一次工具调用被记了不止一条（现场记过 + 事后重放）时合并成一条：
   * 保留第一条的位置，把后面拿到的结果/失败状态补上去。
   */
  function mergeTools(record) {
    if (!record) return
    for (const entry of record.steps.values()) {
      const kept = []
      const byKey = new Map()
      for (const tool of entry.tools) {
        const token = `${tool.callId || ''}|${tool.name}`
        const first = byKey.get(token)
        if (!first) {
          byKey.set(token, tool)
          kept.push(tool)
          continue
        }
        if (!first.result && tool.result) first.result = tool.result
        if (first.state === 'running' && tool.state !== 'running') first.state = tool.state
        if (!first.error && tool.error) first.error = tool.error
      }
      entry.tools = kept
    }
  }

  function hydrateTurn(sessionId, turn) {
    const key = String(sessionId)
    const wanted = Number(turn)
    if (!key || !Number.isFinite(wanted) || wanted <= 0) return
    const stamp = `${key}:${wanted}`
    if (deepHydrated.has(stamp)) return
    let session = null
    try {
      session = ctx.get('sessions')?.get?.(key) ?? null
    } catch {
      session = null
    }
    if (!session || typeof session.snapshotEvents !== 'function') return
    let events = []
    try {
      events = session.snapshotEvents() ?? []
    } catch {
      events = []
    }
    if (events.length === 0) return
    // 已经在现场记全的一轮不必再重放：重放不加信息，只会重复记账
    const recorded = sessions.get(key)?.turns.get(wanted)
    if (recorded && recorded.status === 'done' && recorded.steps.size > 0) {
      deepHydrated.add(stamp)
      return
    }
    let from = -1
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'turn/start') continue
      if (Number(event.data?.turn) === wanted) {
        from = index
        break
      }
    }
    if (from < 0) {
      deepHydrated.add(stamp)
      return
    }
    replaying = true
    try {
      for (let index = from; index < events.length; index += 1) {
        const event = events[index]
        if (event?.type) onSessionEvent(session, event)
      }
    } finally {
      replaying = false
    }
    // 这一轮的事件刚才已经「边发生边记过」了，重放会把同名工具再记一遍，
    // 卡片上就会冒出「共 2 次」和一行假的「还在进行」。合并同一次调用：保结果，去重复。
    mergeTools(sessions.get(key)?.turns.get(wanted))
    deepHydrated.add(stamp)
  }

  // ── 事件接线 ────────────────────────────────────────────────────────────────

  function onSessionEvent(session, event) {
    try {
      const sessionId = String(session?.id ?? '')
      if (!sessionId || !event) return
      const data = event.data ?? {}
      const type = event.type
      if (type === 'turn/start') {
        const record = turnRecord(sessionId, data.turn)
        record.status = 'running'
        record.startedAt = event.time ?? Date.now()
        pushTurn(sessionId, data.turn)
        return
      }
      if (type === 'user/message') {
        const bucket = sessionBucket(sessionId)
        const last = [...bucket.turns.values()].at(-1)
        if (last) {
          last.request = oneLine(cleanUserText(textOf(data)), REQUEST_CHARS)
          pushTurn(sessionId, last.turn)
        }
        return
      }
      if (type === 'step/start') {
        const entry = stepRecord(sessionId, data.turn, data.step)
        entry.status = 'running'
        entry.startedAt = event.time ?? Date.now()
        pushCard(sessionId, data.turn, data.step)
        return
      }
      if (type === 'tool/call') {
        const entry = stepRecord(sessionId, data.turn, data.step)
        entry.tools.push({
          callId: String(data.callId ?? ''),
          name: String(data.name ?? 'tool'),
          detail: argsSummary(data.arguments),
          /** 原始参数（不压缩），展开原文时给用户看全文 */
          args: clip(String(data.arguments ?? ''), FULL_CHARS),
          result: '',
          error: null,
          state: 'running',
        })
        pushCard(sessionId, data.turn, data.step)
        return
      }
      if (type === 'tool/result') {
        const entry = stepRecord(sessionId, data.turn, data.step)
        const callId = String(data.message?.toolCallId ?? '')
        const tool = entry.tools.find((item) => item.callId === callId) ?? entry.tools.at(-1)
        if (tool) {
          const failed = Boolean(data.error) || data.message?.isError === true
          tool.state = failed ? 'error' : 'done'
          tool.result = clip(textOf(data.message), FULL_CHARS)
          tool.error = failed ? oneLine(data.error?.reason ?? data.error?.name ?? textOf(data.message), 160) : null
        }
        pushCard(sessionId, data.turn, data.step)
        return
      }
      if (type === 'assistant/message') {
        const entry = stepRecord(sessionId, data.turn, data.step)
        const answer = textOf(data.message)
        if (answer) entry.answer = clip(answer, STORE_TEXT_CHARS)
        const reasoning = reasoningOf(data.stream)
        if (reasoning) entry.reasoning = clip(reasoning, STORE_TEXT_CHARS)
        rememberMessage(sessionId, data.message?.id, data.turn)
        return
      }
      if (type === 'assistant/attempt') {
        const entry = stepRecord(sessionId, data.turn, data.step)
        const reasoning = reasoningOf(data.stream)
        if (reasoning) entry.reasoning = clip(reasoning, STORE_TEXT_CHARS)
        return
      }
      if (type === 'step/end') {
        const entry = stepRecord(sessionId, data.turn, data.step)
        entry.status = 'done'
        entry.endedAt = event.time ?? Date.now()
        pushCard(sessionId, data.turn, data.step)
        // 批量开着时只走批量，避免每步单讲把额度又花一遍
        // 批量关着（<2 步合并）时，逐步讲要看「自动讲」的闸门 —— 从前这里没看闸门，
        // 结果「开着时逐步生成」「后台跑」在不合并的情况下等于没开。
        if (batchEveryOf() < 2) {
          // 工具步的「本机直说」不花钱、也不用等闸门；要模型的那些才看 autoAllowed
          const localOnly = settings.skipTools !== false && entry.tools?.length > 0 && entry.explain !== 'done'
          if (localOnly || autoAllowed()) enqueue(sessionId, data.turn, data.step, true)
        }
        maybeBatch(sessionId, data.turn, data.step)
        return
      }
      if (type === 'turn/end') {
        const record = turnRecord(sessionId, data.turn)
        record.status = 'done'
        record.reason = data.reason?.kind ?? null
        record.endedAt = event.time ?? Date.now()
        const batchOn = batchEveryOf() >= 2
        for (const entry of record.steps.values()) {
          if (entry.status === 'running') {
            entry.status = 'done'
            entry.endedAt = entry.endedAt ?? Date.now()
          }
          const localOnly = settings.skipTools !== false && entry.tools?.length > 0 && entry.explain !== 'done'
          if (!batchOn && (localOnly || autoAllowed())) enqueue(sessionId, data.turn, entry.step, true)
        }
        maybeBatch(sessionId, data.turn)
        pushTurn(sessionId, data.turn)
      }
    } catch (error) {
      log(`处理会话事件失败：${error?.message ?? error}`)
    }
  }

  ctx.effect(
    () => {
      const offEvent = ctx.on('session/event', (session, event) => onSessionEvent(session, event))
      const offDisposed = ctx.on('session/disposed', (session) => {
        const key = String(session?.id ?? '')
        if (key) {
          sessions.delete(key)
          messageTurns.delete(key)
        }
      })
      return () => {
        offEvent?.()
        offDisposed?.()
      }
    },
    `${PLUGIN}: 会话事件`,
  )

  // ── HTTP ────────────────────────────────────────────────────────────────────

  function blocked(req) {
    try {
      const connection = ctx.get('connection')
      if (connection?.requestRejection) return connection.requestRejection(req) !== undefined
    } catch {}
    return false
  }

  function writeJson(res, status, payload) {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(body)
  }

  async function readBody(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        const tooLarge = new Error('请求太大')
        tooLarge.code = 'body-too-large'
        throw tooLarge
      }
      chunks.push(chunk)
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    if (!raw) return {}
    try {
      return JSON.parse(raw)
    } catch {
      return {}
    }
  }

  async function modelCatalog() {
    const llm = ctx.get('llm')
    if (!llm?.listProviders) return { providers: [], error: '模型服务还没就绪，重启一次 DSH 就好' }
    let providers = []
    try {
      providers = (await llm.listProviders()) ?? []
    } catch (error) {
      return { providers: [], error: `读不到模型列表：${error?.message ?? error}` }
    }
    if (!Array.isArray(providers)) providers = []
    const out = []
    for (const provider of providers) {
      const id = provider?.id ?? provider?.provider
      if (!id) continue
      let models = []
      try {
        models = (await llm.listModels(id)) ?? []
      } catch {
        models = []
      }
      if (!Array.isArray(models)) models = []
      out.push({
        provider: id,
        name: provider?.name ?? id,
        models: models.map((model) => ({ id: model?.id ?? String(model), name: model?.name ?? model?.id ?? String(model) })),
      })
    }
    return { providers: out, error: null }
  }

  async function apiHandler(req, res) {
    if (blocked(req)) {
      writeJson(res, 403, { ok: false, error: 'forbidden' })
      return
    }
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const route = url.pathname.startsWith(API) ? url.pathname.slice(API.length) : ''
    const method = req.method ?? 'GET'
    try {
      if (route === '/config' && method === 'GET') {
        writeJson(res, 200, { ok: true, settings: publicSettings() })
        return
      }
      if (route === '/models' && method === 'GET') {
        const catalog = await modelCatalog()
        let current = null
        try {
          current = resolveRoute(url.searchParams.get('session') ?? '')
        } catch {
          current = null
        }
        writeJson(res, 200, { ok: true, providers: catalog.providers, error: catalog.error, current })
        return
      }
      if (route === '/config' && method === 'POST') {
        const body = await readBody(req)
        const wasSkipTools = settings.skipTools !== false
        if (typeof body.provider === 'string') settings.provider = body.provider
        if (typeof body.model === 'string') settings.model = body.model
        if (typeof body.autoOpen === 'boolean') settings.autoOpen = body.autoOpen
        if (Number.isFinite(Number(body.recent))) settings.recent = Math.min(100, Math.max(0, Math.round(Number(body.recent))))
        if (typeof body.autoSummarize === 'boolean') settings.autoSummarize = body.autoSummarize
        if (typeof body.liveExplain === 'boolean') settings.liveExplain = body.liveExplain
        if (typeof body.backfill === 'boolean') settings.backfill = body.backfill
        if (Number.isFinite(Number(body.batchEvery)))
          settings.batchEvery = Math.min(50, Math.max(0, Math.round(Number(body.batchEvery))))
        if (typeof body.batchBackground === 'boolean') settings.batchBackground = body.batchBackground
        if (Number.isFinite(Number(body.autoSummarizeCount)))
          settings.autoSummarizeCount = Math.min(20, Math.max(1, Math.round(Number(body.autoSummarizeCount))))
        if (STYLE_PRESETS[body.style]) settings.style = body.style
        if (typeof body.activePrompt === 'string')
          settings.activePrompt = promptList().some((item) => item.id === body.activePrompt) ? body.activePrompt : ''
        if (typeof body.compact === 'boolean') settings.compact = body.compact
        if (Number.isFinite(Number(body.compactCount)))
          settings.compactCount = Math.min(50, Math.max(1, Math.round(Number(body.compactCount))))
        if (body.theme === 'auto' || body.theme === 'light' || body.theme === 'dark') settings.theme = body.theme
        if (typeof body.thinking === 'boolean') settings.thinking = body.thinking
        if (typeof body.allSteps === 'boolean') settings.allSteps = body.allSteps
        if (typeof body.skipTools === 'boolean') settings.skipTools = body.skipTools
        // 拨到「工具步骤不找模型」就立刻生效：已经排队的工具步当场改成本机直说，不再花一次钱
        if (wasSkipTools === false && settings.skipTools === true) applySkipToolsNow('设置已改')
        if (Number.isFinite(Number(body.maxTokens))) settings.maxTokens = Math.min(4000, Math.max(400, Number(body.maxTokens)))
        // 关掉自动讲就立刻停手：还在排队、又不是你手动点的任务，直接撤掉
        if (!autoAllowed()) {
          dropAutoJobs('设置已关')
          cancelAutoJobs('设置已关')
        }
        saveSettingsSoon()
        writeJson(res, 200, { ok: true, settings: publicSettings() })
        return
      }
      if (route === '/turn' && method === 'GET') {
        const sessionId = url.searchParams.get('session') ?? ''
        const messageId = url.searchParams.get('messageId') ?? ''
        hydrate(sessionId)
        const bucket = sessions.get(sessionId)
        let turn = messageTurns.get(sessionId)?.get(messageId)
        const askedMessage = messageId !== ''
        // 只问会话（没带 messageId）才补最新一轮；带了 messageId 却查不到，
        // 说明这条消息在插件装上之前，硬补最新一轮会让人以为看的是这条消息那一轮
        if (turn === undefined && !askedMessage && bucket) turn = [...bucket.turns.keys()].at(-1)
        writeJson(res, 200, {
          ok: true,
          session: sessionId,
          turn: turn ?? null,
          unknownMessage: askedMessage && turn === undefined,
        })
        return
      }
      if (route === '/latest' && method === 'GET') {
        const sessionId = url.searchParams.get('session') ?? ''
        hydrate(sessionId)
        const bucket = sessions.get(sessionId)
        const last = bucket ? [...bucket.turns.values()].at(-1) : null
        writeJson(res, 200, {
          ok: true,
          session: sessionId,
          turn: last?.turn ?? null,
          status: last?.status ?? null,
          // 输入框那条小开关要显示「生成中」：这里只报数，不算「有人在看」
          working: countWorking(sessionId),
          pending: countPending(sessionId),
        })
        return
      }
      if (route === '/snapshot' && method === 'GET') {
        const sessionId = url.searchParams.get('session') ?? ''
        const turn = Number(url.searchParams.get('turn'))
        hydrate(sessionId)
        if (Number.isFinite(turn)) hydrateTurn(sessionId, turn)
        writeJson(res, 200, { ok: true, data: snapshotOf(sessionId, turn) })
        return
      }
      if (route === '/queue' && method === 'GET') {
        writeJson(res, 200, { ok: true, ...queueView(url.searchParams.get('session') ?? '') })
        return
      }
      if (route === '/queue' && method === 'POST') {
        const body = await readBody(req)
        const sessionId = String(body.session ?? '')
        const action = String(body.action ?? '')
        if (action === 'pause') queuePaused = true
        else if (action === 'resume') queuePaused = false
        else if (action === 'clear') {
          // 清空：挪回去的步骤退回「待生成」，不花额度
          const keep = []
          for (const job of queue) {
            if (job.sessionId !== sessionId) {
              keep.push(job)
              continue
            }
            const record = sessions.get(job.sessionId)?.turns.get(job.turn)
            rollbackJob(job, record)
          }
          queue.length = 0
          queue.push(...keep)
        } else if (action === 'order') {
          // 手动规划：按界面给的顺序重排，别的会话不受影响
          const keys = Array.isArray(body.keys) ? body.keys.map(String) : []
          const rank = new Map(keys.map((key, index) => [key, index]))
          const mine = queue.filter((job) => job.sessionId === sessionId)
          const others = queue.filter((job) => job.sessionId !== sessionId)
          mine.sort((a, b) => (rank.get(a.key) ?? 1e9) - (rank.get(b.key) ?? 1e9))
          queue.length = 0
          queue.push(...mine, ...others)
        } else {
          writeJson(res, 400, { ok: false, error: '不认识这个操作' })
          return
        }
        for (const sid of new Set([sessionId, ...queue.map((job) => job.sessionId)])) broadcastQueue(sid)
        if (action === 'resume' || action === 'order') void drain()
        writeJson(res, 200, { ok: true, ...queueView(sessionId) })
        return
      }
            if (route === '/explain' && method === 'POST') {
        const body = await readBody(req)
        const sessionId = String(body.session ?? '')
        const turn = Number(body.turn)
        hydrate(sessionId)
        if (Number.isFinite(turn)) hydrateTurn(sessionId, turn)
        const record = sessions.get(sessionId)?.turns.get(turn)
        if (!record) {
          writeJson(res, 404, { ok: false, error: '这一轮还没记录' })
          return
        }
        // 不传 step = 「这一轮还没讲过的都讲一遍」；已经讲好的不重讲，免得白烧额度。
        const preset = typeof body.preset === 'string' ? body.preset : ''
        const again = body.replay === true
        const priority = body.priority === true
        const only = body.step === undefined ? null : Number(body.step)
        // 一次点一步 / 一次点一批都行：批量走 body.steps，省得界面发几十个请求
        const many = Array.isArray(body.steps)
          ? [...new Set(body.steps.map((item) => Number(item)))].filter((item) => Number.isFinite(item))
          : null
        const targets =
          many !== null
            ? many
            : only === null
              ? [...record.steps.values()]
                  .filter((entry) => entry.explain !== 'done' && entry.explain !== 'running' && entry.explain !== 'queued')
                  .map((entry) => entry.step)
              : [only]
        for (const step of targets) {
          const entry = record.steps.get(step)
          if (!entry) continue
          entry.explain = 'idle'
          entry.error = null
        }
        const manual = many !== null || only !== null
        for (const step of targets) enqueue(sessionId, turn, step, true, again, preset, priority, manual)
        writeJson(res, 200, { ok: true, steps: targets })
        return
      }
      if (route === '/prompt' && method === 'GET') {
        const sessionId = url.searchParams.get('session') ?? ''
        hydrate(sessionId)
        const bucket = sessions.get(sessionId)
        const lastTurn = bucket ? [...bucket.turns.values()].at(-1) : null
        const lastStep = lastTurn ? [...lastTurn.steps.values()].at(-1) : null
        const user = lastTurn && lastStep
          ? buildPrompt(lastTurn, lastStep)
          : '（还没记录到这一步，先看个格式样例）\n这是这一轮里的第 1 步。\n这一步没有调用任何工具，只是模型自己在想/在写。\n请按三行格式讲给用户听。'
        const system = systemPromptNow()
        // 同一份数据按「不省 token」再算一遍，好让用户直接看见省了多少
        let fullChars = system.length + user.length
        let compactUsed = false
        if (lastTurn && lastStep) {
          const fullUser = buildPromptFull(lastTurn, lastStep)
          fullChars = system.length + fullUser.length
          compactUsed = settings.compact === true && user !== fullUser
        }
        writeJson(res, 200, {
          ok: true,
          ...styleView(),
          styles: stylesView(),
          prompts: promptList(),
          compact: settings.compact === true,
          compactCount: settings.compactCount,
          skipTools: settings.skipTools !== false,
          sample: Boolean(lastStep) === false,
          system,
          user,
          chars: system.length + user.length,
          fullChars,
          compactUsed,
        })
        return
      }
      if (route === '/prompts' && method === 'POST') {
        const body = await readBody(req)
        const action = String(body.action ?? '')
        if (action === 'save') {
          const text = clip(String(body.text ?? '').trim(), 4000)
          if (!text) {
            writeJson(res, 400, { ok: false, error: '提示词内容不能是空的' })
            return
          }
          const name = oneLine(body.name, 40) || '没起名字的提示词'
          const list = promptList().slice()
          const id = String(body.id ?? '')
          const existing = list.find((item) => item.id === id)
          if (!existing && list.length >= MAX_PROMPTS) {
            writeJson(res, 400, { ok: false, error: `存档太多了（最多 ${MAX_PROMPTS} 份），先删几份再存` })
            return
          }
          if (existing) {
            existing.name = name
            existing.text = text
          } else {
            const fresh = { id: `p${Date.now().toString(36)}`, name, text }
            list.push(fresh)
            settings.activePrompt = fresh.id
          }
          settings.prompts = list
        } else if (action === 'delete') {
          const id = String(body.id ?? '')
          settings.prompts = promptList().filter((item) => item.id !== id)
          if (String(settings.activePrompt ?? '') === id) settings.activePrompt = ''
        } else if (action === 'select') {
          const id = String(body.id ?? '')
          settings.activePrompt = promptList().some((item) => item.id === id) ? id : ''
        } else {
          writeJson(res, 400, { ok: false, error: '不认识的操作' })
          return
        }
        saveSettingsSoon()
        writeJson(res, 200, { ok: true, prompts: promptList(), settings: publicSettings() })
        return
      }
      if (route === '/storage' && method === 'GET') {
        writeJson(res, 200, { ok: true, data: await storageReport() })
        return
      }
      if (route === '/storage' && method === 'POST') {
        const body = await readBody(req)
        const action = String(body.action ?? '')
        if (action === 'delete-prompt') {
          const id = String(body.id ?? '')
          settings.prompts = promptList().filter((item) => item.id !== id)
          if (String(settings.activePrompt ?? '') === id) settings.activePrompt = ''
          saveSettingsSoon()
        } else if (action === 'clear-prompts') {
          settings.prompts = []
          settings.activePrompt = ''
          saveSettingsSoon()
        } else if (action === 'clear-session') {
          const key = String(body.session ?? '')
          if (key) {
            tellGone(key)
            sessions.delete(key)
            messageTurns.delete(key)
          }
        } else if (action === 'clear-memory') {
          // 先告诉开着的面板「记录没了」，不然界面还挂着已经不存在的那几步
          for (const one of subscribers.keys()) {
            for (const client of [...(subscribers.get(one) ?? [])]) {
              try {
                client.send('gone', {})
              } catch {}
            }
          }
          sessions.clear()
          messageTurns.clear()
        } else if (action === 'reset-settings') {
          Object.assign(settings, DEFAULTS)
          settings.prompts = []
          saveSettingsSoon()
        } else {
          writeJson(res, 400, { ok: false, error: '不认识的操作' })
          return
        }
        writeJson(res, 200, { ok: true, data: await storageReport(), settings: publicSettings() })
        return
      }
      writeJson(res, 404, { ok: false, error: 'not-found' })
    } catch (error) {
      if (error?.code === 'body-too-large') {
        writeJson(res, 413, { ok: false, error: '这次带的东西太多了' })
        return
      }
      writeJson(res, 500, { ok: false, error: oneLine(error?.message ?? error, 200) })
    }
  }

  /** 现在有几个面板真的连着（决定「只在打开时跑」要不要开工） */
  let viewers = 0

  function streamHandler(req, res) {
    if (blocked(req)) {
      writeJson(res, 403, { ok: false, error: 'forbidden' })
      return
    }
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const sessionId = url.searchParams.get('session') ?? ''
    const turn = Number(url.searchParams.get('turn'))
    if (!sessionId || !Number.isFinite(turn)) {
      writeJson(res, 400, { ok: false, error: '需要 session 和 turn' })
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
    hydrate(sessionId)
    const key = keyOf(sessionId, turn)
    let closed = false
    const send = (event, data) => {
      if (closed) return
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      } catch {}
    }
    const client = { send, close: () => {} }
    let set = subscribers.get(key)
    if (!set) {
      set = new Set()
      subscribers.set(key, set)
    }
    set.add(client)
    viewers += 1
    send('snap', snapshotOf(sessionId, turn))
    // 连上只是"看"。要讲哪一步，用户点按钮显式请求——所以这里只标注状态，不排队。
    const record = sessions.get(sessionId)?.turns.get(turn)
    if (record) {
      for (const entry of record.steps.values()) {
        if (entry.explain === 'done' || entry.explain === 'running' || entry.explain === 'queued') continue
        entry.explain = 'idle'
      }
    }
    const heartbeat = setInterval(() => send('ping', { t: Date.now() }), 15_000)
    const cleanup = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      set.delete(client)
      viewers = Math.max(0, viewers - 1)
      // 面板一关就等于「没人看」：没开「后台跑」就把排队的自动任务停掉
      if (viewers === 0 && settings.batchBackground !== true) {
        // 留 3 秒缓冲：页面刷新、断线重连都会短暂归零，别把排队任务当场清掉
        const grace = setTimeout(() => {
          if (disposed || viewers > 0 || settings.batchBackground === true) return
          dropAutoJobs('面板已关')
          cancelAutoJobs('面板已关')
        }, 3000)
        if (typeof grace?.unref === 'function') grace.unref()
      }
      if (set.size === 0) subscribers.delete(key)
      try {
        res.end()
      } catch {}
    }
    client.close = cleanup
    req.on('close', cleanup)
    req.on('error', cleanup)
    res.on('error', cleanup)
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: API, handler: apiHandler }),
    `${PLUGIN}: ${API}`,
  )
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: STREAM, handler: streamHandler }),
    `${PLUGIN}: ${STREAM}`,
  )

  ctx.effect(
    () => () => {
      disposed = true
      queue.length = 0
      for (const set of subscribers.values()) {
        for (const client of set) {
          try {
            client.close()
          } catch {}
        }
      }
      subscribers.clear()
      if (saveTimer) clearTimeout(saveTimer)
    },
    `${PLUGIN}: 收尾`,
  )
}
