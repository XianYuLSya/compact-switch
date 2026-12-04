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
const MARK = '【压缩前要求原样保留的话】'
const CONSTRAINTS_MARK = '【用户硬约束与禁做项】'
const GOAL_MARK = '【本会话不可丢失的总目标】'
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
  [`${SKILL}/team/lead/ROLE.md`]: '领队卡原文',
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

  // 独立设置 board（不设 role）即可常驻看板顶！
  expect(textOf(await $.tool.call({ tool: COMPACT, keep: '记住甲乙丙', board: 'docs/STATUS.md' }))).toBe(QUEUED)
  const boardOnly = await status($)
  expect(boardOnly).toContain('角色：未报')
  expect(boardOnly).toContain('看板：已设')
  expect(boardOnly).toContain('- 看板顶：')
  expect(boardOnly).not.toContain('SKILL.md')
  expect(await status($)).toContain('待压的要求：有')
  expect(await status($)).toContain('记下了，还没代发 /compact')

  // 再报角色：入口、角色卡、看板顶一并列出
  expect(textOf(await $.tool.call({ tool: COMPACT, keep: '记住甲乙丙', role: 'lead' }))).toBe(QUEUED)
  const withRole = await status($)
  expect(withRole).toContain('角色：lead')
  expect(withRole).toContain('- 入口：')
  expect(withRole).toContain('7 字')

  // 角色卡不存在要说出来（还没代发，所以是换原话）
  expect(textOf(await $.tool.call({ tool: COMPACT, keep: 'x', role: 'nobody' }))).toBe(QUEUED)
  const missing = await status($)
  expect(missing).toContain('注意：角色卡 nobody（读不到：文件不存在）')

  await $.command.run(command('off'))
  const paused = textOf(await $.tool.call({ tool: COMPACT, keep: '暂停时的话' }))
  expect(paused).toBe(UNAVAILABLE)
  expect(await status($)).toContain('待压的要求：无')
  await clock.advance(1000)
  expect(world.commands.length).toBe(0)
})

test('Claude 只公布精简参数，status 原样保存和恢复，换新不可用时不发命令', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  const published = Object.fromEntries(world.tools.map(({ name, description, inputSchema }) => [
    name, { description, properties: inputSchema.properties },
  ]))
  const goalSchema = { type: 'string', description: '总目标，仅用户改时更新，空串清除' }
  const constraintSchema = { type: 'array', items: { type: 'string' }, description: '硬约束，仅用户改时更新，空数组清除' }
  expect(published).toEqual({
    compact: {
      description: '保存后续所需信息并自动压缩',
      properties: {
        keep: { type: 'string', description: '后续要用的关键信息，省略用已存' },
        goal: goalSchema,
        constraints: constraintSchema,
      },
    },
    status: {
      description: '保存或取回目标、硬约束与后续所需',
      properties: {
        goal: goalSchema,
        constraints: constraintSchema,
        keep: { type: 'string', description: '后续要用的关键信息' },
        restore: { type: 'boolean', description: '取回已保存内容' },
      },
    },
  })
  for (const [name, descriptionLengths] of Object.entries({ compact: [13, 15, 16, 17], status: [16, 16, 17, 9, 7] })) {
    const tool = published[name]!
    const descriptions = [tool.description, ...Object.values(tool.properties).map(property => property.description)]
    expect(descriptions.map(description => [...description].length)).toEqual(descriptionLengths)
    expect(descriptions.every(description => [...description].length <= 20)).toBe(true)
  }

  const goal = '  原样目标 😀\r\n\t第二行  '
  const keep = '  原样进展\n下一步  '
  expect(await status($, { goal, keep, role: 'reviewer', board: 'docs/STATUS.md' })).toBe('已保存')
  const recovered = await status($, { restore: true })
  expect(recovered).toContain(goal)
  expect(recovered).toContain(`${MARK}\n${keep}`)
  expect(recovered.indexOf(keep)).toBeLessThan(recovered.indexOf('审查卡原文'))
  expect(recovered).toContain('审查卡原文')
  expect(recovered).toContain('现在在定什么')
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
  expect(mine).toContain('角色：未报')
  expect(mine).toContain('看板：已设')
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

test('普通 status、常驻提示与恢复隐藏宿主路径和会话键，正文里的用户路径原样保留', async ($, on) => {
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
    for (const value of [sessionId, installation, board, `${SKILL}/SKILL.md`, role, stage]) {
      expect(output).not.toContain(value)
    }
  }
  expect(ordinary).toContain('- 看板顶：')
  expect(ordinary).toContain('- 角色卡 reviewer：')
  expect(ordinary).toContain('- 阶段单关 reviewer/doing：')
  for (const output of [composed, restored]) {
    expect(output).toMatch(/――― 角色卡 reviewer（team\/reviewer\/ROLE\.md｜版本 [a-f0-9]{8}｜完整）―――\n审查卡原文/)
    expect(output).toMatch(/――― 阶段单关 reviewer\/doing（team\/reviewer\/doing\.md｜版本 [a-f0-9]{8}｜完整）―――\n阶段原话/)
    expect(output).toContain(`――― 看板顶（REPORT.md｜版本 ${await versionOf(boardText)}｜完整）―――\n${boardText}`)
  }

  const goal = `  核对 ${board}  `
  const constraint = `保留 ${role}`
  const keep = `  下一步读 ${stage}\r\n然后继续  `
  await status($, { goal, constraints: [constraint], keep })
  expect(await status($)).toContain(`目标：${goal}`)
  expect(await system()).toContain(`${GOAL_MARK}\n${goal}\n\n${CONSTRAINTS_MARK}\n${constraint}`)
  expect(await status($, { restore: true })).toContain(`${GOAL_MARK}\n${goal}\n\n${CONSTRAINTS_MARK}\n${constraint}\n\n${MARK}\n${keep}`)
})

