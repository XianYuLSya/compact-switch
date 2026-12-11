// 压缩开关：会话里的 Claude 调 compact 记下要求，插件用定时器代发一条带编号的
// /compact（会话空下来才跑）；压缩钩子见到第一行编号对得上，就在结果末尾原样接上要求留下的话。
// 目标、硬约束、角色、看板与项目活图可常驻在系统提示末尾。
// 只读绑定的文件、当前项目的画布、可选的 ~/.agents/compact-switch/config.json 和自己的 plugin.json，
// 不写文件、不改设置、不给别的会话发消息、不起进程、不联网。
//
// 一条要求一个状态：waiting（记下了，还没代发）→ sent（已代发 /compact）→ compacting
// （压缩钩子认领了）→ 清掉。每一步都读出值和版本、核对编号和阶段，再带 ifVersion 写；
// 仍是同一编号和阶段时可以重试写入。代发时冻结恢复内容。
import type { EngineInterface, Register } from 'claude-code'

import type {
  CompactSwitchLast,
  CompactSwitchPending,
  CompactSwitchPhase,
  CompactSwitchRecovery,
  CompactSwitchWatermark,
} from '../types'
import {
  HINT,
  KEEP_MARK,
  TOOL_COMPACT,
  buildResident,
  countChars,
  describeParts,
  homeDir,
  isValidRole,
  joinPath,
  loadUserConfig,
  localTime,
  mergeDocs,
  positiveTokens,
} from './resident'

export { KEEP_MARK } from './resident'

const PENDING = { plugin: 'compact-switch', key: 'pending' } as const
const LAST = { plugin: 'compact-switch', key: 'last' } as const
const ERROR = { plugin: 'compact-switch', key: 'error' } as const
const WATERMARK = { plugin: 'compact-switch', key: 'watermark' } as const

const SECTION_ID = 'compact-switch:resident'
const HINT_ID = 'compact-switch:hint'
/** /compact 参数第一行的编号标签：`[compact-switch:<id>]`。 */
export const tagOf = (id: string) => `[compact-switch:${id}]`
/** 指令第一行整行是编号标签，才算本插件的那次。 */
const TAG_LINE = /^\[compact-switch:([^\]\s]+)\]$/
/** 给写摘要的模型看的说明，接在编号那一行后面、keep 前面。 */
export const INSTRUCTIONS_LEAD =
  '这次压缩由会话里的 Claude 通过压缩开关发起。下面是它要求压缩后必须留下的话，' +
  '摘要请照顾到这些内容；这段话的原文会另外原样接在摘要后面：\n\n'
const MAIN_ONLY = '压缩开关的工具只在主对话里用，子代理调用不算数，没有读写任何状态。'
/** 代发 /compact 前等一下：不在工具钩子里直接调（那里会被拒），交给定时器。 */
const SEND_DELAY_MS = 500
const SOFT_CONTEXT_TOKENS = 140_000
const HARD_CONTEXT_TOKENS = 200_000
const DEFAULT_WINDOW_TOKENS = 1_000_000
const WARNING_INTERVAL = 60_000
const QUEUED = '停止后自动压缩'
const UNAVAILABLE = '暂不可用，继续工作稍后再试'
const SAVED = '已保存'
const PHASES: readonly CompactSwitchPhase[] = ['waiting', 'sent', 'compacting']
const ERROR_TEXT = {
  dispatchRefused: '代发 /compact 被拒，请确认当前会话可执行压缩后再试',
  dispatchFailed: '代发 /compact 时出错，请重试',
  unclaimed: '代发的 /compact 跑完了，没被认领，原话没接上',
  unfinished: '代发的压缩跑完了，收尾没做完',
  legacyPending: '插件重载时见到旧版本留下的要求，认不出，已清掉',
  interrupted: '代发后插件重载，结果未确认',
  reloadFailed: '插件加载时未能恢复待压要求，请重试',
  compactToolFailed: 'compact 工具出错，请重试',
  statusToolFailed: 'status 工具出错，请重试',
  claimFailed: '压缩时未能认领要求，请核对保存内容后重试',
  compactFailed: '代发的压缩出错，请重试',
  skipped: '代发的压缩被跳过，请确认当前会话允许压缩后再试',
  keepOmitted: '压了，但原话没接上（暂停了，或要求变了）',
  finishFailed: '压完收尾出错（原话照接）',
  confirmationFailed: '压缩结果未能完整保存',
} as const
type ErrorText = typeof ERROR_TEXT[keyof typeof ERROR_TEXT]
const publicErrors = new Set<string>(Object.values(ERROR_TEXT))

/**
 * 按会话存在 $.store 里的设置：插件重载、应用重启后还在。
 */
type Saved = { role?: string; docs?: string[]; goal?: string; constraints?: string[]; keep?: string; board?: string; paused: boolean }

const storeKey = (sessionId: string) => `session:${sessionId}`
const isConstraint = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
const isDocEntry = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && !/[\r\n\0]/.test(value)
const hasSavedContent = (saved: Saved): boolean => Boolean(
  saved.role?.trim() ||
  (saved.docs && saved.docs.length > 0) ||
  saved.goal?.trim() ||
  saved.keep?.trim() ||
  saved.board?.trim() ||
  (saved.constraints && saved.constraints.length > 0)
)
const toolWrites = new Map<string, Promise<void>>()

