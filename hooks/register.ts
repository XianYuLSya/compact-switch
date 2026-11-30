// 压缩开关：会话里的 Claude 调 compact 记下要求，插件用定时器代发一条带编号的
// /compact（会话空下来才跑）；压缩钩子见到第一行编号对得上，就在结果末尾原样接上要求留下的话。
// 设置了 goal、board 或 role 任一项的会话，系统提示末尾常驻对应内容；都没设的只加一行通用提示。
// 只读用户指定的看板/角色文件、可选的 ~/.agents/compact-switch/config.json 和自己的 plugin.json，
// 不写文件、不改设置、不给别的会话发消息、不起进程、不联网。
//
// 一条要求一个状态：waiting（记下了，还没代发）→ sent（已代发 /compact）→ compacting
// （压缩钩子认领了）→ 清掉。每一步都读出值和版本、核对编号和阶段，再带 ifVersion 写；
// 写不进说明中间有人改过（新要求、off），这一步就放弃，不重试。
import type { EngineInterface, Register } from 'claude-code'

import type { CompactSwitchPending, CompactSwitchPhase } from '../types'
import {
  HINT,
  buildResident,
  countChars,
  describeParts,
  homeDir,
  joinPath,
  localTime,
} from './resident'

const PENDING = { plugin: 'compact-switch', key: 'pending' } as const
const LAST = { plugin: 'compact-switch', key: 'last' } as const
const LAST_KEEP = { plugin: 'compact-switch', key: 'last-keep-at' } as const
const ERROR = { plugin: 'compact-switch', key: 'error' } as const

const SECTION_ID = 'compact-switch:resident'
const HINT_ID = 'compact-switch:hint'
/** 压缩结果末尾接的那条消息的开头。 */
export const KEEP_MARK = '【压缩前要求原样保留的话】'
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
const DEFAULT_STALE_KEEP_TOKENS = 250_000
const STALE_KEEP_MAX_AGE_MS = 3_600_000
const PHASES: readonly CompactSwitchPhase[] = ['waiting', 'sent', 'compacting']

/**
 * 按会话存在 $.store 里的设置：插件重载、应用重启后还在。
 * 只要设了 goal、role 或 board 任一项，就在系统提示末尾组装对应的常驻段。
 */
type Saved = { goal?: string; role?: string; board?: string; paused: boolean }

const hasResident = (saved: Saved): boolean =>
  saved.goal !== undefined || saved.role !== undefined || saved.board !== undefined

const storeKey = (sessionId: string) => `session:${sessionId}`
const reason = (err: unknown): string =>
  err instanceof Error ? err.message : String(err)

async function loadSaved($: EngineInterface): Promise<Saved> {
  const raw = await $.store.get(storeKey(await $.session.id()))
  const held = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    ...(typeof held.goal === 'string' && held.goal.trim() !== '' ? { goal: held.goal } : {}),
    ...(typeof held.role === 'string' ? { role: held.role } : {}),
    ...(typeof held.board === 'string' ? { board: held.board } : {}),
    paused: held.paused === true,
  }
}

async function save($: EngineInterface, saved: Saved): Promise<void> {
  await $.store.set(storeKey(await $.session.id()), saved)
}

const isAbsolute = (path: string) => /^([A-Za-z]:[\\/]|[\\/])/.test(path)

/**
 * 记下工具给的 goal、role、board（给了才改）。返回新设置，或说明哪里不对。
 */
async function remember(
  $: EngineInterface,
  input: Record<string, unknown>,
): Promise<{ saved: Saved } | { problem: string }> {
  const saved = await loadSaved($)
  let isChanged = false
  if (input.goal !== undefined) {
    const goal = typeof input.goal === 'string' ? input.goal.trim() : ''
    if (goal === '') return { problem: 'goal 要写本会话的核心目标。' }
    saved.goal = goal
    isChanged = true
  }
  if (input.role !== undefined) {
    const role = typeof input.role === 'string' ? input.role.trim() : ''
    if (!/^[A-Za-z0-9_-]+$/.test(role)) {
      return { problem: `role 只能包含字母、数字、下划线或连字符（如 lead、reviewer），收到的是：${String(input.role)}` }
    }
    saved.role = role
    isChanged = true
  }
  if (input.board !== undefined) {
    const board = typeof input.board === 'string' ? input.board.trim() : ''
    if (board === '') return { problem: 'board 要写看板或进度文件的路径（如 docs/STATUS.md）。' }
    saved.board = isAbsolute(board) ? board : joinPath(await $.session.root(), board)
    isChanged = true
  }
  if (isChanged) await save($, saved)
  return { saved }
}