test('文件读取失败保留看板和角色提示，宿主错误详情不进入诊断或恢复', async ($, on) => {
  const board = '/tmp/repo/docs/REPORT.md'
  const role = `${SKILL}/team/reviewer/ROLE.md`
  const { world } = setup(on, { ...FILES, [board]: '不会读到的看板' })
  await start($)
  await status($, { goal: '已有目标', role: 'reviewer', board })
  world.readErrors[board] = `请求失败 sessionId=priv-session @ ${board}`
  world.readErrors[role] = `EACCES: ${role}`
  const ordinary = await status($)
  const composed = (await $.prompt.compose(compose)).sections.at(-1)?.text ?? ''
  const restored = await status($, { restore: true })
  expect(ordinary).toContain('注意：看板顶（读不到：读取失败）')
  expect(ordinary).toContain('注意：角色卡 reviewer（读不到：无读取权限）')
  expect(composed).toContain('――― 看板顶 ―――\n读不到：读取失败')
  expect(restored).toContain(`${GOAL_MARK}\n已有目标`)
  for (const output of [ordinary, composed, restored]) {
    for (const value of [board, role, 'sessionId', 'priv-session', 'EACCES']) {
      expect(output).not.toContain(value)
    }
  }
})

test('常驻与恢复按源字节标版本，清单只列成功注入的逻辑文件名', async ($, on) => {
  const board = '/tmp/repo/docs/REPORT.md'
  const entry = '\uFEFF入口 😀\r\n第二行 \r\n'
  const role = '卡'.repeat(30) + '\r\n'
  const stage = `${SKILL}/team/reviewer/doing.md`
  const stageBytes = Uint8Array.of(0xef, 0xbb, 0xbf, 0xff, 0x0d, 0x0a)
  const boardText = '# 项目-doing阶段\r\n展开正文\r\n# 历史\r\n只在全文件指纹里'
  const { world } = setup(on, {
    ...FILES,
    [`${SKILL}/SKILL.md`]: entry,
    [`${SKILL}/team/reviewer/ROLE.md`]: role,
    [stage]: '由字节夹具提供',
    [board]: boardText,
  })
  world.fileBytes[stage] = stageBytes
  await start($)
  await status($, { role: 'reviewer', board })
  const composed = (await $.prompt.compose(compose)).sections.at(-1)?.text ?? ''
  const restored = await status($, { restore: true })
  const list = '【已原样注入文件清单】角色：reviewer｜' + [
    `入口（SKILL.md，版本 ${await versionOf(entry)}，完整）`,
    `角色卡 reviewer（team/reviewer/ROLE.md，版本 ${await versionOf(role)}，完整）`,
    `阶段单关 reviewer/doing（team/reviewer/doing.md，版本 ${await versionOf(stageBytes)}，完整）`,
    `看板顶（REPORT.md，版本 ${await versionOf(boardText)}，节选）`,
  ].join('；')
  for (const output of [composed, restored]) {
    expect(output.split('\n')).toContain(list)
    expect(output.indexOf(list)).toBeLessThan(output.indexOf('――― 入口（'))
    expect(output).toContain(`――― 入口（SKILL.md｜版本 ${await versionOf(entry)}｜完整）―――\n${entry.slice(1)}`)
    expect(output).toContain(`――― 阶段单关 reviewer/doing（team/reviewer/doing.md｜版本 ${await versionOf(stageBytes)}｜完整）―――\n\uFFFD\r\n`)
    expect(output).toContain('# 项目-doing阶段\r\n展开正文')
    expect(output).not.toMatch(/\/tmp\/|只在全文件指纹里/)
  }
  world.files[board] = boardText.replace('只在全文件指纹里', '只改未注入部分')
  expect(await status($, { restore: true })).toContain(`看板顶（REPORT.md｜版本 ${await versionOf(world.files[board]!)}｜节选）`)

  world.readErrors[`${SKILL}/SKILL.md`] = 'ENOENT'
  const partial = await status($, { restore: true })
  expect(partial).toContain('【已原样注入文件清单】角色：reviewer｜角色卡 reviewer')
  expect(partial).not.toContain('入口（')
})

test('SDK 从宿主根恢复项目活图，无需设置常驻项，版本按母文件字节计算', async ($, on) => {
  const root = '/tmp/sample-workspace'
  const map = `${root}/.map/maps/Launch.json`
  const source = '\uFEFF' + canvas('发布计划', [{ id: 'task', title: '交付样例' }]).replaceAll('\n', '\r\n')
  const { world } = setup(on, {}, { sessionRoot: root })
  world.fileBytes[map] = new TextEncoder().encode(source)
  await start($)
  const restore = () => status($, { restore: true })
  const version = await versionOf(source)
  const expected = `项目活图（Launch.json｜版本 ${version}｜完整）`
  expect(await restore()).toContain(`【已原样注入文件清单】角色：未绑｜项目活图（Launch.json，版本 ${version}，完整）`)
  expect(await status($)).toContain('项目活图：')
  expect(await runCompact($, undefined, 'auto')).toHaveProperty('messages')
  expect((await $.prompt.compose(compose)).sections.at(-1)?.text).toContain(expected)
  world.fileBytes[map] = new TextEncoder().encode(source.replace('交付样例', '复核样例'))
  expect(await restore()).toContain(await versionOf(world.fileBytes[map]!))
})