// $.store 没有版本写；串行化同一会话的工具写入，派送和压缩仍用 $.state 的 CAS。
async function writeSettings<T>($: EngineInterface, write: () => Promise<T>): Promise<T> {
  const key = await $.session.id()
  const previous = toolWrites.get(key)
  let release!: () => void
  const done = new Promise<void>(resolve => { release = resolve })
  toolWrites.set(key, done)
  await previous
  try {
    return await write()
  } finally {
    release()
    if (toolWrites.get(key) === done) toolWrites.delete(key)
  }
}

async function loadSaved($: EngineInterface): Promise<Saved> {
  const raw = await $.store.get(storeKey(await $.session.id()))
  const held = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    ...(typeof held.role === 'string' && held.role.trim() !== '' ? { role: held.role } : {}),
    ...(Array.isArray(held.docs) ? { docs: held.docs.filter(isDocEntry) } : {}),
    ...(typeof held.goal === 'string' && held.goal !== '' ? { goal: held.goal } : {}),
    ...(Array.isArray(held.constraints) ? { constraints: held.constraints.filter(isConstraint) } : {}),
    ...(typeof held.keep === 'string' ? { keep: held.keep } : {}),
    ...(typeof held.board === 'string' ? { board: held.board } : {}),
    paused: held.paused === true,
  }
}

async function save($: EngineInterface, saved: Saved): Promise<void> {
  await $.store.set(storeKey(await $.session.id()), saved)
}

const isAbsolute = (path: string) => /^([A-Za-z]:[\\/]|[\\/])/.test(path)

/**
 * 只更新工具显式提供的字段，整次校验通过后才写入。
 */
async function remember(
  $: EngineInterface,
  input: Record<string, unknown>,
  saved: Saved,
): Promise<{ saved: Saved } | { problem: string }> {
  const next: Saved = { ...saved }
  let isChanged = false
  if (input.role !== undefined) {
    if (typeof input.role !== 'string') return { problem: 'role 须为单行角色名，空串清除。' }
    const role = input.role.trim()
    if (role === '') {
      delete next.role
    } else {
      if (!isValidRole(role)) return { problem: 'role 不能包含换行、控制字符、反斜杠或 ..。' }
      next.role = role
    }
    isChanged = true
  }
  if (input.docs !== undefined && input.replaceDocs !== undefined) return { problem: 'docs 和 replaceDocs 请只传一项。' }
  if (input.docs !== undefined || input.replaceDocs !== undefined) {
    const merged = input.replaceDocs !== undefined ? mergeDocs([], input.replaceDocs) : mergeDocs(next.docs, input.docs)
    if ('problem' in merged) return { problem: merged.problem }
    next.docs = merged.docs
    isChanged = true
  }
  if (input.goal !== undefined) {
    if (typeof input.goal !== 'string') return { problem: 'goal 要写本会话的核心目标，空串清除。' }
    if (input.goal === '') delete next.goal
    else next.goal = input.goal
    isChanged = true
  }
  if (input.constraints !== undefined) {
    if (!Array.isArray(input.constraints) || !input.constraints.every(isConstraint)) {
      return { problem: 'constraints 要写非空字符串数组，传 [] 清除。' }
    }
    next.constraints = [...new Set<string>(input.constraints)]
    isChanged = true
  }
  if (input.keep !== undefined) {
    if (typeof input.keep !== 'string') return { problem: 'keep 须为字符串，空串清除。' }
    if (input.keep === '') delete next.keep
    else next.keep = input.keep
    isChanged = true
  }
  if (input.board !== undefined) {
    const board = typeof input.board === 'string' ? input.board.trim() : ''
    if (board === '' || board.includes('\0')) return { problem: 'board 要写看板或进度文件的路径（如 docs/STATUS.md）。' }
    next.board = isAbsolute(board) ? board : joinPath(await $.session.root(), board)
    isChanged = true
  }
  if (typeof input.paused === 'boolean') {
    next.paused = input.paused
    isChanged = true
  }
  if (isChanged) await save($, next)
  return { saved: next }
}

// The plain usage call reads the status-line figures. A breakdown estimates the system prompt, so asking
// for one while prompt.compose is still assembling that prompt never settles; only the status tool asks.
async function readWatermark($: EngineInterface, withBreakdown = false) {
  const [usage, config] = await Promise.all([
    (withBreakdown ? $.session.usage({ breakdown: 'summary' }) : $.session.usage()).catch(() => undefined),
    homeDir($).then(home => loadUserConfig($, home)),
  ])
  const context = usage?.context
  const nativeWindow = context?.window
  const window = config.contextWindowTokens ?? (positiveTokens(nativeWindow) ? nativeWindow : DEFAULT_WINDOW_TOKENS)
  const raw = context?.tokens
  const tokens = raw === 0 || positiveTokens(raw) ? raw : undefined
  const cap = Number(BigInt(window) * 85n / 100n)
  const hard = Math.min(config.hardContextTokens ?? HARD_CONTEXT_TOKENS, cap)
  return { tokens, window, hard, breakdown: context?.breakdown }
}

