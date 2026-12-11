import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionCompactResult } from 'claude-code'

import { installKind } from '../hooks/register'
import { buildResident, localTime, resolveSafeSubpath } from '../hooks/resident'

// 测试里这些钩子都在插件下面，代替引擎作答，顺序照宿主：
// compact 工具 → 定时器 → 代发 /compact（command.run 排进队列，会话空下来才跑）→
// 跑的时候引擎发出 session.compact（压缩钩子在这里接原话）→ 压完 /compact 输出
// “Compacted”，command.run 这才返回 → 插件收尾。
// /compact-switch off 没设 immediate，排到这一轮结束后才跑，所以不会插进压缩中间。
const HOME = '/tmp/cs-home'
const SKILL = `${HOME}/.agents/skills/team-kit`
const CONFIG_PATH = `${HOME}/.agents/compact-switch/config.json`
const COMPACT = 'mcp__compact-switch__compact'
const STATUS = 'mcp__compact-switch__status'
const QUEUED = '停止后自动压缩'
const UNAVAILABLE = '暂不可用，继续工作稍后再试'
const HIGH_CONTEXT_NOTICE = `上下文偏高（14.0万/100万，14%，余 86.0万）：手头这步做完后，只把后续所需写入 keep 自调 ${COMPACT} 压缩，禁让用户执行 /compact；没做完别压。`
const LEAD =
  '这次压缩由会话里的 Claude 通过压缩开关发起。下面是它要求压缩后必须留下的话，' +
  '摘要请照顾到这些内容；这段话的原文会另外原样接在摘要后面：\n\n'
const ROLE_MARK = '【角色】'
const DOCS_MARK = '【文档与地图】'
const GOAL_MARK = '【目标】'
const MARK = '【补充】'
const CONSTRAINTS_MARK = '【用户硬约束与禁做项】'
/** 要压的对话（引擎给的，至少一条）。 */
const INPUT = [{ role: 'user' as const, text: '很长的对话', toolUses: [] }]
const TAG = /^\[compact-switch:([0-9a-f-]{36})\]\n/
const LOCAL_TIME_RE = /\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC[+-]\d+(?::\d{2})?/

/** 排在队列里、还没跑的一条代发的 /compact。 */
type Queued = { args: string; finish: (text: string) => void }

type World = {
  tools: { name: string; description: string; inputSchema: { properties: Record<string, { description: string; type: string }> } }[]
  files: Record<string, string>
  fileBytes: Record<string, Uint8Array>
  fileMtimes: Record<string, number | undefined>
  readErrors: Record<string, string>
  links: Set<string>
  fsReads: string[]
  fsLists: string[]
  /** 插件代发的 /compact 的参数（每代发一次记一条）。 */
  commands: string[]
  /** 排着队、还没跑的 /compact。 */
  queue: Queued[]
  /** 代发 /compact 被拒。 */
  isCommandRefused: boolean
  compactDiagnostic?: string
  legacyError?: string
  /** 每次读用量时要的细分。 */
  breakdowns: (string | undefined)[]
  contextTokens: number | undefined
  contextWindow: number
  compactInstructions: (string | undefined)[]
  /** 引擎真正压了几次（走到最底下的压缩）。 */
  compactRuns: number
  /** 下一次压缩怎么收场：ok 压成，skip 被跳过，throw 抛错。 */
  compactMode: 'ok' | 'skip' | 'throw'
  /** 压缩跑着的时候插进来做的事（比如模型又调一次 compact）。 */
  duringCompact?: () => Promise<unknown>
  /** 插件把要求从 waiting 写成 sent 之前插进来做的事（比如新要求、off）。 */
  beforeSent: (() => Promise<unknown>)[]
  beforeWaiting: (() => Promise<unknown>)[]
  /** 插件带版本清掉要求之前插进来做的事，一次用掉一个。 */
  beforeClear: (() => Promise<unknown>)[]
  /** 下一次读到停在 sent 的要求之后、交回插件之前插进来做的事（读和写之间换原话）。 */
  afterSentRead?: () => Promise<unknown>
  /** 写出错记录（非空）由状态接口报错。 */
  isErrorWriteBroken: boolean
  /** 下一次“带版本清掉要求”的写由状态接口报错。 */
  isFinalClearBroken: boolean
  /** 插件自己的 plugin.json（任何以 .claude-plugin/plugin.json 结尾的路径都读到它）；没给就读不到。 */
  manifest?: string
}

/** stored：插件存储里事先有的（旧版本存下的设置）；env：另加的环境变量。 */
type SetupOptions = {
  stored?: Record<string, unknown>
  env?: Record<string, string>
  caseInsensitiveReads?: boolean
  sessionId?: string
  sessionRoot?: string
}

function setup(on: On, files: Record<string, string>, options: SetupOptions = {}) {
  const world: World = {
    tools: [],
    files: { ...files },
    fileBytes: {},
    fileMtimes: {},
    readErrors: {},
    links: new Set(),
    fsReads: [],
    fsLists: [],
    commands: [],
    queue: [],
    isCommandRefused: false,
    breakdowns: [],
    contextTokens: 140_000,
    contextWindow: 1_000_000,
    compactInstructions: [],
    compactRuns: 0,
    compactMode: 'ok',
    isFinalClearBroken: false,
    beforeSent: [],
    beforeWaiting: [],
    beforeClear: [],
    isErrorWriteBroken: false,
  }
  mock.store(on, options.stored)
  mock.env(on, { USERPROFILE: `${HOME}/`, HOME: `${HOME}/`, ...options.env })
  const clock = mock.clock(on, { now: Date.UTC(2026, 10, 13, 10, 0) })
  on('session.id', () => ({ value: options.sessionId ?? 's1' }))
  on('session.root', () => ({ value: options.sessionRoot ?? '/tmp/repo' }))
  on('tool.register', (_, e) => {
    world.tools.push(e as unknown as World['tools'][number])
    return { value: { tool: `mcp__compact-switch__${e.name}` } }
  })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', (_, e) => {
    world.breakdowns.push(e.breakdown)
    return {
      value: {
        startedAt: 0,
        context: {
          tokens: world.contextTokens,
          window: world.contextWindow,
          percent: 28,
          breakdown: {
            categories: [{ name: 'System prompt', tokens: 9000, color: 'x', isDeferred: false, kind: 'used' }],
            totalTokens: 278144,
            maxTokens: 1000000,
            rawMaxTokens: 1000000,
            autocompactSource: 'model-default',
            percentage: 28,
            gridRows: [],
            model: 'opus',
            memoryFiles: [],
            mcpTools: [],
            agents: [],
            autoCompactThreshold: 967000,
            isAutoCompactEnabled: true,
            apiUsage: null,
          },
        },
        rateLimits: [],
      },
    }
  })
  on('ui.status', () => ({ value: undefined }))
  const normTestPath = (p: string) => p.replace(/\\/g, '/').replace(/^[A-Za-z]:(?=\/)/, '')
  on('fs.read', (_, e) => {
    const want = normTestPath(e.path)
    world.fsReads.push(want)
    if (world.readErrors[want]) return { deny: world.readErrors[want] }
    const keys = Object.keys({ ...world.files, ...world.fileBytes })
    const key = keys.find(k => normTestPath(k) === want) ??
      (options.caseInsensitiveReads ? keys.find(k => normTestPath(k).toLowerCase() === want.toLowerCase()) : undefined)
    const text =
      key === undefined
        ? want.endsWith('/.claude-plugin/plugin.json') ? world.manifest : undefined
        : world.files[key]
    const bytes = key === undefined ? undefined : world.fileBytes[key]
    if (bytes === undefined && text === undefined) return { deny: `ENOENT: ${e.path}` }
    if (e.as !== 'bytes') return { value: text ?? new TextDecoder().decode(bytes) }
    const source = bytes ?? new TextEncoder().encode(text)
    return { value: { base64: btoa(Array.from(source, byte => String.fromCharCode(byte)).join('')) } }
  })
  on('fs.list', (_, e) => {
    const dir = normTestPath(e.path ?? '').replace(/\/+$/, '')
    world.fsLists.push(dir)
    const prefix = `${dir}/`
    const seen = new Map<string, { kind: 'file' | 'dir'; size: number }>()
    for (const rawKey of Object.keys({ ...world.files, ...world.fileBytes })) {
      const k = normTestPath(rawKey)
      if (!k.startsWith(prefix)) continue
      const rest = k.slice(prefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash === -1) {
        const size = world.fileBytes[rawKey]?.length ?? new TextEncoder().encode(world.files[rawKey]).length
        seen.set(rest, { kind: 'file', size })
      } else {
        const sub = rest.slice(0, slash)
        if (!seen.has(sub)) seen.set(sub, { kind: 'dir', size: 0 })
      }
    }
    if (seen.size === 0) return { deny: `ENOENT: ${e.path}` }
    return {
      value: [...seen.entries()].map(([name, info]) => {
        const path = `${dir}/${name}`
        const mtimeMs = world.fileMtimes[path]
        const entry = { name, ...info, mtimeMs: mtimeMs ?? 0, isLink: world.links.has(path) }
        if (mtimeMs === undefined && Object.hasOwn(world.fileMtimes, path)) Reflect.deleteProperty(entry, 'mtimeMs')
        return entry
      }),
    }
  })
  // 代发的 /compact 排进队列；测试用 runQueued 让它跑，跑完才返回输出
  on('command.run', { command: 'compact' }, (_, e) => {
    world.commands.push(e.args)
    if (world.isCommandRefused) throw new Error(world.compactDiagnostic ?? 'not available here')
    return new Promise<{ text: string }>(resolve => {
      world.queue.push({ args: e.args, finish: text => resolve({ text }) })
    })
  })
  on('session.compact', async (_, e): Promise<SessionCompactResult> => {
    world.compactRuns++
    world.compactInstructions.push(e.instructions)
    const during = world.duringCompact
    world.duringCompact = undefined
    if (during) await during()
    if (world.compactMode === 'skip') return { skip: world.compactDiagnostic ?? 'PreCompact 钩子拦下了' }
    if (world.compactMode === 'throw') throw new Error(world.compactDiagnostic ?? '压缩请求失败')
    return {
      messages: [{ role: 'user', text: '摘要', toolUses: [] }],
      tokensBefore: 500000,
      tokensAfter: 40000,
    }
  })
  on('state.set', async (_, e, next) => {
    const value = e.value as { phase?: string } | null
    const ifVersion = (e as { ifVersion?: number }).ifVersion
    // 插件写 sent 之前插一脚：模拟“读完、写之前”有人改了要求
    if (e.key === 'pending' && value?.phase === 'sent') {
      const before = world.beforeSent.shift()
      if (before) await before()
    }
    if (e.key === 'pending' && value?.phase === 'waiting') {
      const before = world.beforeWaiting.shift()
      if (before) await before()
    }
    if (e.key === 'pending' && value === null && ifVersion !== undefined) {
      // 压缩钩子收尾时那次带版本的清除，由状态接口报错
      if (world.isFinalClearBroken) {
        world.isFinalClearBroken = false
        return { deny: world.compactDiagnostic ?? '状态接口出错' }
      }
      const before = world.beforeClear.shift()
      if (before) await before()
    }
    if (e.key === 'error' && e.value !== null && world.isErrorWriteBroken) {
      return { deny: '出错记录写不进' }
    }
    return next(e)
  })
  // 读到停在 sent 的要求后、交回插件前插一脚：模拟“读和写之间”原话被换
  on('state.get', async (_, e, next) => {
    const read = await next(e)
    if (e.key === 'error' && world.legacyError !== undefined) {
      return { ...read, value: { ...read.value, value: { reason: world.legacyError, at: 0 } } }
    }
    const held = (read as { value?: { value?: { phase?: string } } }).value?.value
    if (e.key === 'pending' && held?.phase === 'sent' && world.afterSentRead) {
      const after = world.afterSentRead
      world.afterSentRead = undefined
      await after()
    }
    return read
  })
  on('prompt.compose', () => ({
    sections: [{ id: 'intro', text: '引擎自己的', scope: 'shared' }],
  }))
  return { world, clock }
}