test('SDK 活图绑定最近的 docs 父目录，否则绑定看板目录，只有无效看板才使用宿主根', async ($, on) => {
  const board = '/tmp/repo/docs/examples/sample/docs/status/STATUS.md'
  const root = '/tmp/repo/docs/examples/sample'
  const plainBoard = '/tmp/other-sample/STATUS.md'
  const parentMap = '/tmp/repo/.map/maps/Parent.json'
  const childMap = `${root}/.map/maps/Child.json`
  const { world } = setup(on, {
    [board]: '# 子项目',
    [plainBoard]: '# 独立示例',
    '/tmp/repo/../other-sample/STATUS.md': '# 独立示例',
    [childMap]: canvas('子项目图'),
    [parentMap]: canvas('宿主项目图'),
    '/tmp/other-sample/.map/maps/Demo.json': canvas('独立示例图'),
  })
  await start($)
  const restore = (board: string) => status($, { board, restore: true })
  expect(await restore(board)).toContain('项目活图（Child.json｜')
  expect(world.fsReads).not.toContain(parentMap)
  world.readErrors[board] = 'EACCES'
  const unreadable = await restore(board)
  expect(unreadable).toContain('项目活图（Child.json｜')
  expect(unreadable).not.toContain('宿主项目图')
  expect(world.fsReads).not.toContain(parentMap)
  delete world.readErrors[board]
  world.links.add(root)
  expect(await restore(board)).not.toContain('项目活图')
  world.links.delete(root)
  delete world.files[childMap]
  expect(await restore(board)).not.toContain('项目活图')
  expect(await restore(plainBoard)).toContain('项目活图（Demo.json｜')
  expect(await restore('../other-sample/STATUS.md')).toContain('项目活图（Demo.json｜')
  expect(await restore(`${root}/docs/MISSING.md`)).toContain('项目活图（Parent.json｜')
})

test('SDK 活图优先选看板点名，再取阶段匹配，最后只接受无歧义候选', async ($, on) => {
  const root = '/tmp/repo/.map/maps'
  const board = '/tmp/repo/docs/STATUS.md'
  const stageMap = `${root}/doing/doing·发布.json`
  const planning = `${root}/plan/plan·采购.json`
  const overview = `${root}/总览.json`
  const { world } = setup(on, {
    [board]: '# 项目-doing阶段\n\n# 历史\n当前活图为 `./.map/maps/plan/plan·采购.json`。',
    [stageMap]: canvas('发布'),
    [planning]: canvas('采购'),
    [overview]: canvas('总览'),
    [`${root}/Empty.json`]: canvas('空图', []),
    [`${root}/Invalid.json`]: '{',
  })
  await start($)
  const restore = () => status($, { board, restore: true })
  expect(await restore()).toContain('项目活图（plan/plan·采购.json｜')
  world.files[board] = '# 项目-doing阶段'
  expect(await restore()).toContain('项目活图（doing/doing·发布.json｜')
  world.files[board] = '# 项目'
  expect(await restore()).not.toContain('项目活图')
  delete world.files[planning]
  expect(await restore()).toContain('项目活图（doing/doing·发布.json｜')
  delete world.files[stageMap]
  expect(await restore()).toContain('项目活图（总览.json｜')
})

test('SDK 活图保留纯摘要，空节点和仅有标题的画布不参与选图', async ($, on) => {
  const root = '/tmp/repo/.map/maps'
  const brief = `${root}/Brief.json`
  const blank = `${root}/Blank.json`
  const { world } = setup(on, {
    [brief]: canvas('发布说明', [], '已确认安排在周五交付'),
    [blank]: canvas('空白画布', [{ id: 'empty' }, { id: 'spaces', title: ' \t', summary: '\n' }]),
  })
  world.fileMtimes[brief] = 20
  world.fileMtimes[blank] = 30
  await start($)
  const restore = () => status($, { restore: true })
  const result = await restore()
  expect(result).toContain('项目活图（Brief.json｜')
  expect(mapOutline(result)).toBe('发布说明\n已确认安排在周五交付')
  world.files[brief] = canvas('', [], '仅有这段摘要')
  expect(mapOutline(await restore())).toBe('仅有这段摘要')
  delete world.files[brief]
  expect(await restore()).not.toContain('项目活图')
})

test('SDK 活图混杂空节点时保留有语义的节点和分组说明，截断分组时标为节选', async ($, on) => {
  const map = '/tmp/repo/.map/maps/Release.json'
  const nodes: CanvasNode[] = [
    { id: 'empty' },
    { id: 'launch', kind: 'group', title: '交付分组', summary: '需保留分组说明', color: 'violet' },
    { group: 'launch', title: '提交发布材料', color: 'blue' },
    { id: 'brief', summary: '现场验证已通过', color: 'emerald' },
  ]
  const { world } = setup(on, { [map]: canvas('发布说明', nodes) })
  await start($)
  const result = await status($, { restore: true })
  expect(result).toContain('｜完整）')
  expect(mapOutline(result)).toMatch(/交付分组[^\n]*需保留分组说明[^]*交付分组[^\n]*提交发布材料[^]*现场验证已通过/)
  expect(mapOutline(result)).not.toMatch(/\b(?:empty|launch|brief)\b/)
  world.files[map] = canvas('发布说明', nodes.map(node =>
    node.kind === 'group' ? { ...node, summary: '分组备注'.repeat(140) } : node))
  expect(await status($, { restore: true })).toContain('｜节选）')
})

test('SDK 活图读取首行点名的路径或唯一画布标题，同名标题不作为指针', async ($, on) => {
  const root = '/tmp/repo/.map/maps'
  const board = '/tmp/repo/docs/STATUS.md'
  const delivery = `${root}/Delivery.json`
  const phase = `${root}/doing/doing·准备.json`
  const { world } = setup(on, {
    [board]: '# Release-doing阶段 活图 `Delivery.json`',
    [delivery]: canvas('验收与上线安排'),
    [phase]: canvas('预备工作'),
  })
  await start($)
  const restore = () => status($, { board, restore: true })
  expect(await restore()).toContain('项目活图（Delivery.json｜')
  world.files[board] = '# Release-doing阶段 活图「验收与上线安排」'
  expect(await restore()).toContain('项目活图（Delivery.json｜')
  world.files[board] = '# 当前画布\n\n更新目标见「验收与上线安排」'
  expect(await restore()).toContain('项目活图（Delivery.json｜')
  world.files[phase] = canvas('验收与上线安排')
  expect(await restore()).not.toContain('项目活图')
})