type Watermark = Awaited<ReturnType<typeof readWatermark>>
const percent = (tokens: number, window: number) => Math.round(100 * tokens / window)

function usageLine({ tokens, window }: Watermark): string {
  const fmt = (n: number) => n.toLocaleString('en-US')
  return tokens === undefined
    ? `用量：还没有读数（新会话或刚压完），窗口 ${fmt(window)}`
    : `用量：${fmt(tokens)} / ${fmt(window)} tokens（${percent(tokens, window)}%，余 ${fmt(Math.max(0, window - tokens))}）`
}

function watermarkLevel({ tokens, hard }: Watermark): CompactSwitchWatermark['level'] | undefined {
  if (tokens === undefined) return undefined
  if (tokens > hard) return 'hard'
  if (tokens > SOFT_CONTEXT_TOKENS) return 'soft'
}

function watermarkNotice(reading: Watermark): string {
  const { tokens, window } = reading
  const level = watermarkLevel(reading)
  if (tokens === undefined || level === undefined) return ''
  const wan = (n: number) => (n / 10_000).toFixed(1)
  const metric = `（${wan(tokens)}万/${wan(window).replace(/\.0$/, '')}万，${percent(tokens, window)}%，余 ${wan(Math.max(0, window - tokens))}万）`
  return level === 'hard'
    ? `上下文超线${metric}：当前步骤收口后立即写 keep 自调 ${TOOL_COMPACT} 压缩，禁让用户执行 /compact。`
    : `上下文偏高${metric}：手头这步做完后，只把后续所需写入 keep 自调 ${TOOL_COMPACT} 压缩，禁让用户执行 /compact；没做完别压。`
}

function roleStatus({ role }: Saved): string {
  if (role === undefined) return '未设'
  const name = role.trim()
  return isValidRole(name) ? name : '角色名不合法'
}

const settingLines = (saved: Saved) => [
  `角色：${roleStatus(saved)}`,
  `文档与地图：${saved.docs?.length ? `已存 ${saved.docs.length} 条` : '未设'}${saved.board ? '（另绑看板）' : ''}`,
  `目标：${saved.goal ?? '未设'}`,
]

function missingLines(parts: { label: string; isRead: boolean; note?: string }[]): string[] {
  return parts
    .filter(part => !part.isRead)
    .map(part => `注意：${part.label}${part.note ? `（${part.note}）` : '读不到'}`)
}

async function sessionResident($: EngineInterface, saved: Saved, now: number, options?: { restore: true; keep: string }) {
  const workspaceRoot = await $.session.root().catch(() => undefined)
  return buildResident($, saved, now, { ...options, workspaceRoot })
}

/** 有常驻内容时列各部分的字数，否则报告通用提示。 */
async function residentLines($: EngineInterface, saved: Saved, now: number, lead: string): Promise<string[]> {
  const resident = await sessionResident($, saved, now)
  if (resident.parts.length === 0) {
    return [`${lead}未设置常驻项，不常驻；组装系统提示时只在末尾放一行提示（${countChars(HINT)} 字）`]
  }
  return [lead, ...describeParts(resident), ...missingLines(resident.parts)]
}

/**
 * 这一份插件加载时读到的版本。模块变量：插件重载时模块重来，session.start 再读一次；
 * 发布时磁盘上换了新文件，在跑的旧模块报的仍是它加载时那一版。
 */
let loadedVersion: Promise<string> | undefined

/** 路径比较用：斜杠统一、去掉末尾斜杠、不分大小写（Windows 路径）。 */
const normPath = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

/**
 * 认得出的装法，按当前用户目录（或显式 CLAUDE_CONFIG_DIR）下的确切位置认：
 * - 本地市场常驻：`<claudeConfigDir>/local-plugins/compact-switch`
 * - 插件市场安装：`<claudeConfigDir>/plugins/cache/<marketplace>/compact-switch[/<version>]`
 * - 按会话装：`<claudeConfigDir>/dev-mods/<会话id>/compact-switch`
 * 别的目录（`--plugin-dir` 等）和找不到目录时，只说是按目录加载的。
 */
export function installKind(root: string, home: string | undefined, configDir?: string | undefined): string {
  const bases: string[] = []
  if (configDir !== undefined && configDir.trim() !== '') bases.push(normPath(configDir.trim()))
  if (home !== undefined && home.trim() !== '') bases.push(`${normPath(home.trim())}/.claude`)

  const at = normPath(root)
  for (const base of bases) {
    if (at === `${base}/local-plugins/compact-switch`) return '常驻的那一份，所有会话共用，别删'
    const cached = at.startsWith(`${base}/plugins/cache/`) ? at.slice(`${base}/plugins/cache/`.length) : ''
    if (/^[^/]+\/compact-switch(?:\/[^/]+)?$/.test(cached)) {
      return '市场常驻安装（claude plugin install），所有会话共用'
    }
    const perSession = at.startsWith(`${base}/dev-mods/`) ? at.slice(base.length + '/dev-mods/'.length) : ''
    if (/^[^/]+\/compact-switch$/.test(perSession)) return '按会话装的这一份，只管本会话'
  }
  return '按目录加载的这一份，开发或测试用'
}