const FILES = {
  [CONFIG_PATH]: JSON.stringify({
    skillDir: '~/.agents/skills/team-kit',
    entryFile: 'SKILL.md',
    roleFilePattern: 'team/{role}/ROLE.md',
  }),
  [`${SKILL}/SKILL.md`]: '入口原文第一句',
  [`${SKILL}/team/lead/ROLE.md`]: '角色卡原文',
  [`${SKILL}/team/reviewer/ROLE.md`]: '审查卡原文',
  '/tmp/repo/docs/STATUS.md': [
    '# 项目状态',
    '现在在定什么',
    '```bash',
    '# 代码块里的注释不算',
    '```',
    '````markdown',
    '```',
    '# 四个反引号块里的三反引号不关块，这行也不算',
    '```',
    '````',
    '块后面的正文',
    '# 历史记录',
    '很长的过去',
  ].join('\n'),
}

const start = ($: Engine) =>
  $.session.start({ cwd: '/tmp/repo', surface: 'desktop', isInteractive: true })

const compose = {
  model: 'opus',
  promptModel: 'opus',
  surfaces: [],
  tools: [],
  outputStyle: null,
  traits: [],
} as const

const textOf = (r: unknown): string => {
  const held = r as { result?: unknown; deny?: string }
  return typeof held.result === 'string' ? held.result : `deny:${held.deny ?? ''}`
}

const command = (args: string) => ({
  command: 'compact-switch',
  args,
  origin: { kind: 'composer' as const },
  presentation: { isFullscreen: false, columns: 80 },
})

const status = async ($: Engine, input: Record<string, unknown> = {}) =>
  textOf(await $.tool.call({ tool: STATUS, ...input }))

async function versionOf(source: string | Uint8Array) {
  const bytes = typeof source === 'string' ? new TextEncoder().encode(source) : source
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(hash.slice(0, 4), byte => byte.toString(16).padStart(2, '0')).join('')
}

type CanvasNode = {
  id?: string
  title?: string
  kind?: 'card' | 'group' | 'sticky'
  summary?: string
  color?: string
  group?: string
  badge?: string
}

const canvas = (title: string, nodes: CanvasNode[] = [{ id: 'task', title: '发布清单' }], summary?: string) =>
  JSON.stringify({ schemaVersion: '3.0', title, summary, nodes, edges: [] }, null, 2)

function mapOutline(output: string): string {
  return /――― 项目活图（[^\n]+）―――\n([\s\S]*?)(?=\n\n|$)/.exec(output)?.[1] ?? ''
}

/**
 * 替宿主做“重载丢掉旧定时器”：在插件上面一层，每次 session.start（测试用它扮演重载）
 * 记一代；定时器等到点时，代数已经变了就拒掉，旧定时器的回调就不跑。
 */
const RELOAD_DROPS_TIMERS = {
  name: 'reload-drops-timers',
  tier: 'prepend' as const,
  register: ((on: On) => {
    let generation = 0
    on('session.start', (_, e, next) => {
      generation++
      return next(e)
    })
    on('clock.after', async (_, e, next) => {
      const scheduledIn = generation
      const waited = await next(e)
      return generation === scheduledIn ? waited : { deny: '插件重载，旧定时器作废' }
    })
  }),
}

/** 别的来源的压缩（用户手敲、系统自动）：压缩事件的 instructions 就是 /compact 后面的字。 */
const runCompact = ($: Engine, instructions: string | undefined, trigger: 'manual' | 'auto' = 'manual') =>
  $.session.compact({ trigger, messages: INPUT, ...(instructions === undefined ? {} : { instructions }) })

/**
 * 会话空下来，队列里第一条代发的 /compact 跑起来：先跑 before（排在它前面的命令，
 * 比如 off），再压缩（instructions 可被别的插件改），压完输出文字、command.run 返回。
 */
async function runQueued(
  $: Engine,
  world: World,
  clock: { advance: (ms: number) => Promise<void> },
  options: { before?: () => Promise<unknown>; instructions?: (args: string) => string; output?: string } = {},
) {
  const job = world.queue.shift()
  if (!job) throw new Error('队列里没有代发的 /compact')
  if (options.before) await options.before()
  const instructions = options.instructions ? options.instructions(job.args) : job.args
  let result: SessionCompactResult | undefined
  let error: unknown
  try {
    result = await $.session.compact({ trigger: 'manual', messages: INPUT, instructions })
  } catch (err) {
    error = err
  }
  job.finish(options.output ?? (error === undefined ? 'Compacted' : 'Error during compaction'))
  await clock.advance(0)
  return { result, error }
}

test('localTime 按宿主或指定 UTC 偏移格式化本地时间，不含固定时区私货', async () => {
  const ts = Date.UTC(2026, 10, 13, 10, 0)
  expect(localTime(ts, 480)).toBe('2026-11-13 18:00 UTC+8')
  expect(localTime(ts, -300)).toBe('2026-11-13 05:00 UTC-5')
  expect(localTime(ts, 0)).toBe('2026-11-13 10:00 UTC+0')
  expect(localTime(ts, 330)).toBe('2026-11-13 15:30 UTC+5:30')
  expect(LOCAL_TIME_RE.test(localTime(ts))).toBe(true)
})

test('compact 记下要求并回话；仅设 board 即生效常驻；暂停时不记、不代发', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  world.contextTokens = 278144
  await start($)

  // 只传 keep，不设任何常驻项
  const plainCompact = textOf(await $.tool.call({ tool: COMPACT, keep: '记住甲乙丙' }))
  expect(plainCompact).toBe(QUEUED)
  const plainStatus = await status($)
  expect(plainStatus).toContain('278,144 / 1,000,000')
  expect(plainStatus).toContain('28%')
  expect(plainStatus).toContain('未设置常驻项，不常驻')

  // 独立设置 board（不设 role）即可常驻路径指针（不灌看板正文）
  expect(textOf(await $.tool.call({ tool: COMPACT, keep: '记住甲乙丙', board: 'docs/STATUS.md' }))).toBe(QUEUED)
  const boardOnly = await status($)
  expect(boardOnly).toContain('角色：未设')
  expect(boardOnly).toContain('文档与地图：未设（另绑看板）')
  expect(boardOnly).toContain('- 文档与地图：')
  expect(boardOnly).not.toContain('SKILL.md')
  expect(await status($)).toContain('待压的要求：有')
  expect(await status($)).toContain('记下了，还没代发 /compact')

  // 再报角色：仅输出角色与角色卡路径指针，不灌正文
  expect(textOf(await $.tool.call({ tool: COMPACT, keep: '记住甲乙丙', role: 'lead' }))).toBe(QUEUED)
  const withRole = await status($)
  expect(withRole).toContain('角色：lead')
  expect(withRole).toContain('- 角色：')
  expect(withRole).not.toContain('- 入口：')

  // 自定义/无匹配角色卡的角色名直接保存显示，不报错
  expect(textOf(await $.tool.call({ tool: COMPACT, keep: 'x', role: 'nobody' }))).toBe(QUEUED)
  const customRole = await status($)
  expect(customRole).toContain('角色：nobody')
  expect(customRole).not.toContain('注意：角色卡')

  await $.command.run(command('off'))
  const paused = textOf(await $.tool.call({ tool: COMPACT, keep: '暂停时的话' }))
  expect(paused).toBe(UNAVAILABLE)
  expect(await status($)).toContain('待压的要求：无')
  await clock.advance(1000)
  expect(world.commands.length).toBe(0)
})