test('SDK 活图优先选首行指定的阶段目录，也匹配文件名内的阶段', async ($, on) => {
  const root = '/tmp/repo/.map/maps'
  const board = '/tmp/repo/docs/STATUS.md'
  const preferred = `${root}/Release/doing·施工.json`
  const staleStage = `${root}/Old/doing·旧.json`
  const tasks = `${root}/Release·doing任务.json`
  const { world } = setup(on, {
    [board]: '# Release-doing阶段',
    [preferred]: canvas('本次施工'),
    [staleStage]: canvas('之前的工作'),
    [`${root}/Release/Notes.json`]: canvas('杂记'),
  })
  world.fileMtimes[preferred] = 20
  world.fileMtimes[staleStage] = 40
  await start($)
  const restore = () => status($, { board, restore: true })
  expect(await restore()).toContain('项目活图（Release/doing·施工.json｜')
  delete world.files[preferred]
  delete world.files[staleStage]
  world.files[tasks] = canvas('施工任务')
  expect(await restore()).toContain('项目活图（Release·doing任务.json｜')
})

test('SDK 活图无指针时按修改时间排序，时间相同按逻辑路径，未知时间跳过', async ($, on) => {
  const root = '/tmp/repo/.map/maps'
  const alpha = `${root}/Alpha.json`
  const beta = `${root}/Beta.json`
  const overview = `${root}/总览.json`
  const { world } = setup(on, {
    [beta]: canvas('候选乙'),
    [alpha]: canvas('候选甲'),
    [overview]: canvas('总览'),
  })
  await start($)
  const restore = () => status($, { restore: true })
  expect(await restore()).not.toContain('项目活图')
  world.fileMtimes[alpha] = undefined
  world.fileMtimes[beta] = undefined
  expect(await restore()).not.toContain('项目活图')
  world.fileMtimes[overview] = 100
  world.fileMtimes[beta] = 30
  expect(await restore()).toContain('项目活图（Beta.json｜')
  world.fileMtimes[alpha] = 20
  expect(await restore()).toContain('项目活图（Beta.json｜')
  world.fileMtimes[alpha] = 30
  expect(await restore()).toContain('项目活图（Alpha.json｜')
})

test('SDK 活图按目录元数据拦截各级链接，只读两层和不超过 256 KiB 的 JSON', async ($, on) => {
  const root = '/tmp/repo'
  const catalog = `${root}/.map/maps`
  const map = `${catalog}/phase/Example.json`
  const { world } = setup(on, {
    [map]: canvas('唯一真图'),
    [`${catalog}/OverLimit.json`]: canvas('超限图', [], '界'.repeat(90_000)),
    [`${catalog}/.hidden.json`]: canvas('隐藏文件'),
    [`${catalog}/.cache/Other.json`]: canvas('隐藏目录'),
    [`${catalog}/phase/deep/Other.json`]: canvas('更深的目录'),
    [`${catalog}/phase/NOTE.md`]: '无关正文',
  })
  await start($)
  const restore = () => status($, { restore: true })
  for (const link of [`${root}/.map`, catalog, `${catalog}/phase`, map]) {
    world.links.add(link)
    expect(await restore()).not.toContain('项目活图')
    world.links.delete(link)
  }
  expect(world.fsReads.filter(path => path.startsWith(catalog))).toEqual([])
  expect(world.fsLists).not.toContain(`${catalog}/.cache`)
  expect(world.fsLists).not.toContain(`${catalog}/phase/deep`)
  expect(await restore()).toContain('项目活图（phase/Example.json｜')
  expect(world.fsReads.filter(path => path.startsWith(catalog))).toEqual([map])
})

test('SDK 活图扫描最多 32 个 JSON 文件', async ($, on) => {
  const catalog = '/tmp/repo/.map/maps'
  const files = Object.fromEntries(Array.from({ length: 33 }, (_, i) =>
    [`${catalog}/${String(i).padStart(2, '0')}.json`, '{']))
  const { world } = setup(on, files)
  await start($)
  expect(await status($, { restore: true })).not.toContain('项目活图')
  expect(world.fsReads.filter(path => path.startsWith(catalog))).toHaveLength(32)
})

test('SDK 活图优先保留定案与在途任务，保留组上下文并在预算内折叠已验项', async ($, on) => {
  const map = '/tmp/repo/.map/maps/Demo.json'
  const { world } = setup(on, {
    [map]: canvas('示例图', [
      ...Array.from({ length: 30 }, (_, i) => ({ id: `done-${i}`, title: `检查已通过 ${i}`, color: 'emerald' })),
      { id: 'next', title: '列入计划', color: 'slate', group: 'release' },
      { id: 'running', title: '正在联调', color: 'blue', group: 'release' },
      { id: 'blocked', title: '等待确认', color: 'amber', group: 'release', badge: '需复核' },
      { id: 'limit', title: '线上只读', color: 'rose', group: 'release' },
      { id: 'rule', title: '先验证再交付', color: 'violet', group: 'release' },
      { id: 'decision', title: '采用公开样例', color: 'indigo', group: 'release' },
      { id: 'release', title: '发布', kind: 'group' },
    ], '交付安排'),
    '/tmp/repo/.map/maps/.notes/demo.md': '不应读取的备注',
  })
  await start($)
  const restore = await status($, { restore: true })
  const outline = mapOutline(restore)
  expect(restore).toContain('｜节选）')
  expect(outline).toMatch(/^示例图[\s\S]+交付安排/)
  expect(outline).toMatch(/发布[^\n]+采用公开样例[^]*先验证再交付[^]*线上只读[^]*等待确认[^\n]+需复核[^]*正在联调[^]*列入计划[^]*已验[^\n]*\d/)
  expect(outline).not.toMatch(/\brelease\b|不应读取的备注/)
  expect([...outline].length).toBeLessThanOrEqual(1200)
  expect(outline.split('\n').length).toBeLessThanOrEqual(24)

  world.files[map] = canvas('详细示例图', Array.from({ length: 12 }, (_, i) => ({
    id: `task-${i}`, title: `交付要求 ${i}`, summary: '复核😀'.repeat(100),
    color: i < 6 ? 'indigo' : 'emerald',
  })))
  const detailed = await status($, { restore: true })
  expect(detailed).toContain('｜节选）')
  expect(mapOutline(detailed)).toMatch(/交付要求 0[^]*已验 \d+ 项折叠/)
  expect([...mapOutline(detailed)].length).toBeLessThanOrEqual(1200)
})