/** 插件自己的 plugin.json 里写的版本，读不到就说读不到。 */
async function pluginVersion($: EngineInterface): Promise<string> {
  try {
    const raw = await $.fs.read(joinPath($.plugin.root, '.claude-plugin', 'plugin.json'))
    const version = typeof raw === 'string' ? (JSON.parse(raw) as { version?: unknown }).version : undefined
    return typeof version === 'string' ? version : '读不到'
  } catch {
    return '读不到'
  }
}

async function recordError($: EngineInterface, why: ErrorText): Promise<void> {
  await $.state.set(ERROR, { reason: why, at: await $.clock.now() })
}

/** 已知阶段的要求；旧版本留下的（没有阶段）不算。 */
const isKnown = (p: CompactSwitchPending | null | undefined): p is CompactSwitchPending =>
  !!p && typeof p.id === 'string' && PHASES.includes(p.phase)

/** 同一编号连续写冲突的上限：冲突只在别人真写过时发生，到这个数说明状态出了毛病。 */
const MAX_WRITE_TRIES = 20

/**
 * 带版本地把编号 id、阶段 from 的要求换成 to（null 是清掉）。
 * 编号或阶段对不上，返回 undefined（交给改了它的那一方）；写冲突就重读，
 * 同一编号、同一阶段还在就再写，直到写进。成功时返回新版本号和写入所依据的那一版
 * （held）：接原话、代发用的文本都从 held 取，和写进去的版本绑在一起。
 */
async function advance(
  $: EngineInterface,
  id: string,
  from: CompactSwitchPhase | 'any',
  to: (held: CompactSwitchPending) => CompactSwitchPending | null,
): Promise<{ version: number; held: CompactSwitchPending } | undefined> {
  for (let tries = 0; tries < MAX_WRITE_TRIES; tries++) {
    const { value, version } = await $.state.get(PENDING)
    if (!isKnown(value) || value.id !== id) return undefined
    if (from !== 'any' && value.phase !== from) return undefined
    const done = await $.state.set(PENDING, to(value), { ifVersion: version })
    if (done.isSet) return { version: done.version, held: value }
  }
  throw new Error(`同一编号的要求连续 ${MAX_WRITE_TRIES} 次没写进`)
}

/** 只清同一编号的要求（任何阶段），带版本写。 */
const clearSame = ($: EngineInterface, id: string) => advance($, id, 'any', () => null)

function snapshot(saved: Saved, pending?: CompactSwitchPending): CompactSwitchRecovery {
  return {
    role: pending?.role !== undefined ? pending.role : saved.role ?? null,
    docs: pending?.docs ?? saved.docs ?? [],
    goal: pending?.goal !== undefined ? pending.goal : saved.goal ?? null,
    constraints: pending?.constraints ?? saved.constraints ?? [],
    keep: pending?.keep ?? saved.keep ?? '',
  }
}

function recoverySettings(saved: Saved, recovery: CompactSwitchRecovery) {
  return {
    ...saved,
    role: recovery.role !== undefined ? (recovery.role ?? undefined) : saved.role,
    docs: recovery.docs !== undefined ? recovery.docs : saved.docs,
    goal: recovery.goal ?? undefined,
    constraints: recovery.constraints,
  }
}

function refreshWaiting($: EngineInterface, id: string, input: Record<string, unknown>, saved: Saved) {
  return advance($, id, 'waiting', held => ({
    ...held,
    ...(input.role !== undefined ? { role: saved.role ?? null } : {}),
    ...(input.docs !== undefined || input.replaceDocs !== undefined ? { docs: saved.docs ?? [] } : {}),
    ...(typeof input.keep === 'string' ? { keep: saved.keep ?? '' } : {}),
    ...(input.goal !== undefined ? { goal: saved.goal ?? null } : {}),
    ...(input.constraints !== undefined ? { constraints: saved.constraints ?? [] } : {}),
  }))
}

async function confirm($: EngineInterface, last: CompactSwitchLast): Promise<void> {
  for (let tries = 0; tries < MAX_WRITE_TRIES; tries++) {
    const { value, version } = await $.state.get(LAST)
    const confirmedCount = (value?.confirmedCount ?? 0) + 1
    const done = await $.state.set(LAST, { ...last, confirmedCount }, { ifVersion: version })
    if (done.isSet) return
  }
  throw new Error('压缩确认未能保存')
}

async function takeRecovery($: EngineInterface): Promise<CompactSwitchLast | undefined> {
  for (let tries = 0; tries < MAX_WRITE_TRIES; tries++) {
    const { value, version } = await $.state.get(LAST)
    if (!value?.recovery) return undefined
    const done = await $.state.set(LAST, { ...value, recovery: null }, { ifVersion: version })
    if (done.isSet) return value
  }
  throw new Error('压缩恢复未能读取')
}