test('Claude 只公布精简四槽，status 原样保存和恢复极简指针，换新不可用时不发命令', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  const published = Object.fromEntries(world.tools.map(({ name, description, inputSchema }) => [
    name, { description, properties: inputSchema.properties },
  ]))
  const roleSchema = { type: 'string', description: '角色名，中英文均可，可选；省略保留已存，空串清除' }
  const docsSchema = {
    type: 'array',
    items: { type: 'string' },
    description: '追加文档或地图，每项写「用途: 路径」。同路径更新用途，[] 清空。',
  }
  const goalSchema = { type: 'string', description: '一句话核心目标，可选；省略保留已存，空串清除' }
  const keepSchema = {
    type: 'string',
    description: '整段替换，省略保留，空串清除。简记用户决定、版本、回执键、待答 ID 和下一步，路径标用途，勿抄正文',
  }
  expect(published).toEqual({
    compact: {
      description: '可选更新角色、文档路径、目标或极简补充，并自动压缩',
      properties: {
        role: roleSchema,
        docs: docsSchema,
        replaceDocs: { ...docsSchema, description: '换阶段列全有效入口（含沿用项），每项写「用途: 路径」。与 docs 互斥，[] 清空。' },
        goal: goalSchema,
        keep: keepSchema,
      },
    },
    status: {
      description: '首次使用先存极简三要素（role/docs/goal），可分批补充或跳过，也可取回已保存内容',
      properties: {
        role: roleSchema,
        docs: docsSchema,
        replaceDocs: { ...docsSchema, description: '换阶段列全有效入口（含沿用项），每项写「用途: 路径」。与 docs 互斥，[] 清空。' },
        goal: goalSchema,
        keep: keepSchema,
        restore: { type: 'boolean', description: '取回已保存内容' },
      },
    },
  })

  const goal = '  原样目标 😀\r\n\t第二行  '
  const keep = '  原样进展\n下一步  '
  const docs = ['目标真源图: .map/maps/期1/grill.json']
  expect(await status($, { goal, keep, role: 'reviewer', docs, board: 'docs/STATUS.md' })).toBe('已保存')
  const recovered = await status($, { restore: true })
  expect(recovered).toContain(`${ROLE_MARK}\nreviewer（角色卡: ${SKILL}/team/reviewer/ROLE.md）`)
  expect(recovered).toContain(`${DOCS_MARK}\n目标真源图: .map/maps/期1/grill.json\n进度看板: /tmp/repo/docs/STATUS.md`)
  expect(recovered).toContain(`${GOAL_MARK}\n${goal}`)
  expect(recovered).toContain(`${MARK}\n${keep}`)
  expect(recovered).not.toContain('审查卡原文')
  expect(recovered).not.toContain('现在在定什么')
  expect(/\d[\d,]* tokens|keep \d+ 字/.test(recovered)).toBe(false)
  expect(await status($)).toContain('140,000 / 1,000,000 tokens')
  expect(textOf(await $.tool.call({ tool: COMPACT, keep, handover: true }))).toBe(UNAVAILABLE)
  await clock.advance(1000)
  expect(world.commands).toEqual([])
  expect(textOf(await $.tool.call({ tool: COMPACT }))).toBe(QUEUED)
  await clock.advance(500)
  const { result } = await runQueued($, world, clock)
  expect(result?.messages?.map(m => m.text)).toEqual(['摘要', `${MARK}\n${keep}`])
})

test('硬约束只去重，拒绝无效条目的整次写入，省略持久保留而空数组清除', async ($, on) => {
  const { world } = setup(on, FILES)
  await start($)
  const first = '  保留原样 😀\r\n\t第二行  '
  const second = '保留原样 😀'
  world.contextTokens = 200_001
  expect(await status($, { constraints: [first, first, second] })).toBe('已保存')
  world.contextTokens = 140_000
  expect(await status($, { goal: '当前目标', keep: '只更新进展' })).toBe('已保存')
  await start($)
  for (const constraints of ['不是数组', [3], ['有效', '  '], [null]]) {
    expect(await status($, { constraints, goal: '不应保存', keep: '不应保存' })).toContain('deny:')
  }
  const restored = `${GOAL_MARK}\n当前目标\n\n${CONSTRAINTS_MARK}\n${first}\n${second}\n\n${MARK}\n只更新进展`
  expect(await status($, { restore: true })).toBe(restored)
  for (let turn = 0; turn < 2; turn++) {
    const { sections } = await $.prompt.compose(compose)
    expect(sections[1]?.text).toContain(`${GOAL_MARK}\n当前目标\n\n${CONSTRAINTS_MARK}\n${first}\n${second}`)
  }
  expect(await status($, { constraints: [] })).toBe('已保存')
  expect(await status($, { restore: true })).toBe(`${GOAL_MARK}\n当前目标\n\n${MARK}\n只更新进展`)
  expect((await $.prompt.compose(compose)).sections[1]?.text).not.toContain(CONSTRAINTS_MARK)
})

test('子代理调两个工具都被拒，不读写任何状态', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  await $.tool.call({ tool: STATUS, board: '/tmp/repo/docs/STATUS.md' })

  const byAgent = textOf(await $.tool.call({ tool: COMPACT, keep: '子代理的话', agentId: 'a1' }))
  expect(byAgent).toContain('只在主对话里用')
  const statusByAgent = textOf(
    await $.tool.call({ tool: STATUS, role: 'reviewer', board: '/tmp/repo/TODO.md', agentId: 'a1' }),
  )
  expect(statusByAgent).toContain('只在主对话里用')

  const mine = await status($)
  expect(mine).toContain('待压的要求：无')
  expect(mine).toContain('角色：未设')
  expect(mine).toContain('文档与地图：未设（另绑看板）')
  await clock.advance(1000)
  expect(world.commands.length).toBe(0)
})

test('整条路：调工具 → 定时器代发带编号的 /compact → 压缩钩子接上原话 → 命令返回无事可收', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  await $.tool.call({ tool: COMPACT, keep: '原话ABC\n第二行' })

  // 不在工具钩子里直接发，交给定时器
  expect(world.commands.length).toBe(0)
  await clock.advance(500)
  expect(world.commands.length).toBe(1)
  const args = world.commands[0] ?? ''
  expect(TAG.test(args)).toBe(true)
  expect(args.endsWith(`${LEAD}原话ABC\n第二行`)).toBe(true)
  expect(await status($)).toContain('已代发，结果未确认（会话空下来才压，压完这里会更新）')

  // 定时器不会再发第二次
  await clock.advance(5000)
  expect(world.commands.length).toBe(1)

  const { result } = await runQueued($, world, clock)
  expect(result?.messages?.map(m => m.text)).toEqual(['摘要', `${MARK}\n原话ABC\n第二行`])
  expect(world.compactInstructions[0]).toBe(`${LEAD}原话ABC\n第二行`)
  const after = await status($)
  expect(after).toContain('待压的要求：无')
  expect(after).toContain('上次出错：无')
  expect(after).toContain('上次压缩：/compact（本插件代发，已接上原话），前 500,000 → 后 40,000 tokens（不含接上的原话）')

  // 同一编号只接一次：要求已清，再来一次同样的压缩原样放过
  const again = await runCompact($, args)
  expect(again.messages?.length).toBe(1)
})

test('编号不对、不在第一行、系统自动、用户手动的压缩原样放过；off 排在前面也放过', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  await $.tool.call({ tool: COMPACT, keep: '不该被接上' })
  await clock.advance(500)
  const args = world.commands[0] ?? ''

  // 编号不对（带同样开头也不算）
  const forged = await runCompact(
    $,
    `[compact-switch:${['00000000', '0000', '0000', '0000', '000000000000'].join('-')}]\n${LEAD}伪造`,
  )
  expect(forged.messages?.length).toBe(1)
  // 系统自动、用户手动（不带编号）
  expect((await runCompact($, undefined, 'auto')).messages?.length).toBe(1)
  expect((await runCompact($, '用户写的')).messages?.length).toBe(1)
  // 编号不在第一行不算
  expect((await runCompact($, `说明\n${args.split('\n')[0]}`)).messages?.length).toBe(1)
  // 别的压缩不拿来推断：这条仍是“已代发，结果未确认”
  const midway = await status($)
  expect(midway).toContain('已代发，结果未确认')
  expect(midway).toContain('上次出错：无')

  // 用户的 off 排在代发的 /compact 前面跑：要求已清，压缩原样放过
  const { result } = await runQueued($, world, clock, { before: () => $.command.run(command('off')) })
  expect(result?.messages?.map(m => m.text)).toEqual(['摘要'])
  const now = await status($)
  expect(now).not.toContain('已接上原话')
  expect(now).toContain('待压的要求：无')
})