async function usageLine($: EngineInterface): Promise<string> {
  try {
    const { context } = await $.session.usage()
    const window = context.window.toLocaleString('en-US')
    if (context.tokens === undefined) return `用量：还没有读数（新会话或刚压完），窗口 ${window}`
    return `用量：${context.tokens.toLocaleString('en-US')} / ${window} tokens（${context.percent ?? '?'}%）`
  } catch (err) {
    return `用量：读不到（${reason(err)}）`
  }
}

const settingLines = (saved: Saved) => [
  `目标：${saved.goal ?? '未设（调用 compact 或 status 时可传 goal 常驻核心目标）'}`,
  `角色：${saved.role ?? '未报（配置角色目录后可传 role，如 lead、reviewer）'}`,
  `看板：${saved.board ?? '未设（调用 compact 或 status 时可传 board，如 docs/STATUS.md）'}`,
]

function missingLines(parts: { label: string; isRead: boolean; note?: string }[]): string[] {
  return parts
    .filter(part => !part.isRead)
    .map(part => `注意：${part.label}${part.note ? `（${part.note}）` : '读不到'}`)
}

/** 常驻段那几行：设了任一常驻项就列各部分的字数，都没设只说系统提示里那一行提示。 */
async function residentLines($: EngineInterface, saved: Saved, now: number, lead: string): Promise<string[]> {
  if (!hasResident(saved)) {
    return [`${lead}未设置常驻项，不常驻；组装系统提示时只在末尾放一行提示（${countChars(HINT)} 字）`]
  }
  const resident = await buildResident($, { goal: saved.goal, role: saved.role, board: saved.board }, now)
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

async function recordError($: EngineInterface, why: string): Promise<void> {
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

/**
 * 代发一条带编号的 /compact（定时器里跑）。先查暂停，再把 waiting 改成 sent，
 * 改成功了才代发；同一编号只发一次。被拒：记下原因、清掉同一编号，不重试。
 *
 * waiting 改 sent 写冲突时重读：同一编号还在 waiting，说明只是原话被新的 compact
 * 换过（编号不变），照新的那一版再改，直到改成；编号、阶段变了（新要求、off）就不发。
 * 代发参数里的原话取自改成 sent 所依据的那一版。
 *
 * `$.command.run` 返回时压缩已经跑完：返回后同一编号还在，就是压缩钩子没认领（停在 sent）
 * 或收尾没做完（停在 compacting），记下原因（带上命令的输出文字），带版本清掉。
 */
async function sendCompact($: EngineInterface, id: string): Promise<void> {
  try {
    if ((await loadSaved($)).paused) return
    const now = await $.clock.now()
    const moved = await advance($, id, 'waiting', held => ({ ...held, phase: 'sent', sentAt: now }))
    if (moved === undefined) return
    const keep = moved.held.keep
    let output: string | undefined
    try {
      const ran = await $.command.run({ command: 'compact', args: `${tagOf(id)}\n${INSTRUCTIONS_LEAD}${keep}` })
      output = ran.text
    } catch (err) {
      await recordError($, `代发 /compact 被拒：${reason(err)}`)
      await clearSame($, id)
      $.ui.status('压缩开关：代发 /compact 被拒，原因见 status')
      return
    }
    // 命令跑完了：同一编号还在，就收尾（写冲突重读再清，直到清掉或编号变了）
    const cleared = await advance($, id, 'any', () => null)
    if (cleared === undefined) return
    const held = cleared.held
    // 这次压缩里已经记下的具体原因（代发之后记的）保留，后面补上命令输出
    const prior = (await $.state.get(ERROR)).value
    const isPriorOurs = !!prior && held.sentAt !== null && prior.at >= held.sentAt
    const why = isPriorOurs
      ? prior.reason
      : held.phase === 'compacting'
        ? '代发的压缩跑完了，收尾没做完'
        : '代发的 /compact 跑完了，没被认领，原话没接上'
    await recordError($, output ? `${why}（命令输出：${output.trim()}）` : why)
  } catch (err) {
    await recordError($, `代发 /compact 时出错：${reason(err)}`).catch(() => undefined)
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
    await recordError($, '插件重载时见到旧版本留下的要求，认不出，已清掉')
    return
  }
  if (value.phase === 'waiting') {
    scheduleSend($, value.id)
    return
  }
  const cleared = await $.state.set(PENDING, null, { ifVersion: version })
  if (cleared.isSet) await recordError($, '代发后插件重载，结果未确认')
}

const COMPACT_SCHEMA = {
  type: 'object',
  properties: {
    keep: {
      type: 'string',
      description: '压缩后必须原样留下的话（会一字不改接在摘要后面）。',
    },
    goal: {
      type: 'string',
      description: '可选：本会话不可丢失的核心目标；给一次本会话就记住，压缩后常驻在系统提示里。',
    },
    board: {
      type: 'string',
      description: '可选：项目看板或进度文件路径（如 docs/STATUS.md 或 TODO.md），绝对路径或相对会话根目录；给一次本会话就记住。',
    },
    role: {
      type: 'string',
      description:
        '可选：团队角色标识（如 lead、reviewer）。给一次本会话就记住；配合 COMPACT_SWITCH_SKILL_DIR 或 ~/.agents/compact-switch/config.json 常驻入口与角色卡。',
    },
  },
  required: ['keep'],
}

const STATUS_SCHEMA = {
  type: 'object',
  properties: {
    goal: {
      type: 'string',
      description: '可选：本会话核心目标；给了就记住并常驻在系统提示里。',
    },
    board: {
      type: 'string',
      description: '可选：项目看板或进度文件路径（如 docs/STATUS.md 或 TODO.md）；给了就记住并常驻其顶部内容。',
    },
    role: {
      type: 'string',
      description: '可选：团队角色标识（如 lead、reviewer）；给了就记住并常驻入口与角色卡。',
    },
    detail: {
      type: 'boolean',
      description: '为真时再列各类 token 的本地估算（不联网，粗估；精确数看应用自己的 /context）。',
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
      description:
        '压缩开关：让本会话压缩上下文。插件会代发一条 /compact（对话里看得到），等会话空下来就压。' +
        'keep 写压缩后必须原样留下的话，压完会一字不改接在摘要后面；' +
        '可选的 goal（核心目标）、board（进度文档路径如 docs/STATUS.md）和 role（团队角色如 lead、reviewer）给一次就记住，' +
        '只要设了任一项，压缩后组装系统提示时插件会在末尾放入对应常驻原文。只在主对话里用。',
      inputSchema: COMPACT_SCHEMA,
    })
    await $.tool.register({
      name: 'status',
      description:
        '压缩开关的读数：上下文用了多少、自动压缩门槛、核心目标/角色/看板设置、常驻段多大、有没有待压的要求、上次压缩前后各多少、' +
        '本会话 id、插件版本和安装目录。也可顺带设置 goal、board（如 docs/STATUS.md）或 role（如 lead），' +
        '设置后压缩重新组装系统提示时会自动常驻对应内容。只在主对话里用。',
      inputSchema: STATUS_SCHEMA,
    })
    await $.command.register({
      name: 'compact-switch',
      description: '压缩开关：off 暂停，on 恢复，status 看现状',
    })
    try {
      await recover($)
    } catch (err) {
      await recordError($, `插件加载时收拾留下的要求出错：${reason(err)}`).catch(() => undefined)
    }
    return next(e)
  })

  on('tool.call', { tool: 'mcp__compact-switch__compact' }, async ($, e) => {
    if (e.agentId !== undefined) return { deny: MAIN_ONLY }
    const keep = typeof e.keep === 'string' ? e.keep : ''
    if (keep.trim() === '') return { deny: 'keep 必填：写压缩后必须原样留下的话。' }
    if ((await loadSaved($)).paused) {
      return { result: '已暂停（用户用 /compact-switch on 恢复），没有记下这次要求，不会压缩。' }
    }
    const COMPACTING = '正在压，压完再调。这次没有记下。'
    if ((await $.state.get(PENDING)).value?.phase === 'compacting') return { result: COMPACTING }
    const remembered = await remember($, e)
    if ('problem' in remembered) return { deny: remembered.problem }
    const now = await $.clock.now()

    // 有没压完的要求（waiting、sent）：编号不变，只带版本把原话换成新的，不再排定时器、
    // 不代发第二条；compacting 的不记。没有就新建。版本冲突重读一次再按阶段处理。
    let head: string | undefined
    let createdId: string | undefined
    for (let tries = 0; tries < 2 && head === undefined; tries++) {
      const { value, version } = await $.state.get(PENDING)
      if (isKnown(value)) {
        if (value.phase === 'compacting') return { result: COMPACTING }
        const done = await $.state.set(PENDING, { ...value, keep, at: now }, { ifVersion: version })
        if (done.isSet) {
          head =
            '上一条要求还没压，原话已换成这次的，只压一次。' +
            (value.phase === 'sent'
              ? '这条已经代发了：写摘要的说明里还是上一次的原话，接在摘要后面的是这次的。'
              : '')
        }
      } else {
        const pending: CompactSwitchPending = {
          id: crypto.randomUUID(),
          keep,
          at: now,
          phase: 'waiting',
          sentAt: null,
        }
        const done = await $.state.set(PENDING, pending, { ifVersion: version })
        if (done.isSet) {
          head = '已记下：插件会代发一条 /compact（对话里看得到），等会话空下来就压。压完 keep 会原样接在摘要后面。'
          createdId = pending.id
        }
      }
    }
    if (head === undefined) {
      await recordError($, 'compact 工具两次都没写进要求（状态一直在变）')
      return { deny: '待压的要求一直在变，这次没有记下，稍后再调。' }
    }
    try {
      await $.state.set(LAST_KEEP, now)
      await $.state.set(ERROR, null)
      if (createdId !== undefined) scheduleSend($, createdId)
      return {
        result: [
          head,
          await usageLine($),
          ...settingLines(remembered.saved),
          ...(await residentLines($, remembered.saved, now, '常驻段（压缩后组装系统提示时放进去）：')),
        ].join('\n'),
      }
    } catch (err) {
      // 只清本次的要求
      await recordError($, `compact 工具出错：${reason(err)}`).catch(() => undefined)
      if (createdId !== undefined) await clearSame($, createdId).catch(() => undefined)
      return {
        deny:
          createdId !== undefined
            ? `压缩开关内部出错，这次的要求已撤回：${reason(err)}`
            : `压缩开关内部出错，原话已换成这次的，但回话没写完：${reason(err)}`,
      }
    }
  }).catch(async ($, e, next) => {
    await recordError($, `compact 工具出错：${next.error.message ?? next.error.kind}`).catch(() => undefined)
    return { deny: '压缩开关内部出错，原因已记进 status。' }
  })

  on('tool.call', { tool: 'mcp__compact-switch__status' }, async ($, e) => {
    if (e.agentId !== undefined) return { deny: MAIN_ONLY }
    const remembered = await remember($, e)
    if ('problem' in remembered) return { deny: remembered.problem }
    const saved = remembered.saved
    const now = await $.clock.now()
    const lines: string[] = [await usageLine($)]

    // summary 是本地估算，不调计数接口
    let categories: readonly { name: string; tokens: number; kind: string }[] | undefined
    let contextTokens: number | undefined
    try {
      const { context } = await $.session.usage({ breakdown: 'summary' })
      contextTokens = context.tokens
      const b = context.breakdown
      categories = b?.categories
      if (b === undefined) lines.push('自动压缩：读不到（没有细分）')
      else if (!b.isAutoCompactEnabled) lines.push('自动压缩：关')
      else {
        const at = b.autoCompactThreshold
        lines.push(`自动压缩：开，门槛 ${at === undefined ? '未知' : `${at.toLocaleString('en-US')} tokens`}`)
      }
    } catch (err) {
      lines.push(`自动压缩：读不到（${reason(err)}）`)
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
    if ((contextTokens ?? 0) >= DEFAULT_STALE_KEEP_TOKENS) {
      const lastKeepAt = (await $.state.get(LAST_KEEP)).value
      const pendingAt = isKnown(pending) ? pending.at : undefined
      const keepAt = Math.max(lastKeepAt ?? (last?.isOurs ? last.at : -Infinity), pendingAt ?? -Infinity)
      if (now - keepAt >= STALE_KEEP_MAX_AGE_MS) {
        lines.push('⚠️ 预警：当前上下文至少 250,000 tokens，keep 尚未记录或已满 1 小时未刷新。请立即先调用 compact 刷新 keep。')
      }
    }
    if (last) {
      const from = { manual: '/compact', auto: '系统自动', plugin: '插件' }[last.trigger] ?? last.trigger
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
    lines.push(error ? `上次出错：${error.reason}（${localTime(error.at)}）` : '上次出错：无')
    lines.push(`会话 id：${await $.session.id()}`)
    lines.push(`插件版本：${await (loadedVersion ?? pluginVersion($))}`)
    // 只报实际加载的目录和认得出的装法；卸、关的做法在 README，免得照着删掉所有会话共用的那份
    const cfgDir = await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined)
    lines.push(
      `安装目录：${$.plugin.root}（${installKind($.plugin.root, await homeDir($), cfgDir)}；怎么卸、怎么关见插件 README）`,
    )

    if (e.detail === true) {
      const rows = categories?.filter(row => row.kind === 'used') ?? []
      lines.push('各类 token（本地估算，粗估；精确数看应用自己的 /context 或用量读数）：')
      for (const row of rows) lines.push(`- ${row.name}：${row.tokens.toLocaleString('en-US')} tokens`)
      if (rows.length === 0) lines.push('- 读不到')
    }
    return { result: lines.join('\n') }
  }).catch(async ($, e, next) => {
    await recordError($, `status 工具出错：${next.error.message ?? next.error.kind}`).catch(() => undefined)
    return { deny: '压缩开关内部出错，原因已记进 status。' }
  })

  // 压缩：指令第一行是当前要求的编号、阶段是 sent、没暂停，才认领（带版本改成 compacting）。
  // 认领后：被跳过、抛错都清掉同一编号并记下；成功后再查暂停、带版本清掉要求，
  // 两样都成才接原话。其他压缩一律原样放过。
  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined || e.trigger === 'precompute') return next(e)

    let claimed: { id: string; keep: string; version: number } | undefined
    const firstLine = (e.instructions ?? '').split(/\r?\n/, 1)[0]?.trim() ?? ''
    const tagged = TAG_LINE.exec(firstLine)?.[1]
    if (tagged !== undefined) {
      try {
        if (!(await loadSaved($)).paused) {
          // 接上的原话取自认领写入所依据的那一版
          const moved = await advance($, tagged, 'sent', held => ({ ...held, phase: 'compacting' }))
          if (moved !== undefined) claimed = { id: tagged, keep: moved.held.keep, version: moved.version }
        }
      } catch (err) {
        await recordError($, `压缩钩子认领要求时出错：${reason(err)}`).catch(() => undefined)
      }
    }

    let result: Awaited<ReturnType<typeof next>>
    try {
      result = await next(e)
    } catch (err) {
      if (claimed) {
        await recordError($, `代发的压缩出错：${reason(err)}`).catch(() => undefined)
        await clearSame($, claimed.id).catch(() => undefined)
      }
      // 照原样把失败交回；.catch 里的 next(e) 只重放这次的结果，不会再压一次
      throw err
    }

    if (result.skip !== undefined) {
      if (claimed) {
        await recordError($, `代发的压缩被跳过：${result.skip}`).catch(() => undefined)
        await clearSame($, claimed.id).catch(() => undefined)
      }
      return result
    }

    // 收尾：暂停了、或带版本的清除没写进（要求变了），不接原话并记下；
    // 收尾哪一步抛错（接口本身出错），原话照接，留下的 compacting 由代发那边在命令返回后清掉。
    // 只有读暂停、清要求本身抛错才走“原话照接”；写出错记录出错不改变接不接。
    let isAttached = false
    if (claimed) {
      let finishNote: string | undefined
      try {
        const isPaused = (await loadSaved($)).paused
        const cleared = await $.state.set(PENDING, null, { ifVersion: claimed.version })
        isAttached = cleared.isSet && !isPaused
        if (!isAttached) finishNote = '压了，但原话没接上（暂停了，或要求变了）'
      } catch (err) {
        isAttached = true
        finishNote = `压完收尾出错：${reason(err)}（原话照接）`
      }
      if (finishNote !== undefined) await recordError($, finishNote).catch(() => undefined)
    }
    try {
      await $.state.set(LAST, {
        trigger: e.trigger ?? 'manual',
        isOurs: isAttached,
        forId: isAttached && claimed ? claimed.id : null,
        tokensBefore: result.tokensBefore ?? null,
        tokensAfter: result.tokensAfter ?? null,
        at: await $.clock.now(),
      })
    } catch (err) {
      // 记不下读数不影响接原话
      await recordError($, `压缩后记读数出错：${reason(err)}`).catch(() => undefined)
    }
    if (!isAttached || !claimed) return result
    return {
      ...result,
      messages: [...result.messages, { role: 'user', text: `${KEEP_MARK}\n${claimed.keep}`, toolUses: [] }],
    }
  }).catch(($, e, next) => next(e))

  // 系统提示：暂停了什么都不加；未设任何常驻项（goal / board / role）只加一行提示；设了任一项组装对应常驻段。
  on('prompt.compose', async ($, e, next) => {
    const result = await next(e)
    try {
      const saved = await loadSaved($)
      if (saved.paused) return result
      if (!hasResident(saved)) {
        return { sections: [...result.sections, { id: HINT_ID, text: HINT, scope: 'session' }] }
      }
      const resident = await buildResident(
        $,
        { goal: saved.goal, role: saved.role, board: saved.board },
        await $.clock.now(),
      )
      return {
        sections: [...result.sections, { id: SECTION_ID, text: resident.text, scope: 'session' }],
      }
    } catch {
      return result
    }
  })

  // /compact-switch off|on|status
  on('command.run', { command: 'compact-switch' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    const saved = await loadSaved($)
    if (arg === 'off') {
      await save($, { ...saved, paused: true })
      // 暂停就清掉要求，不核版本
      await $.state.set(PENDING, null)
      return {
        text:
          '压缩开关已暂停：工具回“已暂停”，以后组装的系统提示不加常驻段，压缩不接原话。' +
          '这段对话已经发出去的系统提示不变，引擎采用新组装的那份后才撤（什么时候采用见插件 README）。' +
          '/compact-switch on 恢复。',
      }
    }
    if (arg === 'on') {
      await save($, { ...saved, paused: false })
      return {
        text: '压缩开关已恢复：以后组装系统提示时照常放进去，引擎采用新组装的那份后才进来（什么时候采用见插件 README）。',
      }
    }
    if (arg === '' || arg === 'status') {
      const pending = (await $.state.get(PENDING)).value
      return {
        text:
          `压缩开关：${saved.paused ? '已暂停' : '开着'}；${await usageLine($)}；` +
          `目标 ${saved.goal ? '已设' : '未设'}；角色 ${saved.role ?? '未报'}；看板 ${saved.board ?? '未设'}；待压 ${pending ? '有' : '无'}`,
      }
    }
    return { text: '用法：/compact-switch off（暂停）、on（恢复）、status（看现状）' }
  })
}