async function shouldWarn($: EngineInterface, reading: Watermark): Promise<boolean> {
  const { tokens } = reading
  const level = watermarkLevel(reading)
  for (let tries = 0; tries < MAX_WRITE_TRIES; tries++) {
    const { value, version } = await $.state.get(WATERMARK)
    if (level === undefined || tokens === undefined) {
      if (!value) return false
      if ((await $.state.set(WATERMARK, null, { ifVersion: version })).isSet) return false
    } else {
      if (value && value.level === level && tokens - value.tokens < WARNING_INTERVAL) return false
      if ((await $.state.set(WATERMARK, { level, tokens }, { ifVersion: version })).isSet) return true
    }
  }
  return false
}

/**
 * 代发一条带编号的 /compact（定时器里跑）。先查暂停，再把 waiting 改成 sent，
 * 改成功了才代发；同一编号只发一次。被拒：记下原因、清掉同一编号，不重试。
 *
 * waiting 改 sent 写冲突时重读：同一编号还在 waiting，说明只是原话被新的 compact
 * 换过（编号不变），照新的那一版再改，直到改成；编号、阶段变了（新要求、off）就不发。
 * 代发参数里的原话取自改成 sent 所依据的那一版。
 *
 * `$.command.run` 返回时压缩已经跑完：返回后同一编号还在，就是压缩钩子没认领（停在 sent）
 * 或收尾没做完（停在 compacting），记下原因并带版本清掉。
 */
async function sendCompact($: EngineInterface, id: string): Promise<void> {
  try {
    const saved = await loadSaved($)
    if (saved.paused) return
    const now = await $.clock.now()
    const moved = await advance($, id, 'waiting', held => ({
      ...held, ...snapshot(saved, held), phase: 'sent', sentAt: now,
    }))
    if (moved === undefined) return
    const keep = moved.held.keep
    try {
      const args = keep ? `${tagOf(id)}\n${INSTRUCTIONS_LEAD}${keep}` : tagOf(id)
      await $.command.run({ command: 'compact', args })
    } catch {
      await recordError($, ERROR_TEXT.dispatchRefused)
      await clearSame($, id)
      $.ui.status('压缩开关：代发 /compact 被拒，原因见 status')
      return
    }
    // 命令跑完了：同一编号还在，就收尾（写冲突重读再清，直到清掉或编号变了）
    const cleared = await advance($, id, 'any', () => null)
    if (cleared === undefined) return
    const held = cleared.held
    // 保留本次压缩已记下的公开原因。
    const prior = (await $.state.get(ERROR)).value
    if (prior && held.sentAt !== null && prior.at >= held.sentAt && publicErrors.has(prior.reason)) return
    await recordError($, held.phase === 'compacting' ? ERROR_TEXT.unfinished : ERROR_TEXT.unclaimed)
  } catch {
    await recordError($, ERROR_TEXT.dispatchFailed).catch(() => undefined)
    await clearSame($, id).catch(() => undefined)
  }
}

function scheduleSend($: EngineInterface, id: string): void {
  $.clock.after(SEND_DELAY_MS, () => {
    sendCompact($, id).catch(() => undefined)
  })
}

/**
 * 插件加载（含重载、应用重启）时收拾留下的要求：waiting 的重新排定时器；
 * sent、compacting 的被打断了，清掉并记下；认不出的旧要求清掉。
 */
async function recover($: EngineInterface): Promise<void> {
  const { value, version } = await $.state.get(PENDING)
  if (value === undefined || value === null) return
  if (!isKnown(value)) {
    await $.state.set(PENDING, null, { ifVersion: version })
    await recordError($, ERROR_TEXT.legacyPending)
    return
  }
  if (value.phase === 'waiting') {
    scheduleSend($, value.id)
    return
  }
  const cleared = await $.state.set(PENDING, null, { ifVersion: version })
  if (cleared.isSet) await recordError($, ERROR_TEXT.interrupted)
}

const ROLE_SCHEMA = {
  type: 'string',
  description: '角色名，中英文均可，可选；省略保留已存，空串清除',
}

const DOCS_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
  description: '追加文档或地图，每项写「用途: 路径」。同路径更新用途，[] 清空。',
}

const REPLACE_DOCS_SCHEMA = { ...DOCS_SCHEMA, description: '换阶段列全有效入口（含沿用项），每项写「用途: 路径」。与 docs 互斥，[] 清空。' }

const GOAL_SCHEMA = {
  type: 'string',
  description: '一句话核心目标，可选；省略保留已存，空串清除',
}

const KEEP_SCHEMA = {
  type: 'string',
  description: '整段替换，省略保留，空串清除。简记用户决定、版本、回执键、待答 ID 和下一步，路径标用途，勿抄正文',
}

const COMPACT_SCHEMA = {
  type: 'object',
  properties: {
    role: ROLE_SCHEMA,
    docs: DOCS_SCHEMA,
    replaceDocs: REPLACE_DOCS_SCHEMA,
    goal: GOAL_SCHEMA,
    keep: KEEP_SCHEMA,
  },
}