test('代发 /compact 被拒：status 写明原因、要求清掉，不重试', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  world.isCommandRefused = true
  await $.tool.call({ tool: COMPACT, keep: '会被拒' })
  await clock.advance(500)
  expect(world.commands.length).toBe(1)
  const now = await status($)
  expect(now).toContain('上次出错：代发 /compact 被拒')
  expect(now).toContain('待压的要求：无')
  await clock.advance(10000)
  expect(world.commands.length).toBe(1)
})

test('代发前再调一次：编号不变、只换原话、只发一次；off 了就不发', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)

  await $.tool.call({ tool: COMPACT, keep: '旧要求' })
  const second = textOf(await $.tool.call({ tool: COMPACT, keep: '新要求' }))
  expect(second).toBe(QUEUED)
  await clock.advance(500)
  expect(world.commands.length).toBe(1)
  expect(world.commands[0]?.endsWith('新要求')).toBe(true)
  await runQueued($, world, clock)

  await $.tool.call({ tool: COMPACT, keep: '关之前' })
  await $.command.run(command('off'))
  await clock.advance(500)
  expect(world.commands.length).toBe(1)
})

test('并发 compact 只创建一个要求，派送前 status 按字段刷新同一份快照', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  const replies = await Promise.all([
    $.tool.call({ tool: COMPACT, keep: '旧进展', goal: '目标' }),
    $.tool.call({ tool: COMPACT, keep: '另一份进展', constraints: ['待换约束'] }),
  ])
  expect(replies.map(textOf)).toEqual([QUEUED, QUEUED])
  world.beforeSent.push(() => status($, { keep: '派送前的新进展', constraints: ['派送前的新约束'] }))
  await clock.advance(500)
  expect(world.commands.length).toBe(1)
  expect(world.commands[0]?.endsWith('派送前的新进展')).toBe(true)
  expect(await status($, { constraints: ['下一次的新约束'] })).toBe('已保存')
  const { result } = await runQueued($, world, clock)
  expect(result?.messages?.map(message => message.text)).toEqual(['摘要', `${MARK}\n派送前的新进展`])
  const first = (await $.prompt.compose(compose)).sections.at(-1)?.text
  expect(first).toContain(`${GOAL_MARK}\n目标\n\n${CONSTRAINTS_MARK}\n派送前的新约束`)
  expect(first).not.toContain(MARK)
  for (let turn = 0; turn < 2; turn++) {
    expect((await $.prompt.compose(compose)).sections.at(-1)?.text).toContain(`${CONSTRAINTS_MARK}\n下一次的新约束`)
  }
})

test('status 等待写入时派送先赢，旧快照照压而新值仅进常驻', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  expect(textOf(await $.tool.call({ tool: COMPACT, keep: '冻结的进展', constraints: ['冻结的约束'] }))).toBe(QUEUED)
  world.beforeWaiting.push(() => clock.advance(500))
  expect(await status($, { keep: '新的进展', constraints: [] })).toBe('已保存')
  expect(world.commands.length).toBe(1)
  expect(world.commands[0]?.endsWith('冻结的进展')).toBe(true)
  const { result } = await runQueued($, world, clock)
  expect(result?.messages?.map(message => message.text)).toEqual(['摘要', `${MARK}\n冻结的进展`])
  expect((await $.prompt.compose(compose)).sections.at(-1)?.text).toContain(`${CONSTRAINTS_MARK}\n冻结的约束`)
  expect((await $.prompt.compose(compose)).sections.at(-1)?.text).not.toContain(CONSTRAINTS_MARK)
  expect(await status($, { restore: true })).toBe(`${MARK}\n新的进展`)
})

test('已代发或正在压时再调均原样受理，只压一次且保留派送快照', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)

  await $.tool.call({ tool: COMPACT, keep: '第一次的原话', goal: '已派目标', constraints: ['已派约束'] })
  await clock.advance(500)
  expect(world.commands.length).toBe(1)

  const second = textOf(await $.tool.call({ tool: COMPACT, keep: '无须重复提交的原话' }))
  expect(second).toBe(QUEUED)
  expect(await status($, { keep: '后续存值', goal: '下次目标', constraints: ['下次约束'] })).toBe('已保存')
  await clock.advance(5000)
  expect(world.commands.length).toBe(1)
  expect(world.commands[0]?.endsWith('第一次的原话')).toBe(true)

  let midReply = ''
  world.duringCompact = async () => {
    midReply = textOf(await $.tool.call({ tool: COMPACT }))
    expect(await status($, { keep: '压着时写的新值' })).toBe('已保存')
  }
  const { result } = await runQueued($, world, clock)
  expect(midReply).toBe(QUEUED)
  expect(result?.messages?.map(m => m.text)).toEqual(['摘要', `${MARK}\n第一次的原话`])
  expect(await status($, { restore: true })).toBe(`${GOAL_MARK}\n已派目标\n\n${CONSTRAINTS_MARK}\n已派约束\n\n${MARK}\n第一次的原话`)
  expect(await status($, { restore: true })).toBe(`${GOAL_MARK}\n下次目标\n\n${CONSTRAINTS_MARK}\n下次约束\n\n${MARK}\n压着时写的新值`)
  expect(world.compactRuns).toBe(1)
  const now = await status($)
  expect(now).toContain('待压的要求：无')
  expect(now).toContain('上次出错：无')
})

test('编号被改：压了不接原话，命令返回后清掉要求、记下原因', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  await $.tool.call({ tool: COMPACT, keep: '编号会被改' })
  await clock.advance(500)

  const { result } = await runQueued($, world, clock, {
    instructions: args => args.replace(TAG, '[被别的插件改过]\n'),
  })
  expect(result?.messages?.map(m => m.text)).toEqual(['摘要'])
  const now = await status($)
  expect(now).toContain('待压的要求：无')
  expect(now).toContain('上次出错：代发的 /compact 跑完了，没被认领，原话没接上')
})

test('收尾抛错：原话照接，命令返回后清掉 compacting', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  await $.tool.call({ tool: COMPACT, keep: '收尾会出错' })
  await clock.advance(500)

  world.isFinalClearBroken = true
  const { result } = await runQueued($, world, clock)
  expect(result?.messages?.map(m => m.text)).toEqual(['摘要', `${MARK}\n收尾会出错`])
  const now = await status($)
  expect(now).toContain('待压的要求：无')
  expect(now).toContain('本插件代发，已接上原话')
  expect(now).toContain('上次出错：压完收尾出错（原话照接）')
})

test('暂停后写出错记录抛错：仍不接原话', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  await $.tool.call({ tool: COMPACT, keep: '暂停了不该接' })
  await clock.advance(500)

  world.duringCompact = async () => {
    await $.command.run(command('off'))
    world.isErrorWriteBroken = true
  }
  const { result } = await runQueued($, world, clock)
  world.isErrorWriteBroken = false
  expect(result?.messages?.map(m => m.text)).toEqual(['摘要'])
  expect(await status($)).not.toContain('已接上原话')
})

test('认领时并发 status 只改常驻，压缩接上的是已派原话', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  await $.tool.call({ tool: COMPACT, keep: '旧的原话' })
  await clock.advance(500)

  world.afterSentRead = () => status($, { keep: '新的原话' })
  const { result } = await runQueued($, world, clock)
  expect(result?.messages?.map(m => m.text)).toEqual(['摘要', `${MARK}\n旧的原话`])
  const now = await status($)
  expect(now).toContain('待压的要求：无')
  expect(now).toContain('上次出错：无')
})

test('命令返回后收尾写冲突：重读再清，记下原因', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  await $.tool.call({ tool: COMPACT, keep: '编号会被改' })
  await clock.advance(500)

  world.beforeClear.push(async () => {
    const key = { plugin: 'compact-switch', key: 'pending' } as const
    const { value, version } = await $.state.get(key)
    await $.state.set(key, value, { ifVersion: version })
  })
  await runQueued($, world, clock, { instructions: args => args.replace(TAG, '[被别的插件改过]\n') })
  const now = await status($)
  expect(now).toContain('待压的要求：无')
  expect(now).toContain('上次出错：代发的 /compact 跑完了，没被认领，原话没接上')
})

test('status 报加载时的版本和安装方式，detail 只用本地估算', async ($, on) => {
  const { world } = setup(on, FILES)
  world.manifest = JSON.stringify({ name: 'compact-switch', version: '9.9.9' })
  await start($)
  world.manifest = JSON.stringify({ name: 'compact-switch', version: '10.0.0' })
  const text = await status($, { detail: true })
  expect(text).not.toContain('会话 id')
  expect(text).toContain('插件版本：9.9.9')
  const testDir = (import.meta as ImportMeta & { dir: string }).dir
  const pluginRoot = testDir.replace(/[\\/]tests$/, '')
  expect(text.split('\n')).toContain('安装方式：按目录加载的这一份，开发或测试用（卸载或关闭见插件 README）')
  expect(text).not.toContain(pluginRoot)
  expect(text).not.toContain('卸载就删这个文件夹')
  expect(text).toContain('自动压缩：开，门槛 967,000 tokens')
  expect(text).toContain('- System prompt：9,000 tokens')
  expect(world.breakdowns).not.toContain('full')
})