test('SDK 首行关口用于选择阶段图，未知色值保留目标与任务', async ($, on) => {
  const root = '/tmp/repo/.map/maps'
  const board = '/tmp/repo/docs/status.md'
  const { world } = setup(on, {
    [board]: '# doing',
    [root + '/doing.json']: canvas('通用图'),
    [root + '/doing/doing·delivery.json']: JSON.stringify({ schemaVersion: '3.0', title: '交付图', edges: [],
      nodes: [{ title: 'Ship', color: { toString: 1 } }] }),
  })
  await start($)
  const restored = await status($, { goal: '交付目标', constraints: ['保留接口'], board, restore: true })
  for (const expected of ['交付目标', '保留接口', 'doing/doing·delivery.json', 'Ship']) expect(restored).toContain(expected)
  expect((await $.prompt.compose(compose)).sections.at(-1)?.text).toContain('Ship')
  world.files[board] = '# doing.json'
  expect(await status($, { restore: true })).toContain('项目活图（doing.json｜')
  for (const heading of ['# Release-doing阶段 当前活图「doing」', '# 当前活图《doing》']) {
    world.files[board] = heading
    expect(await status($, { restore: true })).toContain('项目活图（doing.json｜')
  }
})

test('SDK 活图输出仅保留画布摘要，清除绝对路径和内部哈希', async ($, on) => {
  const signature = '8416065a9505017bf8105547'
  const logicalName = `session-${signature}_review`
  const map = `/tmp/repo/.map/maps/${logicalName}/${logicalName}.json`
  const source = canvas(`示例图 文件:/opt/example/private.txt ${logicalName} vscode://file/R:/example/review.md`, [{
    id: 'task', title: '交付样例', summary: 'C:\\Example\\secret.md 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  }], '计划见 `D:\\Example Folder\\private.md`、\\\\ExampleShare\\folder\\secret.md 和 https://example.org/guide')
  const { world } = setup(on, { [map]: source })
  await start($)
  const restore = await status($, { restore: true })
  expect(mapOutline(restore)).toContain('交付样例')
  expect(mapOutline(restore)).toContain('https://example.org/guide')
  expect(restore).not.toContain(signature)
  expect(restore).not.toContain('R:/example/review.md')
  expect(restore).not.toMatch(/\/opt\/|ExampleShare|Example Folder|private\.md|C:\\Example|0123456789abcdef|\/tmp\/repo/)
  expect(world.fsReads).toContain(map)
})

test('SDK 自定义入口只在缺件时回落技能入口，拒绝非法路径、链接和读取错误', async ($, on) => {
  const fallback = `${SKILL}/SKILL.md`
  const custom = `${SKILL}/entries/OLD.md`
  const { world } = setup(on, { ...FILES })
  const setEntry = (entryFile: string) => {
    world.files[CONFIG_PATH] = JSON.stringify({ skillDir: SKILL, entryFile })
  }
  const restore = () => status($, { role: 'reviewer', restore: true })
  await start($)
  setEntry('entries/OLD.md')
  expect(await restore()).toContain('入口（SKILL.md｜')
  expect((await $.prompt.compose(compose)).sections.at(-1)?.text).toContain('入口原文第一句')
  world.files[custom] = '自定义入口'
  expect(await restore()).toContain('入口（entries/OLD.md｜')
  world.readErrors[custom] = 'ENOENT'
  expect(await restore()).toContain('入口（SKILL.md｜')
  world.readErrors[custom] = 'EACCES: /tmp/ENOENT/OLD.md'
  expect(await status($, { role: 'reviewer' })).toContain('无读取权限')
  expect(await restore()).not.toContain('入口（')
  delete world.readErrors[custom]
  world.links.add(custom)
  expect(await status($, { role: 'reviewer' })).toContain('路径不能经过链接')
  expect(await restore()).not.toContain('入口（')
  setEntry('../OLD.md')
  expect(await status($, { role: 'reviewer' })).toContain('非法路径段')
  setEntry('bad\0name.md')
  expect(await status($, { role: 'reviewer' })).toContain('非法路径段')
  world.files[CONFIG_PATH] = JSON.stringify({ entryFile: 'old?.md', skillDir: 'R:' + SKILL })
  expect(await status($, { role: 'reviewer' })).toContain('非法路径段')
  expect(await restore()).not.toContain('入口（')
  setEntry('missing.md')
  world.links.add(fallback)
  expect(await restore()).not.toContain('入口（')
})

test('SDK 只注入会话显式绑定的文件，独立看板标记角色未绑', async ($, on) => {
  const board = '/tmp/repo/docs/STATUS.md'
  const bossBoard = '/tmp/repo/private/MASTER.md'
  const text = '# 当前阶段\r\n仍需保留原文 \r\n'
  setup(on, { ...FILES, [board]: text, [bossBoard]: '总索引正文' }, {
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
  await status($, { board })
  const restored = await status($, { restore: true })
  expect(restored).toContain(`【已原样注入文件清单】角色：未绑｜看板顶（STATUS.md，版本 ${await versionOf(text)}，完整）`)
  expect(restored).toContain(`――― 看板顶（STATUS.md｜版本 ${await versionOf(text)}｜完整）―――\n${text}`)
  expect(restored).not.toMatch(/总索引正文|MASTER\.md|角色卡|阶段单关/)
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

test('第三与第四次原生确认各提醒一次，预计算、子代理、失败与重放均不推进', async ($, on) => {
  const { world, clock } = setup(on, FILES)
  await start($)
  await $.tool.call({ tool: COMPACT, keep: '已保存', constraints: ['原样约束'] })
  await clock.advance(500)
  await runQueued($, world, clock)
  const repeat = world.commands[0]!
  const prompt = async () => (await $.prompt.compose(compose)).sections.map(section => section.text).join('\n\n')
  const after = (count: number) => `【换窗提醒】本会话已累计压缩 ${count} 次，继续长跑易失忆；建议完成当前交接后另开新会话。`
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
  expect(outputs.filter(output => output.endsWith(after(3))).length).toBe(1)
  expect(await prompt()).not.toContain('【换窗提醒】')

  await $.tool.call({ tool: COMPACT })
  await clock.advance(500)
  await runQueued($, world, clock)
  const fourth = await status($, { restore: true })
  expect(fourth).toBe(`${CONSTRAINTS_MARK}\n原样约束\n\n${MARK}\n已保存\n\n${after(4)}`)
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

test('config.json 支持 UTF-8 BOM；拒绝 entryFile / roleFilePattern 路径穿越与非法 role', async ($, on) => {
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
  expect(composed).not.toContain('绝不该被读到的越界文件')
  expect(composed).toContain('不能包含 .. 或非法路径段')

  // 换成合法的带 BOM 配置可正常读取
  world.files[CONFIG_PATH] = `\uFEFF${JSON.stringify({
    skillDir: '/tmp/bom-skill',
    entryFile: 'SKILL.md',
    roleFilePattern: 'roles/{role}.md',
  })}`
  world.files['/tmp/bom-skill/roles/lead.md'] = '\uFEFF带 BOM 的领队卡'
  const validText = (await $.prompt.compose(compose)).sections[1]?.text ?? ''
  expect(validText).toContain('正常入口')
  expect(validText).toContain('带 BOM 的领队卡')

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
  expect(directInvalid.text).toContain('角色名不合法')
})

test('系统提示末尾加常驻段：支持 goal、role、board，看板在第二个一级标题前截住', async ($, on) => {
  setup(on, FILES)
  await start($)
  await $.tool.call({
    tool: STATUS,
    goal: '保持外部接口零破坏兼容',
    role: 'reviewer',
    board: '/tmp/repo/docs/STATUS.md',
  })

  const { sections } = await $.prompt.compose(compose)
  expect(sections.length).toBe(2)
  const last = sections[1]
  expect(last?.id).toBe('compact-switch:resident')
  expect(last?.scope).toBe('session')
  const text = last?.text ?? ''
  expect(text.startsWith('【压缩开关常驻原文】')).toBe(true)
  expect(LOCAL_TIME_RE.test(text)).toBe(true)
  expect(text).toContain('保持外部接口零破坏兼容')
  expect(text).toContain('入口原文第一句')
  expect(text).toContain('审查卡原文')
  expect(text).toContain('现在在定什么')
  expect(text).toContain('# 代码块里的注释不算')
  expect(text).toContain('# 四个反引号块里的三反引号不关块，这行也不算')
  expect(text).toContain('块后面的正文')
  expect(text).not.toContain('历史记录')
  expect(text).toContain('mcp__compact-switch__compact')
  expect(text).toContain('mcp__compact-switch__status')
  expect(text).toContain('ToolSearch 后面')
})

test('独立设置 goal 或独立设置 board（均不设 role）也能组装常驻段；未设任何常驻项只放一行通用提示', async ($, on) => {
  setup(on, FILES)
  await start($)

  // 未设置任何常驻项：只加一行极简通用提示
  const plain = await $.prompt.compose(compose)
  expect(plain.sections.length).toBe(2)
  const hint = plain.sections[1]
  expect(hint?.id).toBe('compact-switch:hint')
  expect(hint?.scope).toBe('session')
  const line = hint?.text ?? ''
  expect(line).toContain('ToolSearch 载入 mcp__compact-switch__status')
  expect(line).toContain(`或 ${COMPACT}。做完这步且旧记录无用时，只写 keep，自调压缩工具，禁让用户执行 /compact。`)
  expect(line).toContain('goal 和 constraints 仅初设或用户明确变更时更新。')
  expect(/\b(?:board|role)\b/.test(line)).toBe(false)
  expect(line.includes('\n')).toBe(false)
  expect([...line].length).toBeLessThan(160)
  expect(line).not.toContain('入口原文第一句')
  expect(line).not.toContain('领队卡原文')

  const plainStatus = await status($)
  expect(plainStatus).toContain('常驻段：未设置常驻项，不常驻；组装系统提示时只在末尾放一行提示')
  expect(plainStatus).toContain('插件版本：读不到')
  expect((await $.command.run(command('status'))).text).toContain('角色 未报')

  // 仅设 goal（无 role、无 board）
  await $.tool.call({ tool: STATUS, goal: '完成导出校验与回归单测' })
  const goalOnly = (await $.prompt.compose(compose)).sections
  expect(goalOnly[1]?.id).toBe('compact-switch:resident')
  expect(goalOnly[1]?.text).toContain('完成导出校验与回归单测')
  expect(goalOnly[1]?.text).not.toContain('入口原文第一句')
  expect(goalOnly[1]?.text).not.toContain('看板顶')

  // 再单独补上 board（仍无 role）
  await $.tool.call({ tool: STATUS, board: 'docs/STATUS.md' })
  const goalAndBoard = (await $.prompt.compose(compose)).sections
  expect(goalAndBoard[1]?.id).toBe('compact-switch:resident')
  expect(goalAndBoard[1]?.text).toContain('完成导出校验与回归单测')
  expect(goalAndBoard[1]?.text).toContain('现在在定什么')
  expect(goalAndBoard[1]?.text).not.toContain('入口原文第一句')
})

test('通用角色寻址：支持环境变量覆盖、config.json 自定义模板及无模板四级自动探测', async ($, on) => {
  const genericFiles = {
    '/tmp/generic-skills/SKILL.md': '通用入口正文',
    '/tmp/generic-skills/roles/lead.md': 'roles 目录下的领队卡',
    '/tmp/generic-skills/team/reviewer/ROLE.md': 'team/ROLE.md 审查卡',
    '/tmp/generic-skills/team/builder/SKILL.md': 'team/SKILL.md 执行卡',
    '/tmp/generic-skills/team/scout/profile.md': 'team 唯一 md 调查卡',
    '/tmp/generic-skills/team/multi/a.md': '多文件 A',
    '/tmp/generic-skills/team/multi/b.md': '多文件 B',
  }
  setup(on, genericFiles, { env: { COMPACT_SWITCH_SKILL_DIR: '/tmp/generic-skills/' } })
  await start($)

  // 1) roles/{role}.md
  await $.tool.call({ tool: STATUS, role: 'lead' })
  expect((await $.prompt.compose(compose)).sections[1]?.text).toContain('roles 目录下的领队卡')

  // 2) team/{role}/ROLE.md
  await $.tool.call({ tool: STATUS, role: 'reviewer' })
  expect((await $.prompt.compose(compose)).sections[1]?.text).toContain('team/ROLE.md 审查卡')

  // 3) team/{role}/SKILL.md
  await $.tool.call({ tool: STATUS, role: 'builder' })
  expect((await $.prompt.compose(compose)).sections[1]?.text).toContain('team/SKILL.md 执行卡')

  // 4) team/{role}/ 下唯一 .md 文件自动采用
  await $.tool.call({ tool: STATUS, role: 'scout' })
  expect((await $.prompt.compose(compose)).sections[1]?.text).toContain('team 唯一 md 调查卡')

  // team/{role}/ 下有多个 .md 文件时不盲猜
  const multiReply = await status($, { role: 'multi' })
  expect(multiReply).toContain('注意：角色卡 multi（读不到：文件不存在）')
})

test('恢复时在角色卡与看板顶之间挂载当前阶段单关，缺文件或首行未标阶段时跳过', async ($, on) => {
  const board = '/tmp/repo/docs/索引.md'
  const { world } = setup(on, {
    ...FILES,
    [`${SKILL}/team/boss/ROLE.md`]: 'Boss 角色卡',
    [`${SKILL}/team/boss/doing.md`]: '  施工原话\r\n末行  ',
    [`${SKILL}/team/planner-lead/ROLE.md`]: '领队角色卡',
    [`${SKILL}/team/planner-lead/end.md`]: '收尾原话',
  })
  await start($)
  for (const [role, stage, stageText] of [
    ['boss', 'doing', '  施工原话\r\n末行  '],
    ['planner-lead', 'end', '收尾原话'],
  ] as const) {
    const title = `# 当前处于项目-${stage}阶段`
    world.files[board] = `\n \t\n${title}`
    const text = await status($, { restore: true, role, board })
    const rolePath = `${SKILL}/team/${role}/ROLE.md`
    expect(text.endsWith([
      `――― 角色卡 ${role}（team/${role}/ROLE.md｜版本 ${await versionOf(world.files[rolePath]!)}｜完整）―――\n${world.files[rolePath]}`,
      `――― 阶段单关 ${role}/${stage}（team/${role}/${stage}.md｜版本 ${await versionOf(stageText)}｜完整）―――\n${stageText}`,
      `――― 看板顶（索引.md｜版本 ${await versionOf(world.files[board]!)}｜完整）―――\n\n \t\n${title}`,
    ].join('\n\n'))).toBe(true)
  }
  world.files[board] = '# 当前处于项目-doing阶段'
  expect(await status($, { restore: true, role: 'reviewer', board })).not.toContain('阶段单关')
  world.files[board] = '# 普通看板\n项目-doing阶段'
  expect(await status($, { restore: true, role: 'boss', board })).not.toContain('阶段单关')
})

test('扁平角色卡只读 team 目录里的阶段文件，并跳过目录连接和文件链接', async ($, on) => {
  const root = '/tmp/flat-roles'
  const board = '/tmp/repo/docs/索引.md'
  const roleDir = `${root}/team/reviewer`
  const stage = `${roleDir}/doing.md`
  const { world } = setup(on, {
    [`${root}/roles/reviewer.md`]: '扁平角色原话',
    [`${root}/roles/doing.md`]: '错误的平级文件',
    [stage]: '正确的施工单关',
    [board]: '# 项目-doing阶段',
  }, { env: { COMPACT_SWITCH_SKILL_DIR: root } })
  await start($)
  const restore = () => status($, { role: 'reviewer', board, restore: true })
  expect(await restore()).toMatch(/扁平角色原话[\s\S]+正确的施工单关[\s\S]+看板顶/)
  for (const link of [`${root}/team`, roleDir, stage]) {
    world.links.add(link)
    const text = await restore()
    expect(text).toMatch(/扁平角色原话[\s\S]+看板顶/)
    expect(text).not.toMatch(/阶段单关|正确的施工单关|错误的平级文件/)
    world.links.delete(link)
  }
})

test('Claude 恢复跳过带链接的配置入口和自定义角色卡', async ($, on) => {
  const board = '/tmp/repo/docs/索引.md'
  const entry = `${SKILL}/SKILL.md`
  const card = `${SKILL}/cards/reviewer.md`
  const { world } = setup(on, {
    [CONFIG_PATH]: JSON.stringify({ skillDir: SKILL, entryFile: 'SKILL.md', roleFilePattern: 'cards/{role}.md' }),
    [entry]: '链接入口文字',
    [card]: '链接角色卡文字',
    [board]: '# 项目-doing阶段',
  })
  await start($)
  const restore = () => status($, { role: 'reviewer', board, restore: true })
  expect(await restore()).toMatch(/链接入口文字[\s\S]+链接角色卡文字/)
  world.links.add(entry)
  const withoutEntry = await restore()
  expect(withoutEntry).toContain('链接角色卡文字')
  expect(withoutEntry).not.toContain('链接入口文字')
  world.links.delete(entry)
  world.links.add(card)
  const withoutCard = await restore()
  expect(withoutCard).toMatch(/链接入口文字[\s\S]+看板顶/)
  expect(withoutCard).not.toContain('链接角色卡文字')
})

test('Claude 恢复兼容 Windows 路径大小写并拦截目录连接', async ($, on) => {
  const { world } = setup(on, {}, { caseInsensitiveReads: true })
  await start($)
  const restore = () => status($, { role: 'reviewer', restore: true })
  const roots = [
    ['C:/tmp/ntfs-roles', '/tmp/ntfs-roles'],
    ['\\\\server\\share\\skill', '//server/share/skill'],
    ['/tmp/posix-roles', '/tmp/posix-roles'],
  ] as const
  for (const [skillDir, diskRoot] of roots) {
    world.files[CONFIG_PATH] = JSON.stringify({ skillDir, entryFile: 'cards/entry.md', roleFilePattern: 'cards/{role}.md' })
    world.files[diskRoot + '/Cards/Entry.MD'] = '磁盘入口原文'
    world.files[diskRoot + '/Cards/Reviewer.MD'] = '磁盘配置卡原文'
    world.files[diskRoot + '/roles/Reviewer.MD'] = '磁盘通用卡原文'
    if (skillDir.startsWith('/')) {
      expect(await restore()).not.toMatch(/磁盘入口原文|磁盘配置卡原文/)
      continue
    }

    expect(await restore()).toMatch(/磁盘入口原文[\s\S]+磁盘配置卡原文/)
    // A second case-folded candidate must not hide a junction.
    world.files[diskRoot + '/CARDS/Entry.MD'] = '根外入口原文'
    world.links.add(diskRoot + '/CARDS')
    expect(await restore()).not.toMatch(/磁盘入口原文|磁盘配置卡原文|根外入口原文/)
    world.files[CONFIG_PATH] = JSON.stringify({ skillDir, entryFile: 'Cards/Entry.MD' })
    expect(await restore()).toMatch(/磁盘入口原文[\s\S]+磁盘通用卡原文/)

    world.files[CONFIG_PATH] = JSON.stringify({ skillDir, entryFile: 'cards/entry.md', roleFilePattern: 'cards/{role}.md' })
    delete world.files[diskRoot + '/CARDS/Entry.MD']
    world.links.add(diskRoot + '/Cards')
    expect(await restore()).not.toMatch(/磁盘入口原文|磁盘配置卡原文/)
  }
})

test('COMPACT_SWITCH_ROLE_PATTERN 环境变量显式指定角色路径模板', async ($, on) => {
  const custom = {
    '/tmp/custom-skill/SKILL.md': '自定义入口',
    '/tmp/custom-skill/cards/lead-card.md': '按环境变量模板找到的卡',
  }
  setup(on, custom, {
    env: {
      COMPACT_SWITCH_SKILL_DIR: '/tmp/custom-skill',
      COMPACT_SWITCH_ROLE_PATTERN: 'cards/{role}-card.md',
    },
  })
  await start($)
  await $.tool.call({ tool: STATUS, role: 'lead' })
  const text = (await $.prompt.compose(compose)).sections[1]?.text ?? ''
  expect(text).toContain('自定义入口')
  expect(text).toContain('按环境变量模板找到的卡')
})

test('卡和看板在磁盘上改了，下一次组装（压缩之后）常驻段跟着变', async ($, on) => {
  const { world } = setup(on, FILES)
  await start($)
  await $.tool.call({ tool: STATUS, role: 'reviewer', board: '/tmp/repo/docs/STATUS.md' })
  expect((await $.prompt.compose(compose)).sections[1]?.text).toContain('审查卡原文')

  world.files[`${SKILL}/team/reviewer/ROLE.md`] = '审查卡改过一句'
  world.files['/tmp/repo/docs/STATUS.md'] = '# 项目状态\n换了一条\n# 历史记录'
  const text = (await $.prompt.compose(compose)).sections[1]?.text ?? ''
  expect(text).toContain('审查卡改过一句')
  expect(text).not.toContain('审查卡原文')
  expect(text).toContain('换了一条')
})

test('旧版存下的设置照旧：存了角色和看板的照常常驻', async ($, on) => {
  setup(on, FILES, { stored: { 'session:s1': { role: 'lead', paused: false, board: '/tmp/repo/docs/STATUS.md' } } })
  await start($)
  const last = (await $.prompt.compose(compose)).sections[1]
  expect(last?.id).toBe('compact-switch:resident')
  expect(last?.text).toContain('领队卡原文')
  expect(await status($)).toContain('角色：lead')
})

test('看板超长截断，字数只算原文；文件缺失不出错；暂停时不加', async ($, on) => {
  const long = `# 看板\n${'字'.repeat(7000)}`
  const { world } = setup(on, { '/tmp/repo/LONG.md': long }, { env: { COMPACT_SWITCH_SKILL_DIR: '/tmp/missing-skill' } })
  await start($)
  await $.tool.call({ tool: STATUS, role: 'lead', board: 'MISSING.md' })

  // 三份都读不到，不抛错
  let text = (await $.prompt.compose(compose)).sections[1]?.text ?? ''
  expect(text).toContain('读不到：文件不存在')

  await $.tool.call({ tool: STATUS, board: 'LONG.md' })
  text = (await $.prompt.compose(compose)).sections[1]?.text ?? ''
  expect(text).toContain('（以下截断，原文见文件）')
  expect(text).toContain(`看板顶（LONG.md｜版本 ${await versionOf(long)}｜节选）`)
  expect(text).toContain('字'.repeat(1490))
  expect(text).not.toContain('字'.repeat(1501))
  const now = await status($)
  expect(now).toContain('：1,500 字，超过 1500 字，已截断')

  world.files['/tmp/repo/LONG.md'] = '# 短看板'
  await $.command.run(command('off'))
  const paused = await $.prompt.compose(compose)
  expect(paused.sections.length).toBe(1)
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