const STATUS_SCHEMA = {
  type: 'object',
  properties: {
    role: ROLE_SCHEMA,
    docs: DOCS_SCHEMA,
    replaceDocs: REPLACE_DOCS_SCHEMA,
    goal: GOAL_SCHEMA,
    keep: KEEP_SCHEMA,
    restore: {
      type: 'boolean',
      description: '取回已保存内容',
    },
  },
}

const PHASE_TEXT: Record<CompactSwitchPhase, string> = {
  waiting: '记下了，还没代发 /compact',
  sent: '已代发，结果未确认（会话空下来才压，压完这里会更新）',
  compacting: '正在压',
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    loadedVersion = pluginVersion($)
    await $.tool.register({
      name: 'compact',
      description: '可选更新角色、文档路径、目标或极简补充，并自动压缩',
      inputSchema: COMPACT_SCHEMA,
    })
    await $.tool.register({
      name: 'status',
      description: '首次使用先存极简三要素（role/docs/goal），可分批补充或跳过，也可取回已保存内容',
      inputSchema: STATUS_SCHEMA,
    })
    try {
      await $.command.register({
        name: 'compact-switch',
        description: '压缩开关：off 暂停，on 恢复，status 看现状',
      })
    } catch {
      // The name can be taken by a user command or skill; the tools still work without it.
      $.ui.status('压缩开关：/compact-switch 命令名已被占用，暂停与恢复命令不可用')
    }
    try {
      await recover($)
    } catch {
      await recordError($, ERROR_TEXT.reloadFailed).catch(() => undefined)
    }
    return next(e)
  })

  on('tool.call', { tool: 'mcp__compact-switch__compact' }, async ($, e) => {
    if (e.agentId !== undefined) return { deny: MAIN_ONLY }
    return writeSettings($, async () => {
      const mode = e.mode || (e.handover === true ? 'handover' : 'compact')
      const first = await $.state.get(PENDING)
      const held = isKnown(first.value) ? first.value : undefined
      if (mode === 'compact' && held && held.phase !== 'waiting') return { result: QUEUED }

      const saved = await loadSaved($)
      if (saved.paused) return { result: UNAVAILABLE }
      const remembered = await remember($, e, saved)
      if ('problem' in remembered) return { deny: remembered.problem }
      const updated = remembered.saved
      if (!hasSavedContent(updated) && !(mode === 'compact' && held)) {
        return { result: UNAVAILABLE }
      }
      if (mode !== 'compact') return { result: mode === 'arm' ? SAVED : UNAVAILABLE }
      if (held) {
        await refreshWaiting($, held.id, e, updated)
        return { result: QUEUED }
      }

      const now = await $.clock.now()
      for (let tries = 0, current = first; tries < MAX_WRITE_TRIES; tries++, current = await $.state.get(PENDING)) {
        if (isKnown(current.value)) {
          await refreshWaiting($, current.value.id, e, updated)
          return { result: QUEUED }
        }
        const pending: CompactSwitchPending = {
          id: crypto.randomUUID(),
          ...snapshot(updated),
          at: now,
          phase: 'waiting',
          sentAt: null,
        }
        const done = await $.state.set(PENDING, pending, { ifVersion: current.version })
        if (!done.isSet) continue
        try {
          await $.state.set(ERROR, null)
          scheduleSend($, pending.id)
          return { result: QUEUED }
        } catch (err) {
          await clearSame($, pending.id).catch(() => undefined)
          throw err
        }
      }
      throw new Error('压缩要求未能写入')
    })
  }).catch(async $ => {
    await recordError($, ERROR_TEXT.compactToolFailed).catch(() => undefined)
    return { result: UNAVAILABLE }
  })

  on('tool.call', { tool: 'mcp__compact-switch__status' }, async ($, e) => {
    if (e.agentId !== undefined) return { deny: MAIN_ONLY }
    const changesSnapshot = e.role !== undefined || e.docs !== undefined || e.replaceDocs !== undefined || e.goal !== undefined ||
      e.keep !== undefined || e.constraints !== undefined
    const writesBoard = e.board !== undefined
    const remembered = await writeSettings($, async () => {
      const held = changesSnapshot ? (await $.state.get(PENDING)).value : undefined
      const result = await remember($, e, await loadSaved($))
      if ('saved' in result && isKnown(held) && held.phase === 'waiting') {
        await refreshWaiting($, held.id, e, result.saved)
      }
      return result
    })
    if ('problem' in remembered) return { deny: remembered.problem }
    const saved = remembered.saved
    const now = await $.clock.now()
    if (e.restore !== true && e.constraints !== undefined && e.role === undefined && e.docs === undefined && e.replaceDocs === undefined &&
      e.goal === undefined && e.keep === undefined && !writesBoard) {
      return { result: SAVED }
    }
    const usage = await readWatermark($, e.restore !== true && !changesSnapshot)
    const warning = watermarkNotice(usage)
    if (e.restore === true || changesSnapshot) {
      if (e.restore !== true) return { result: [warning, SAVED].filter(Boolean).join('\n\n') }
      const last = saved.paused ? undefined : await takeRecovery($)
      const recovery = last?.recovery
      const pending = (await $.state.get(PENDING)).value
      const keep = recovery?.keep ?? saved.keep ?? (isKnown(pending) ? pending.keep : '')
      const resident = await sessionResident($, recovery ? recoverySettings(saved, recovery) : saved, now, { restore: true, keep })
      return { result: [warning, resident.text].filter(Boolean).join('\n\n') }
    }
    const lines = [warning, usageLine(usage)].filter(Boolean)

    const b = usage.breakdown
    if (b === undefined) lines.push('自动压缩：读不到（没有细分）')
    else if (!b.isAutoCompactEnabled) lines.push('自动压缩：关')
    else {
      const at = b.autoCompactThreshold
      lines.push(`自动压缩：开，门槛 ${at === undefined ? '未知' : `${at.toLocaleString('en-US')} tokens`}`)
    }

    lines.push(...settingLines(saved))
    lines.push(...(await residentLines($, saved, now, '常驻段：')))

    const pending = (await $.state.get(PENDING)).value
    if (!pending) lines.push('待压的要求：无')
    else if (!isKnown(pending)) lines.push('待压的要求：有一条旧版本留下的，认不出（插件下次加载时清掉）')
    else {
      const sent = pending.sentAt === null ? '' : `，${localTime(pending.sentAt)} 代发`
      lines.push(
        `待压的要求：有（记于 ${localTime(pending.at)}，${[...pending.keep].length} 字${sent}）：` +
          PHASE_TEXT[pending.phase],
      )
    }
    lines.push(`暂停：${saved.paused ? '是（/compact-switch on 恢复）' : '否'}`)

    const last = (await $.state.get(LAST)).value
    if (last) {
      const from = last.trigger === 'manual' ? '/compact' : last.trigger === 'auto' ? '系统自动' : '插件'
      const fmt = (n: number | null) => (n === null ? '未知' : n.toLocaleString('en-US'))
      lines.push(
        `上次压缩：${from}${last.isOurs ? '（本插件代发，已接上原话）' : ''}，` +
          `前 ${fmt(last.tokensBefore)} → 后 ${fmt(last.tokensAfter)} tokens（不含接上的原话），` +
          localTime(last.at),
      )
    } else {
      lines.push('上次压缩：本会话插件加载后还没见到')
    }

    const error = (await $.state.get(ERROR)).value
    if (error) {
      const notice = publicErrors.has(error.reason) ? error.reason : '上次操作出错，请重试'
      lines.push(`上次出错：${notice}（${localTime(error.at)}）`)
    } else lines.push('上次出错：无')
    lines.push(`插件版本：${await (loadedVersion ?? pluginVersion($))}`)
    const cfgDir = await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined)
    lines.push(
      `安装方式：${installKind($.plugin.root, await homeDir($), cfgDir)}（卸载或关闭见插件 README）`,
    )

    if (e.detail === true) {
      const rows = b?.categories.filter(row => row.kind === 'used') ?? []
      lines.push('各类 token（本地估算，粗估；精确数看应用自己的 /context 或用量读数）：')
      for (const row of rows) lines.push(`- ${row.name}：${row.tokens.toLocaleString('en-US')} tokens`)
      if (rows.length === 0) lines.push('- 读不到')
    }
    return { result: lines.join('\n') }
  }).catch(async $ => {
    await recordError($, ERROR_TEXT.statusToolFailed).catch(() => undefined)
    return { deny: '压缩开关内部出错，原因已记进 status。' }
  })

  // 压缩：指令第一行是当前要求的编号、阶段是 sent、没暂停，才认领（带版本改成 compacting）。
  // 认领后：被跳过、抛错都清掉同一编号并记下；成功后再查暂停、带版本清掉要求，
  // 两样都成才接原话。无标签的主会话压缩只有不与待发要求竞争时才补接已存原话。
  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined || e.trigger === 'precompute') return next(e)

    let claimed: { version: number; held: CompactSwitchPending } | undefined
    const instructions = e.instructions ?? ''
    const tagged = TAG_LINE.exec(instructions.split(/\r?\n/, 1)[0]?.trim() ?? '')?.[1]
    const hasTag = instructions.includes('[compact-switch:')
    const before = hasTag ? undefined : await $.state.get(PENDING).catch(() => undefined)
    if (tagged !== undefined) {
      try {
        if (!(await loadSaved($)).paused) {
          claimed = await advance($, tagged, 'sent', held => ({ ...held, phase: 'compacting' }))
        }
      } catch {
        await recordError($, ERROR_TEXT.claimFailed).catch(() => undefined)
      }
    }

    let result: Awaited<ReturnType<typeof next>>
    try {
      const bodyAt = instructions.indexOf('\n') + 1
      result = await next(claimed ? { ...e, instructions: bodyAt ? instructions.slice(bodyAt) : '' } : e)
    } catch (err) {
      if (claimed) {
        await recordError($, ERROR_TEXT.compactFailed).catch(() => undefined)
        await clearSame($, claimed.held.id).catch(() => undefined)
      }
      // 照原样把失败交回；.catch 里的 next(e) 只重放这次的结果，不会再压一次
      throw err
    }

    if (result.skip !== undefined) {
      if (claimed) {
        await recordError($, ERROR_TEXT.skipped).catch(() => undefined)
        await clearSame($, claimed.held.id).catch(() => undefined)
      }
      return result
    }
    if (!Array.isArray(result.messages) || (hasTag && !claimed)) return result

    // 收尾：暂停了、或带版本的清除没写进（要求变了），不接原话并记下；
    // 收尾哪一步抛错（接口本身出错），原话照接，留下的 compacting 由代发那边在命令返回后清掉。
    // 只有读暂停、清要求本身抛错才走“原话照接”；写出错记录出错不改变接不接。
    let recovery: CompactSwitchRecovery | null = null
    if (claimed) {
      let finishNote: ErrorText | undefined
      const frozen = snapshot({ paused: false }, claimed.held)
      try {
        const isPaused = (await loadSaved($)).paused
        const cleared = await $.state.set(PENDING, null, { ifVersion: claimed.version })
        if (cleared.isSet && !isPaused) recovery = frozen
        else finishNote = ERROR_TEXT.keepOmitted
      } catch {
        recovery = frozen
        finishNote = ERROR_TEXT.finishFailed
      }
      if (finishNote !== undefined) await recordError($, finishNote).catch(() => undefined)
    } else {
      const saved = await loadSaved($).catch(() => undefined)
      if (saved && !saved.paused) {
        const after = await $.state.get(PENDING).catch(() => undefined)
        const canAttach = before && !isKnown(before.value) && after?.version === before.version
        recovery = { ...snapshot(saved), keep: canAttach ? saved.keep ?? '' : '' }
      }
    }
    const keep = recovery?.keep ?? ''
    try {
      await confirm($, {
        trigger: e.trigger ?? 'manual',
        isOurs: !!keep && !!claimed,
        forId: claimed?.held.id ?? null,
        tokensBefore: result.tokensBefore ?? null,
        tokensAfter: result.tokensAfter ?? null,
        at: await $.clock.now(),
        recovery,
      })
      await $.state.set(WATERMARK, null)
    } catch {
      await recordError($, ERROR_TEXT.confirmationFailed).catch(() => undefined)
    }
    if (!keep) return result
    return {
      ...result,
      messages: [...result.messages, { role: 'user', text: `${KEEP_MARK}\n${keep}`, toolUses: [] }],
    }
  }).catch(($, e, next) => next(e))

  // 系统提示：超水位的警示放在会话段之首，常驻段或通用提示追加在末尾。
  on('prompt.compose', async ($, e, next) => {
    const result = await next(e)
    try {
      let saved = await loadSaved($)
      if (saved.paused) return result
      const reading = await readWatermark($)
      const sections = [...result.sections]
      if (await shouldWarn($, reading)) {
        const firstSession = sections.findIndex(section => section.scope === 'session')
        sections.splice(firstSession < 0 ? sections.length : firstSession, 0,
          { id: 'compact-switch:high-context', text: watermarkNotice(reading), scope: 'session' })
      }
      const now = await $.clock.now()
      const last = await takeRecovery($)
      if (last?.recovery) saved = recoverySettings(saved, last.recovery)
      const resident = await sessionResident($, saved, now)
      if (resident.parts.length === 0) {
        return { sections: [...sections, { id: HINT_ID, text: HINT, scope: 'session' }] }
      }
      return {
        sections: [...sections, { id: SECTION_ID, text: resident.text, scope: 'session' }],
      }
    } catch {
      return result
    }
  })

  // /compact-switch off|on|status
  on('command.run', { command: 'compact-switch' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'off' || arg === 'on') {
      await writeSettings($, async () => {
        await save($, { ...await loadSaved($), paused: arg === 'off' })
        if (arg === 'off') await $.state.set(PENDING, null)
      })
    }
    if (arg === 'off') {
      return {
        text:
          '压缩开关已暂停常驻内容与压缩原话恢复。' +
          '这段对话已经发出去的系统提示不变，引擎采用新组装的那份后才撤（什么时候采用见插件 README）。' +
          '/compact-switch on 恢复。',
      }
    }
    if (arg === 'on') {
      return {
        text: '压缩开关已恢复：以后组装系统提示时照常放进去，引擎采用新组装的那份后才进来（什么时候采用见插件 README）。',
      }
    }
    if (arg === '' || arg === 'status') {
      const saved = await loadSaved($)
      const pending = (await $.state.get(PENDING)).value
      return {
        text:
          `压缩开关：${saved.paused ? '已暂停' : '开着'}；${usageLine(await readWatermark($))}；` +
          `角色 ${roleStatus(saved)}；文档 ${saved.docs?.length ? `${saved.docs.length}条` : '未设'}；目标 ${saved.goal ? '已设' : '未设'}；待压 ${pending ? '有' : '无'}`,
      }
    }
    return { text: '用法：/compact-switch off（暂停）、on（恢复）、status（看现状）' }
  })
}