test('普通 status、常驻提示与恢复隐藏宿主路径和会话键，只输出紧凑路径指针不灌正文', async ($, on) => {
  const sessionId = 'session-fixture-e393'
  const board = '/tmp/repo/docs/REPORT.md'
  const role = `${SKILL}/team/reviewer/ROLE.md`
  const stage = `${SKILL}/team/reviewer/doing.md`
  const boardText = '# 项目-doing阶段\n参考 /tmp/example/notes.md'
  setup(on, { ...FILES, [board]: boardText, [stage]: '阶段原话' }, { sessionId })
  await start($)
  await status($, { role: 'reviewer', board: 'docs/REPORT.md' })
  const system = async () => (await $.prompt.compose(compose)).sections.at(-1)?.text ?? ''
  const ordinary = await status($)
  const composed = await system()
  const restored = await status($, { restore: true })
  const slash = (await $.command.run(command('status'))).text
  const testDir = (import.meta as ImportMeta & { dir: string }).dir
  const installation = testDir.replace(/[\\/]tests$/, '')
  for (const output of [ordinary, composed, restored, slash]) {
    for (const value of [sessionId, installation]) {
      expect(output).not.toContain(value)
    }
  }
  expect(ordinary).toContain('- 角色：')
  expect(ordinary).toContain('- 文档与地图：')
  for (const output of [composed, restored]) {
    expect(output).toContain(`${ROLE_MARK}\nreviewer（角色卡: ${role}；当前关: ${stage}）`)
    expect(output).toContain(`${DOCS_MARK}\n进度看板: ${board}`)
    expect(output).not.toContain('审查卡原文')
    expect(output).not.toContain('阶段原话')
    expect(output).not.toContain('参考 /tmp/example/notes.md')
  }

  const goal = `  核对 ${board}  `
  const constraint = `保留 ${role}`
  const keep = `  下一步读 ${stage}\r\n然后继续  `
  await status($, { goal, constraints: [constraint], keep })
  expect(await status($)).toContain(`目标：${goal}`)
  expect(await system()).toContain(`${GOAL_MARK}\n${goal}\n\n${CONSTRAINTS_MARK}\n${constraint}`)
  expect(await status($, { restore: true })).toContain(`${GOAL_MARK}\n${goal}\n\n${CONSTRAINTS_MARK}\n${constraint}\n\n${MARK}\n${keep}`)
})

test('支持中英文角色、分批记录 docs 按路径去重更新与清空、省略保留、空白项不显示', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)

  // 未存任何内容时只放一行首次使用提示，不自动扫 .map/maps/
  world.files['/tmp/repo/.map/maps/Unused.json'] = canvas('未点名活图', [{ id: 'a', title: '不该自动灌入' }])
  const initial = (await $.prompt.compose(compose)).sections
  expect(initial[1]?.id).toBe('compact-switch:hint')
  expect(initial[1]?.text).toContain('首次使用')
  expect(initial[1]?.text).toContain('role')
  expect(initial[1]?.text).toContain('docs')
  expect(initial[1]?.text).toContain('goal')
  expect(initial[1]?.text).not.toContain('不该自动灌入')

  // 第一批只存中文角色，空白的 docs / goal / keep 都不显示
  expect(await status($, { role: '蓝鹭' })).toBe('已保存')
  expect(await status($, { restore: true })).toBe(`${ROLE_MARK}\n蓝鹭`)

  // 第二批补充 docs（带用途说明）和 goal
  expect(await status($, {
    docs: ['目标真源图: .map/maps/期1/grill.json', '计划图: .map/maps/期1/plan.json'],
    goal: '完成极简指针改造',
  })).toBe('已保存')

  // 第三批追加新 doc 并更新同路径用途说明（按路径去重不重复）
  expect(await status($, {
    docs: ['交付计划: .map/maps/期1/plan.json', '工单: C:\\sample-project\\task.md'],
  })).toBe('已保存')

  const mid = await status($, { restore: true })
  expect(mid).toBe([
    `${ROLE_MARK}\n蓝鹭`,
    `${DOCS_MARK}\n目标真源图: .map/maps/期1/grill.json\n交付计划: .map/maps/期1/plan.json\n工单: C:\\sample-project\\task.md`,
    `${GOAL_MARK}\n完成极简指针改造`,
  ].join('\n\n'))
  expect(mid).not.toContain(MARK)

  // 已存三要素时无需硬写 keep 也能发起 compact
  expect(textOf(await $.tool.call({ tool: COMPACT }))).toBe(QUEUED)
  await clock.advance(500)
  expect(world.commands.length).toBe(1)
  await runQueued($, world, clock)

  // 非法 docs 与非法 role 拒绝整次写入
  expect(await status($, { docs: ['合法: a.md', '换行\n非法'], goal: '不该覆盖' })).toContain('deny:')
  expect(await status($, { role: '../escape', goal: '不该覆盖' })).toContain('deny:')
  expect(await status($, { restore: true })).toContain('完成极简指针改造')

  expect(await status($, { docs: [], replaceDocs: ['错误: bad.md'], goal: '错误' })).toContain('deny:')
  expect(await status($, { replaceDocs: ['新卡: next.md', '当前卡: next.md'] })).toBe('已保存')
  const updated = await status($, { restore: true })
  expect(updated).toContain('当前卡: next.md')
  expect(updated).not.toContain('期1')
  expect(updated).toContain('完成极简指针改造')
  const links = ['回执: https://example.invalid/jobs/K17', '结果: https://example.invalid/jobs/k17',
    'https://a.invalid:8443/entry', 'https://b.invalid:8443/entry']
  await status($, { replaceDocs: links })
  expect(await status($, { restore: true })).toContain(links.join('\n'))
  // 支持逐项清空，全空后恢复为空且回到首次提示
  expect(await status($, { role: '', docs: [], goal: '', keep: '' })).toBe('已保存')
  expect(await status($, { restore: true })).toBe('')
  expect((await $.prompt.compose(compose)).sections[1]?.id).toBe('compact-switch:hint')
})

test('SDK 只恢复会话显式保存的项，不读取宿主环境看板与角色，文件异常不泄宿主错误详情', async ($, on) => {
  const board = '/tmp/repo/docs/STATUS.md'
  const bossBoard = '/tmp/repo/private/MASTER.md'
  const role = `${SKILL}/team/reviewer/ROLE.md`
  const { world } = setup(on, { ...FILES, [board]: '# 当前阶段\n正文', [bossBoard]: '总索引正文' }, {
    env: {
      COMPACT_SWITCH_ROLE: 'boss',
      COMPACT_SWITCH_BOARD: bossBoard,
      FUTUREAIDE_CALLER_BOARD: bossBoard,
    },
  })
  await start($)
  await status($, { goal: '会话目标' })
  expect(await status($, { restore: true })).toBe(`${GOAL_MARK}\n会话目标`)
  expect(textOf(await $.tool.call({ tool: STATUS, board: '坏\0路径' }))).toContain('deny:board')
  await status($, { role: 'reviewer', board })
  world.readErrors[board] = `请求失败 sessionId=priv-session @ ${board}`
  world.readErrors[role] = `EACCES: ${role}`
  const ordinary = await status($)
  const restored = await status($, { restore: true })
  expect(restored).toContain(`${ROLE_MARK}\nreviewer`)
  expect(restored).toContain(`${DOCS_MARK}\n进度看板: ${board}`)
  expect(restored).toContain(`${GOAL_MARK}\n会话目标`)
  for (const output of [ordinary, restored]) {
    for (const value of ['sessionId', 'priv-session', 'EACCES', '总索引正文', 'MASTER.md']) {
      expect(output).not.toContain(value)
    }
  }
})

test('失败诊断保留故障阶段，屏蔽宿主拒绝、跳过、命令输出及旧错误详情', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  const ticket = '00000000-0000-4000-8000-000000000001'
  const hash = '1234567890abcdef'.repeat(3)
  const path = '/tmp/repo/diagnostic.txt'
  const diagnostic = `sessionId=priv-session pending.phase=sent ${hash} [compact-switch:${ticket}] ${path}`
  world.compactDiagnostic = diagnostic
  const verify = async (hint: string) => {
    const report = await status($)
    expect(report).toContain(`上次出错：${hint}`)
    for (const value of ['priv-session', 'pending.phase', hash, ticket, path]) expect(report).not.toContain(value)
  }
  const submit = async () => {
    expect(textOf(await $.tool.call({ tool: COMPACT, keep: '保留原话' }))).toBe(QUEUED)
    await clock.advance(500)
  }
  world.isCommandRefused = true
  await submit()
  await verify('代发 /compact 被拒')
  world.isCommandRefused = false
  for (const [mode, hint] of [['skip', '代发的压缩被跳过'], ['throw', '代发的压缩出错']] as const) {
    world.compactMode = mode
    await submit()
    await runQueued($, world, clock, { output: diagnostic })
    await verify(hint)
  }
  world.compactMode = 'ok'
  await submit()
  await runQueued($, world, clock, { instructions: () => '宿主替换了指令', output: diagnostic })
  await verify('代发的 /compact 跑完了，没被认领，原话没接上')
  await submit()
  world.isFinalClearBroken = true
  const { result } = await runQueued($, world, clock, { output: diagnostic })
  expect(result?.messages?.map(message => message.text)).toEqual(['摘要', `${MARK}\n保留原话`])
  await verify('压完收尾出错（原话照接）')

  world.legacyError = diagnostic
  await verify('上次操作出错，请重试')
})

test('status 和 restore 在 140k 上方按当前用量提醒，包括写入 keep、等待和压缩后', async ($, on) => {
  const { clock, world } = setup(on, FILES)
  await start($)
  world.contextTokens = 140_000
  expect(await status($)).not.toContain(HIGH_CONTEXT_NOTICE)
  world.contextTokens = 140_001
  expect((await status($)).split('\n')[0]).toBe(HIGH_CONTEXT_NOTICE)
  expect(await status($, { keep: '原话' })).toBe(`${HIGH_CONTEXT_NOTICE}\n\n已保存`)
  expect(await status($, { restore: true })).toBe(`${HIGH_CONTEXT_NOTICE}\n\n${MARK}\n原话`)
  await $.tool.call({ tool: COMPACT, keep: '原话' })
  const pending = await status($)
  expect(pending.split('\n')[0]).toBe(HIGH_CONTEXT_NOTICE)
  expect(pending).toContain('待压的要求：有')
  await clock.advance(500)
  await runQueued($, world, clock)
  expect((await status($)).split('\n')[0]).toBe(HIGH_CONTEXT_NOTICE)
  world.contextTokens = 40_000
  expect(await status($)).not.toContain(HIGH_CONTEXT_NOTICE)
  expect(await status($, { restore: true })).toBe(`${MARK}\n原话`)
})

test('高水位手动压缩后从未写过 keep 仍提醒刷新', async ($, on) => {
  const { world } = setup(on, FILES)
  world.contextTokens = 140_001
  await start($)
  await runCompact($, undefined)
  const text = await status($)
  expect(text).toContain('上次压缩：/compact')
  expect(text.split('\n')).toContain(HIGH_CONTEXT_NOTICE)
})

test('prompt.compose 超过 140k 时按当前用量在会话段首节警示', async ($, on) => {
  const { world } = setup(on, FILES)
  await start($)
  const sections = async () => (await $.prompt.compose(compose)).sections
  expect((await sections()).map(section => section.id)).toEqual(['intro', 'compact-switch:hint'])
  world.contextTokens = 140_001
  expect((await sections())[1]?.text).toBe(HIGH_CONTEXT_NOTICE)
  expect((await sections()).map(section => section.id)).toEqual(['intro', 'compact-switch:hint'])
  expect(textOf(await $.tool.call({ tool: COMPACT, keep: '刚写入的进展', goal: '当前目标' }))).toBe(QUEUED)
  const pending = await sections()
  expect(pending[0]?.id).toBe('intro')
  expect(pending[1]?.text).toContain('当前目标')
  world.contextTokens = 140_000
  expect((await sections()).map(section => section.id)).toEqual(['intro', 'compact-switch:resident'])
})

test('prompt.compose 只读状态栏用量，不在组装提示时要上下文细分', async ($, on) => {
  const { world } = setup(on, FILES)
  await start($)
  world.breakdowns.length = 0
  world.contextTokens = 140_001
  await $.prompt.compose(compose)
  expect(world.breakdowns.length).toBeGreaterThan(0)
  expect(world.breakdowns.every(detail => detail === undefined)).toBe(true)
  world.breakdowns.length = 0
  await $.tool.call({ tool: STATUS, keep: '用户决定离线，版本 r7，回执 K17，待答 Q9' })
  await $.tool.call({ tool: STATUS, restore: true })
  expect(world.breakdowns).toEqual([undefined, undefined])
  await $.tool.call({ tool: STATUS })
  expect(world.breakdowns).toContain('summary')
})

test('SDK 水位使用原生窗口和整数硬线，配置小窗优先且提示不代发', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  const current = async () => (await $.prompt.compose(compose)).sections.map(section => section.text).join('\n')
  world.contextWindow = 500_000
  world.contextTokens = 200_000
  expect(await current()).toContain('上下文偏高（20.0万/50万，40%，余 30.0万）')
  world.contextTokens = 200_001
  const hard = `上下文超线（20.0万/50万，40%，余 30.0万）：当前步骤收口后立即写 keep 自调 ${COMPACT} 压缩，禁让用户执行 /compact。`
  expect(await current()).toContain(hard)
  expect(await current()).not.toContain('上下文超线')
  expect((await status($)).split('\n')[0]).toBe(hard)
  expect(await status($, { restore: true })).toBe(hard)

  world.files[CONFIG_PATH] = JSON.stringify({ contextWindowTokens: { claude: 120_000, 'claude-sdk': 100_001 } })
  world.contextTokens = 85_000
  expect(await current()).not.toContain('上下文超线')
  world.contextTokens = 85_001
  expect(await current()).toContain('上下文超线（8.5万/10万，85%，余 1.5万）')
  world.contextTokens = 145_001
  expect(await current()).toContain('上下文超线（14.5万/10万，145%，余 0.0万）')

  world.files[CONFIG_PATH] = JSON.stringify({ contextWindowTokens: -1, hardContextTokens: { claude: 180_000 } })
  world.contextWindow = 0
  world.contextTokens = 180_000
  expect(await status($)).toContain('上下文偏高（18.0万/100万，18%，余 82.0万）')
  world.contextTokens = 180_001
  expect(await status($)).toContain('上下文超线（18.0万/100万，18%，余 82.0万）')
  world.contextTokens = undefined
  expect(await status($)).toContain('用量：还没有读数（新会话或刚压完），窗口 1,000,000')
  await clock.advance(5000)
  expect(world.commands).toEqual([])
})

test('手敲或自动压缩成功只接一次 keep，错行标签与暂停保持原样', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  await status($, { keep: '  保存原话\n第二行  ', constraints: ['初始约束'] })
  const keep = `${MARK}\n  保存原话\n第二行  `
  expect((await runCompact($, '用户写的')).messages?.map(message => message.text)).toEqual(['摘要', keep])
  await status($, { constraints: ['后来约束'] })
  expect((await $.prompt.compose(compose)).sections.at(-1)?.text).toContain(`${CONSTRAINTS_MARK}\n初始约束`)
  expect((await $.prompt.compose(compose)).sections.at(-1)?.text).toContain(`${CONSTRAINTS_MARK}\n后来约束`)
  expect((await runCompact($, undefined, 'auto')).messages?.map(message => message.text)).toEqual(['摘要', keep])
  expect((await runCompact($, '另一行\n[compact-switch:invalid]')).messages?.map(message => message.text)).toEqual(['摘要'])
  expect((await runCompact($, '同一行 [compact-switch:invalid]')).messages?.map(message => message.text)).toEqual(['摘要'])
  expect((await runCompact($, '[compact-switch:invalid')).messages?.map(message => message.text)).toEqual(['摘要'])
  await $.command.run(command('off'))
  expect((await runCompact($, undefined, 'auto')).messages?.map(message => message.text)).toEqual(['摘要'])
  await $.command.run(command('on'))
  await status($, { keep: '' })
  expect((await runCompact($, undefined, 'auto')).messages?.map(message => message.text)).toEqual(['摘要'])
  await clock.advance(5000)
  expect(world.commands).toEqual([])
})

test('待发 keep 清空后摘要模型收不到标签，旧命令迟到的返回不会清下一条', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  expect(textOf(await $.tool.call({ tool: COMPACT, keep: '待清空', constraints: ['保留约束'] }))).toBe(QUEUED)
  expect(await status($, { keep: '' })).toBe('已保存')
  await clock.advance(500)
  const old = world.queue.shift()!
  const result = await runCompact($, old.args)
  expect(result.messages?.map(message => message.text)).toEqual(['摘要'])
  expect(world.compactInstructions[0]).toBe('')
  expect(await status($, { restore: true })).toBe(`${CONSTRAINTS_MARK}\n保留约束`)
  expect(textOf(await $.tool.call({ tool: COMPACT, keep: '下一次进展' }))).toBe(QUEUED)
  old.finish('Compacted')
  await clock.advance(500)
  expect(world.commands.length).toBe(2)
  const next = await runQueued($, world, clock)
  expect(next.result?.messages?.map(message => message.text)).toEqual(['摘要', `${MARK}\n下一次进展`])
  expect(await status($)).toContain('上次出错：无')
})

test('多次原生确认后正常恢复且不输出换窗提醒，预计算、子代理、失败与重放均不推进', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  await $.tool.call({ tool: COMPACT, keep: '已保存', constraints: ['原样约束'] })
  await clock.advance(500)
  await runQueued($, world, clock)
  const repeat = world.commands[0]!
  const prompt = async () => (await $.prompt.compose(compose)).sections.map(section => section.text).join('\n\n')
  expect(await prompt()).not.toContain('【换窗提醒】')

  await runCompact($, repeat)
  await $.session.compact({ trigger: 'precompute', messages: INPUT })
  await $.session.compact({ trigger: 'auto', messages: INPUT, agentId: 'a1' })
  world.compactMode = 'skip'
  await runCompact($, undefined)
  world.compactMode = 'throw'
  await runCompact($, undefined).catch(() => undefined)
  world.compactMode = 'ok'
  await runCompact($, undefined, 'auto')
  expect(await status($, { restore: true })).not.toContain('【换窗提醒】')

  const three = await runCompact($, '手工指令')
  expect(three.messages?.map(message => message.text)).toEqual(['摘要', `${MARK}\n已保存`])
  expect(await status($)).not.toContain('【换窗提醒】')
  const outputs = await Promise.all([prompt(), status($, { restore: true })])
  for (const output of outputs) {
    expect(output).not.toContain('【换窗提醒】')
    expect(output).not.toContain('另开新会话')
  }
  expect(await prompt()).not.toContain('【换窗提醒】')

  await $.tool.call({ tool: COMPACT })
  await clock.advance(500)
  await runQueued($, world, clock)
  const fourth = await status($, { restore: true })
  expect(fourth).toBe(`${CONSTRAINTS_MARK}\n原样约束\n\n${MARK}\n已保存`)
  expect(await prompt()).not.toContain('【换窗提醒】')
  expect(await status($, { restore: true })).not.toContain('【换窗提醒】')
  for (const output of [...outputs, fourth]) {
    expect(output).not.toMatch(/\[compact-switch:|\b(?:forId|confirmedCount|tokensBefore|tokensAfter)\b/)
  }
})

test('安装目录按当前用户目录或 CLAUDE_CONFIG_DIR 识别本地常驻、市场安装与按会话装，别的只说按目录加载', async () => {
  const home = '\\tmp\\tester'
  const RESIDENT = '常驻的那一份，所有会话共用，别删'
  const MARKETPLACE = '市场常驻安装（claude plugin install），所有会话共用'
  const PER_SESSION = '按会话装的这一份，只管本会话'
  const FOLDER = '按目录加载的这一份，开发或测试用'
  expect(installKind('\\tmp\\tester\\.claude\\local-plugins\\compact-switch', home)).toBe(RESIDENT)
  expect(installKind('/tmp/TESTER/.claude/local-plugins/compact-switch/', home)).toBe(RESIDENT)
  expect(installKind('/tmp/tester/.claude/plugins/cache/compact-switch/compact-switch/0.3.0', home)).toBe(MARKETPLACE)
  expect(installKind('\\tmp\\tester\\.claude\\plugins\\cache\\my-market\\compact-switch\\0.3.0', home)).toBe(MARKETPLACE)
  expect(installKind('/tmp/custom-cfg/plugins/cache/compact-switch/compact-switch/0.3.0', home, '/tmp/custom-cfg')).toBe(MARKETPLACE)
  expect(installKind('\\tmp\\tester\\.claude\\dev-mods\\s1\\compact-switch', home)).toBe(PER_SESSION)
  expect(installKind('/tmp/scratchpad/exp/a/compact-switch', home)).toBe(FOLDER)
  expect(installKind('/tmp/scratch/copied-home/.claude/local-plugins/compact-switch', home)).toBe(FOLDER)
  expect(installKind('/tmp/scratch/copied-home/.claude/plugins/cache/compact-switch/compact-switch/0.3.0', home)).toBe(FOLDER)
  expect(installKind('/tmp/scratch/dev-mods/compact-switch', home)).toBe(FOLDER)
  expect(installKind('\\tmp\\tester\\.claude\\dev-mods\\compact-switch', home)).toBe(FOLDER)
  expect(installKind('\\tmp\\tester\\.claude\\dev-mods\\s1\\nested\\compact-switch', home)).toBe(FOLDER)
  expect(installKind('\\tmp\\tester\\.claude\\local-plugins\\compact-switch', undefined)).toBe(FOLDER)
})

test('config.json 支持 UTF-8 BOM；拒绝 roleFilePattern 路径穿越与非法 role', async ($, on) => {
  expect('error' in resolveSafeSubpath('/tmp/skill', '../secret.md')).toBe(true)
  expect('error' in resolveSafeSubpath('/tmp/skill', '/abs/secret.md')).toBe(true)
  expect('error' in resolveSafeSubpath('/tmp/skill', 'team/../../secret.md')).toBe(true)
  expect(resolveSafeSubpath('/tmp/skill', 'team/lead/ROLE.md')).toEqual({ path: '/tmp/skill/team/lead/ROLE.md' })

  const bomConfig = `\uFEFF${JSON.stringify({
    skillDir: '/tmp/bom-skill',
    entryFile: '../escape.md',
    roleFilePattern: 'team/{role}/../../escape.md',
  })}`
  const files = {
    [CONFIG_PATH]: bomConfig,
    '/tmp/escape.md': '绝不该被读到的越界文件',
    '/tmp/bom-skill/SKILL.md': '正常入口',
  }
  const { world } = setup(on, files)
  await start($)

  await $.tool.call({ tool: STATUS, goal: '守住边界', role: 'lead' })
  const composed = (await $.prompt.compose(compose)).sections[1]?.text ?? ''
  expect(composed).toContain('守住边界')
  expect(composed).not.toContain('escape.md')
  expect(composed).not.toContain('绝不该被读到的越界文件')

  // 换成合法的带 BOM 配置可正常解析角色卡路径指针（不灌入正文）
  world.files[CONFIG_PATH] = `\uFEFF${JSON.stringify({
    skillDir: '/tmp/bom-skill',
    entryFile: 'SKILL.md',
    roleFilePattern: 'roles/{role}.md',
  })}`
  world.files['/tmp/bom-skill/roles/lead.md'] = '\uFEFF带 BOM 的角色卡'
  const validText = (await $.prompt.compose(compose)).sections[1]?.text ?? ''
  expect(validText).toContain(`${ROLE_MARK}\nlead（角色卡: /tmp/bom-skill/roles/lead.md）`)
  expect(validText).not.toContain('带 BOM 的角色卡')

  // 直接调用 buildResident 传非法 role 时内部复检拦截
  const directInvalid = await buildResident(
    {
      env: { get: async () => undefined },
      fs: { read: async () => 'x', list: async () => [] },
    } as unknown as Parameters<typeof buildResident>[0],
    { goal: '目标仍在', role: '../bad' },
    0,
  )
  expect(directInvalid.text).toContain('目标仍在')
  expect(directInvalid.text).not.toContain('../bad')
  expect(directInvalid.parts.find(p => p.label === '角色')?.note).toBe('角色名不合法')
})

test('系统提示末尾加极简指针常驻段：支持 role、docs、goal 与 board，不灌正文', async ($, on) => {
  setup(on, FILES)
  await start($)
  await $.tool.call({
    tool: STATUS,
    goal: '保持外部接口零破坏兼容',
    role: 'reviewer',
    docs: ['目标图: .map/maps/期1/grill.json'],
    board: '/tmp/repo/docs/STATUS.md',
  })

  const { sections } = await $.prompt.compose(compose)
  expect(sections.length).toBe(2)
  const last = sections[1]
  expect(last?.id).toBe('compact-switch:resident')
  expect(last?.scope).toBe('session')
  const text = last?.text ?? ''
  expect(text).toContain(`${ROLE_MARK}\nreviewer（角色卡: ${SKILL}/team/reviewer/ROLE.md）`)
  expect(text).toContain(`${DOCS_MARK}\n目标图: .map/maps/期1/grill.json\n进度看板: /tmp/repo/docs/STATUS.md`)
  expect(text).toContain(`${GOAL_MARK}\n保持外部接口零破坏兼容`)
  expect(text).not.toContain('入口原文第一句')
  expect(text).not.toContain('审查卡原文')
  expect(text).not.toContain('现在在定什么')
  expect(text).toContain('mcp__compact-switch__compact')
  expect(text).toContain('mcp__compact-switch__status')
})

test('独立设置任意单字段即可生效，未设任何项时只放一行首次使用提示', async ($, on) => {
  setup(on, FILES)
  await start($)

  const plain = await $.prompt.compose(compose)
  expect(plain.sections.length).toBe(2)
  const hint = plain.sections[1]
  expect(hint?.id).toBe('compact-switch:hint')
  expect(hint?.scope).toBe('session')
  const line = hint?.text ?? ''
  expect(line).toContain('ToolSearch 载入 mcp__compact-switch__status')
  expect(line).toContain('极简三要素')
  expect(line).toContain('可分批记录也可跳过')
  expect(line.includes('\n')).toBe(false)

  const plainStatus = await status($)
  expect(plainStatus).toContain('常驻段：未设置常驻项，不常驻；组装系统提示时只在末尾放一行提示')
  expect(plainStatus).toContain('插件版本：读不到')
  expect((await $.command.run(command('status'))).text).toContain('角色 未设')

  // 仅设 goal（空白项不显示）
  await $.tool.call({ tool: STATUS, goal: '完成导出校验与回归单测' })
  const goalOnly = (await $.prompt.compose(compose)).sections
  expect(goalOnly[1]?.id).toBe('compact-switch:resident')
  expect(goalOnly[1]?.text).toContain(`${GOAL_MARK}\n完成导出校验与回归单测`)
  expect(goalOnly[1]?.text).not.toContain(ROLE_MARK)
  expect(goalOnly[1]?.text).not.toContain(DOCS_MARK)

  // 再单独补上 board
  await $.tool.call({ tool: STATUS, board: 'docs/STATUS.md' })
  const goalAndBoard = (await $.prompt.compose(compose)).sections
  expect(goalAndBoard[1]?.text).toContain('完成导出校验与回归单测')
  expect(goalAndBoard[1]?.text).toContain(`${DOCS_MARK}\n进度看板: /tmp/repo/docs/STATUS.md`)
})

test('通用角色指针寻址：支持环境变量覆盖、config.json 模板、四级探测及阶段单关指针，拦截符号链接', async ($, on) => {
  const genericFiles = {
    '/tmp/generic-skills/SKILL.md': '通用入口正文',
    '/tmp/generic-skills/roles/lead.md': 'roles 目录下的角色卡',
    '/tmp/generic-skills/team/reviewer/ROLE.md': 'team/ROLE.md 审查卡',
    '/tmp/generic-skills/team/reviewer/doing.md': '施工单关正文',
    '/tmp/generic-skills/team/builder/SKILL.md': 'team/SKILL.md 执行卡',
    '/tmp/generic-skills/team/scout/profile.md': 'team 唯一 md 调查卡',
    '/tmp/generic-skills/team/multi/a.md': '多文件 A',
    '/tmp/generic-skills/team/multi/b.md': '多文件 B',
    '/tmp/repo/docs/索引.md': '# 当前处于项目-doing阶段',
  }
  const { world } = setup(on, genericFiles, { env: { COMPACT_SWITCH_SKILL_DIR: '/tmp/generic-skills/' } })
  await start($)

  await $.tool.call({ tool: STATUS, role: 'lead' })
  expect((await $.prompt.compose(compose)).sections[1]?.text).toContain('角色卡: /tmp/generic-skills/roles/lead.md')

  await $.tool.call({ tool: STATUS, role: 'reviewer', board: '/tmp/repo/docs/索引.md' })
  const withStage = await status($, { restore: true })
  expect(withStage).toContain('角色卡: /tmp/generic-skills/team/reviewer/ROLE.md；当前关: /tmp/generic-skills/team/reviewer/doing.md')
  expect(withStage).not.toContain('施工单关正文')

  // 链接拦截：目录链接或文件链接不附路径指针
  world.links.add('/tmp/generic-skills/team/reviewer/doing.md')
  expect(await status($, { restore: true })).not.toContain('当前关:')
  world.links.delete('/tmp/generic-skills/team/reviewer/doing.md')
  world.links.add('/tmp/generic-skills/team/reviewer')
  expect(await status($, { restore: true })).not.toContain('角色卡:')
  world.links.delete('/tmp/generic-skills/team/reviewer')

  world.files[CONFIG_PATH] = JSON.stringify({ roleAliases: { '蓝鹭': 'lead', '蓝鹭-A': 'builder', reviewer: 'lead' } })
  await $.tool.call({ tool: STATUS, role: '蓝鹭-a2' })
  expect(await status($, { restore: true })).toContain('蓝鹭-a2（角色卡: /tmp/generic-skills/team/builder/SKILL.md）')
  await $.tool.call({ tool: STATUS, role: 'reviewer-3' })
  expect(await status($, { restore: true })).toContain('角色卡: /tmp/generic-skills/roles/lead.md')
  await $.tool.call({ tool: STATUS, role: '蓝鹭群' })
  expect(await status($, { restore: true })).not.toContain('角色卡:')

  await $.tool.call({ tool: STATUS, role: 'scout' })
  expect(await status($, { restore: true })).toContain('角色卡: /tmp/generic-skills/team/scout/profile.md')

  // 多文件时不盲猜，只显示角色名
  await $.tool.call({ tool: STATUS, role: 'multi' })
  expect(await status($, { restore: true })).toContain(`${ROLE_MARK}\nmulti`)
  expect(await status($, { restore: true })).not.toContain('角色卡:')
})

test('Claude 恢复兼容 Windows 路径大小写并拦截目录连接，支持 COMPACT_SWITCH_ROLE_PATTERN', async ($, on) => {
  const { world } = setup(on, {}, { caseInsensitiveReads: true })
  await start($)
  const restore = () => status($, { role: 'reviewer', restore: true })
  const roots = [
    ['C:/tmp/ntfs-roles', '/tmp/ntfs-roles'],
    ['\\\\server\\share\\skill', '//server/share/skill'],
    ['/tmp/posix-roles', '/tmp/posix-roles'],
  ] as const
  for (const [skillDir, diskRoot] of roots) {
    world.files[CONFIG_PATH] = JSON.stringify({ skillDir, roleFilePattern: 'cards/{role}.md' })
    world.files[diskRoot + '/Cards/Reviewer.MD'] = '磁盘配置卡原文'
    if (skillDir.startsWith('/')) {
      expect(await restore()).not.toContain('角色卡:')
      continue
    }
    expect(await restore()).toContain('角色卡:')
    world.files[diskRoot + '/CARDS/Reviewer.MD'] = '根外卡原文'
    world.links.add(diskRoot + '/CARDS')
    expect(await restore()).not.toContain('角色卡:')
    delete world.files[diskRoot + '/CARDS/Reviewer.MD']
    world.links.delete(diskRoot + '/CARDS')
    world.links.add(diskRoot + '/Cards')
    expect(await restore()).not.toContain('角色卡:')
    world.links.delete(diskRoot + '/Cards')
  }
})

test('旧版存下的设置照旧：存了角色和看板的照常恢复路径指针，暂停时不加', async ($, on) => {
  setup(on, FILES, { stored: { 'session:s1': { role: 'lead', paused: false, board: '/tmp/repo/docs/STATUS.md' } } })
  await start($)
  const last = (await $.prompt.compose(compose)).sections[1]
  expect(last?.id).toBe('compact-switch:resident')
  expect(last?.text).toContain(`${ROLE_MARK}\nlead（角色卡: ${SKILL}/team/lead/ROLE.md）`)
  expect(last?.text).toContain(`${DOCS_MARK}\n进度看板: /tmp/repo/docs/STATUS.md`)
  expect(await status($)).toContain('角色：lead')

  await $.command.run(command('off'))
  expect((await $.prompt.compose(compose)).sections.length).toBe(1)
})

test('/compact-switch off、on 来回切', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)

  await $.tool.call({ tool: COMPACT, keep: '关之前记下的' })
  const off = await $.command.run(command('off'))
  expect(off.text).toContain('已暂停')
  expect(off.text).toContain('引擎采用新组装的那份后才撤')
  expect(off.text).not.toContain('下一次压缩')
  await clock.advance(1000)
  expect(world.commands.length).toBe(0)
  expect((await $.command.run(command('status'))).text).toContain('压缩开关：已暂停')
  expect((await $.prompt.compose(compose)).sections.length).toBe(1)

  const back = await $.command.run(command('on'))
  expect(back.text).toContain('已恢复')
  expect((await $.command.run(command('status'))).text).toContain('压缩开关：开着')
  expect((await $.prompt.compose(compose)).sections.length).toBe(2)
  await $.tool.call({ tool: COMPACT, keep: '恢复后' })
  await clock.advance(500)
  expect(world.commands.length).toBe(1)
  expect(world.commands[0]?.endsWith('恢复后')).toBe(true)

  expect((await $.command.run(command('bogus'))).text).toContain('用法')
})

test('版本冲突：读完、写 sent 之前原话被换了照新的发；off 了就不发', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)

  await $.tool.call({ tool: COMPACT, keep: '旧原话' })
  world.beforeSent.push(
    () => $.tool.call({ tool: COMPACT, keep: '中途换上的原话' }),
    () => $.tool.call({ tool: COMPACT, keep: '又换了一次的原话' }),
  )
  await clock.advance(500)
  expect(world.commands.length).toBe(1)
  expect(world.commands[0]?.endsWith('又换了一次的原话')).toBe(true)
  await runQueued($, world, clock)

  await $.tool.call({ tool: COMPACT, keep: '又一条' })
  world.beforeSent.push(() => $.command.run(command('off')))
  await clock.advance(500)
  expect(world.commands.length).toBe(1)
  expect(await status($)).toContain('待压的要求：无')
})

test('压缩被跳过：清掉要求、记下原因', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  await $.tool.call({ tool: COMPACT, keep: '会被跳过' })
  await clock.advance(500)

  world.compactMode = 'skip'
  const { result } = await runQueued($, world, clock)
  expect(result?.skip).toBe('PreCompact 钩子拦下了')
  const now = await status($)
  expect(now).toContain('上次出错：代发的压缩被跳过，请确认当前会话允许压缩后再试')
  expect(now).toContain('待压的要求：无')
})

test('压缩抛错：只压一次，清掉要求、记下原因', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  await $.tool.call({ tool: COMPACT, keep: '会出错' })
  await clock.advance(500)

  world.compactMode = 'throw'
  const { error } = await runQueued($, world, clock)
  expect(error).toBeDefined()
  expect(world.compactRuns).toBe(1)
  const now = await status($)
  expect(now).toContain('上次出错：代发的压缩出错，请重试')
  expect(now).toContain('待压的要求：无')
})

test('重载后：旧定时器作废，waiting 的靠重排代发；sent 的清掉并记下', { plugins: [RELOAD_DROPS_TIMERS] }, async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)

  await $.tool.call({ tool: COMPACT, keep: '重载前记下的' })
  await start($)
  await clock.advance(500)
  expect(world.commands.length).toBe(1)
  expect(world.commands[0]?.endsWith('重载前记下的')).toBe(true)

  expect(await status($)).toContain('已代发，结果未确认')
  await start($)
  const now = await status($)
  expect(now).toContain('待压的要求：无')
  expect(now).toContain('上次出错：代发后插件重载，结果未确认')
  const { result } = await runQueued($, world, clock)
  expect(result?.messages?.length).toBe(1)
})
