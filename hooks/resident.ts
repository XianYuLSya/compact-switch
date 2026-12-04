// 常驻段：目标、用户硬约束、进度看板顶与可选角色，每次现读拼成一段文字。
// prompt.compose 把它加在系统提示末尾；compact、status 用它报字数。
// 没有常驻项的会话只加一行简短通用提示（HINT）。
import type { EngineInterface } from 'claude-code'

export const TOOL_COMPACT = 'mcp__compact-switch__compact'
export const TOOL_STATUS = 'mcp__compact-switch__status'
export const BOARD_LIMIT = 1500
export const CUT_NOTE = '（以下截断，原文见文件）'
export const KEEP_MARK = '【压缩前要求原样保留的话】'
export const isRoleName = (name: string): boolean => /^[A-Za-z0-9_-]+$/.test(name)

const COMPACT_GUIDANCE =
  '做完这步且旧记录无用时，只写 keep，自调压缩工具，禁让用户执行 /compact。' +
  'goal 和 constraints 仅初设或用户明确变更时更新。'

/**
 * 未设置任何常驻项（goal / board / role）的会话，系统提示末尾只加这一行通用提示。
 * 从没见过这个插件的会话照着就能用：先用 ToolSearch 载入工具，按需设常驻项或传 keep 发起压缩。
 */
export const HINT =
  `压缩开关：用 ToolSearch 载入 ${TOOL_STATUS} 或 ${TOOL_COMPACT}。${COMPACT_GUIDANCE}`

/** 单项常驻内容读取情况。 */
export type ResidentPart = {
  /** 核心目标 / 入口 / 角色卡 / 阶段单关 / 看板顶 */
  label: string
  /** 放进常驻段的原文字数（看板顶按截取后算）。 */
  chars: number
  /** 是否成功纳入常驻段。 */
  isRead: boolean
  /** 读不到、未配置或截断时的说明。 */
  note?: string
  /** 文件成功注入时的逻辑文件名、源字节指纹与完整性。 */
  displayName?: string
  version?: string
  complete?: boolean
}

export type Resident = {
  /** 拼好的整段文字。 */
  text: string
  parts: ResidentPart[]
  /** 整段的字数。 */
  total: number
}

export type ResidentConfig = {
  /** 本会话不可丢失的核心目标。 */
  goal?: string | undefined
  constraints?: readonly string[] | undefined
  /** 报过的角色名（如 lead、reviewer）。 */
  role?: string | undefined
  /** 看板或进度文件的绝对路径。 */
  board?: string | undefined
}

type UserConfig = {
  skillDir?: string
  entryFile?: string
  roleFilePattern?: string
  contextWindowTokens?: number
  hardContextTokens?: number
}

/** 按字（码点）数，中文一个字算一个。 */
export const countChars = (text: string): number => [...text].length

/**
 * 毫秒时间格式化为宿主本地时间：`YYYY-MM-DD HH:mm UTC+8` / `UTC-5`。
 * 可选传入 `offsetMinutes`（相对 UTC 的东向分钟偏移，如 480 表示 UTC+8、-300 表示 UTC-5）供跨时区确定性单测使用。
 */
export function localTime(ms: number, offsetMinutes?: number): string {
  const raw = new Date(ms)
  if (Number.isNaN(raw.getTime())) return '未知时间'
  const totalOffsetMin = offsetMinutes ?? -raw.getTimezoneOffset()
  const shifted = new Date(ms + totalOffsetMin * 60_000)
  const pad = (n: number) => String(n).padStart(2, '0')
  const yyyy = shifted.getUTCFullYear()
  const mo = pad(shifted.getUTCMonth() + 1)
  const dd = pad(shifted.getUTCDate())
  const hh = pad(shifted.getUTCHours())
  const mi = pad(shifted.getUTCMinutes())
  const sign = totalOffsetMin >= 0 ? '+' : '-'
  const abs = Math.abs(totalOffsetMin)
  const offH = Math.floor(abs / 60)
  const offM = abs % 60
  const tz = offM === 0 ? `UTC${sign}${offH}` : `UTC${sign}${offH}:${pad(offM)}`
  return `${yyyy}-${mo}-${dd} ${hh}:${mi} ${tz}`
}

/**
 * 看板顶：从开头取到第二个以 `# ` 开头的行之前（代码块里的不算），
 * 最多 BOARD_LIMIT 字，超了截断并注明。代码块围栏按符号和长度配对：
 * 四个反引号开的块，只有不少于四个反引号的行才关。
 * `chars` 是原文部分的字数，不含截断说明。
 */
export function boardTop(text: string): { text: string; isCut: boolean; chars: number; complete: boolean } {
  const lines = text.split('\n')
  let headings = 0
  let fence: { mark: string; size: number } | undefined
  let end = lines.length
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').replace(/\r$/, '')
    const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (run) {
      const marks = run[1] ?? ''
      const rest = run[2] ?? ''
      const mark = marks.charAt(0)
      if (fence === undefined) {
        // 反引号围栏的说明文字里不能再有反引号，否则不是围栏
        if (!(mark === '`' && rest.includes('`'))) fence = { mark, size: marks.length }
      } else if (mark === fence.mark && marks.length >= fence.size && rest.trim() === '') {
        fence = undefined
      }
      continue
    }
    if (fence !== undefined || !line.startsWith('# ')) continue
    headings++
    if (headings === 2) {
      end = i
      break
    }
  }
  const complete = end === lines.length
  const top = complete ? text : lines.slice(0, end).join('\n').trimEnd()
  const chars = [...top]
  if (chars.length <= BOARD_LIMIT) return { text: top, isCut: false, chars: chars.length, complete }
  return {
    text: `${chars.slice(0, BOARD_LIMIT).join('')}\n${CUT_NOTE}`,
    isCut: true,
    chars: BOARD_LIMIT,
    complete: false,
  }
}

/** 用户目录：Windows 的 USERPROFILE，其他系统的 HOME。 */
export async function homeDir($: EngineInterface): Promise<string | undefined> {
  const profile = await $.env.get('USERPROFILE').catch(() => undefined)
  if (profile) return profile.replace(/[\\/]+$/, '')
  const home = await $.env.get('HOME').catch(() => undefined)
  return home ? home.replace(/[\\/]+$/, '') : undefined
}

/** 按 base 用的分隔符接路径：Windows 的路径接成反斜杠。 */
export function joinPath(base: string, ...names: string[]): string {
  const sep = base.includes('\\') ? '\\' : '/'
  return [base.replace(/[\\/]+$/, ''), ...names].join(sep)
}

function expandHome(raw: string, home: string | undefined): string {
  const trimmed = raw.trim()
  if (home !== undefined) {
    if (trimmed === '~') return home
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      const segs = trimmed.slice(2).split(/[\\/]+/).filter(Boolean)
      return segs.length > 0 ? joinPath(home, ...segs) : home
    }
  }
  return trimmed.replace(/[\\/]+$/, '')
}

/**
 * 安全解析角色根目录下的相对子路径（entryFile / roleFilePattern 展开后）：
 * 拒绝绝对路径、盘符前缀、`~`、`.`、`..`，并校验最终路径严格位于 root 目录内部。
 */
export function resolveSafeSubpath(root: string, rel: string): { path: string } | { error: string } {
  const trimmed = rel.trim()
  if (trimmed === '') return { error: '配置子路径为空' }
  if (/^([A-Za-z]:|[\\/]|~([\\/]|$))/.test(trimmed)) {
    return { error: '配置路径须为相对子路径，不能使用绝对路径' }
  }
  const segs = trimmed.split(/[\\/]+/).filter(Boolean)
  if (segs.length === 0 || segs.some(s => s === '.' || s === '..' || s.includes(':'))) {
    return { error: '配置路径不能包含 .. 或非法路径段' }
  }
  const joined = joinPath(root, ...segs)
  const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const normJoined = joined.replace(/\\/g, '/')
  if (!normJoined.startsWith(`${normRoot}/`)) {
    return { error: '配置路径越出角色根目录' }
  }
  return { path: joined }
}

/** 宿主错误可能含文件路径或运行信息，只返回可公开的原因。 */
const readFailure = (err: unknown): string => {
  const text = err instanceof Error ? err.message : String(err)
  if (/ENOENT/.test(text)) return '文件不存在'
  if (/EISDIR/.test(text)) return '路径是目录而非文件'
  if (/EACCES|EPERM/.test(text)) return '无读取权限'
  return '读取失败'
}

async function readFile(
  $: EngineInterface,
  path: string,
): Promise<{ text: string } | { error: string }> {
  try {
    const got = await $.fs.read(path)
    return typeof got === 'string' ? { text: got.replace(/^\uFEFF/, '') } : { error: '不是文本' }
  } catch (err) {
    return { error: readFailure(err) }
  }
}

// FIPS 180-4 SHA-256 round constants and initial state. The SDK hook runs without Node crypto.
const SHA256_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const

const rotateRight = (word: number, count: number) => (word >>> count) | (word << (32 - count))

function sourceVersion(bytes: Uint8Array): string {
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setBigUint64(padded.length - 8, BigInt(bytes.length) * 8n)

  const hash: [number, number, number, number, number, number, number, number] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]
  const words = new Uint32Array(64)
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + 4 * i)
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15]!
      const y = words[i - 2]!
      const small0 = rotateRight(x, 7) ^ rotateRight(x, 18) ^ (x >>> 3)
      const small1 = rotateRight(y, 17) ^ rotateRight(y, 19) ^ (y >>> 10)
      words[i] = words[i - 16]! + small0 + words[i - 7]! + small1
    }

    let [a, b, c, d, e, f, g, h] = hash
    for (const [i, constant] of SHA256_CONSTANTS.entries()) {
      const big1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25)
      const choose = (e & f) ^ (~e & g)
      const first = h + big1 + choose + constant + words[i]!
      const big0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22)
      const majority = (a & b) ^ (a & c) ^ (b & c)
      h = g
      g = f
      f = e
      e = (d + first) >>> 0
      d = c
      c = b
      b = a
      a = (first + big0 + majority) >>> 0
    }

    const state = [a, b, c, d, e, f, g, h]
    for (const [i, word] of state.entries()) hash[i] = (hash[i]! + word) >>> 0
  }
  return hash[0].toString(16).padStart(8, '0')
}

type WorkspaceFile = { text: string; version: string }
type RoleFile = (WorkspaceFile & { displayName: string }) | { error: string }

async function readWorkspaceFile($: EngineInterface, path: string): Promise<WorkspaceFile | { error: string }> {
  if (path.includes('\0')) return { error: '路径不能包含空字符' }
  try {
    const got = await $.fs.read(path, { as: 'bytes' })
    if (typeof got?.base64 !== 'string') return { error: '不是文本' }
    const bytes = Uint8Array.from(atob(got.base64), char => char.charCodeAt(0))
    return { text: new TextDecoder().decode(bytes), version: sourceVersion(bytes) }
  } catch (err) {
    return { error: readFailure(err) }
  }
}

/** 读取可选的 `~/.agents/compact-switch/config.json`（兼容 UTF-8 BOM），不存在或格式不对时视为空配置。 */
export async function loadUserConfig($: EngineInterface, home: string | undefined): Promise<UserConfig> {
  if (home === undefined) return {}
  const cfgPath = joinPath(home, '.agents', 'compact-switch', 'config.json')
  const got = await readFile($, cfgPath)
  if ('error' in got) return {}
  try {
    const parsed = JSON.parse(got.text.replace(/^\uFEFF/, '')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return {}
    const contextWindowTokens = claudeTokens(parsed.contextWindowTokens)
    const hardContextTokens = claudeTokens(parsed.hardContextTokens)
    return {
      ...(typeof parsed.skillDir === 'string' ? { skillDir: parsed.skillDir } : {}),
      ...(typeof parsed.entryFile === 'string' ? { entryFile: parsed.entryFile } : {}),
      ...(typeof parsed.roleFilePattern === 'string' ? { roleFilePattern: parsed.roleFilePattern } : {}),
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
      ...(hardContextTokens !== undefined ? { hardContextTokens } : {}),
    }
  } catch {
    return {}
  }
}

export const positiveTokens = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function claudeTokens(value: unknown): number | undefined {
  if (positiveTokens(value)) return value
  if (!value || typeof value !== 'object') return undefined
  const byHost = value as Record<string, unknown>
  if (positiveTokens(byHost['claude-sdk'])) return byHost['claude-sdk']
  return positiveTokens(byHost.claude) ? byHost.claude : undefined
}

/**
 * 未指定 roleFilePattern 时的通用探测顺序：
 * 1) roles/{role}.md
 * 2) team/{role}/ROLE.md
 * 3) team/{role}/SKILL.md
 * 4) team/{role}/角色.md
 * 5) 若 team/{role}/ 下只有一个非阶段 .md 文件则自动采用该文件
 */
async function probeGenericRole(
  $: EngineInterface,
  root: string,
  role: string,
): Promise<RoleFile> {
  const candidates = [
    joinPath(root, 'roles', `${role}.md`),
    joinPath(root, 'team', role, 'ROLE.md'),
    joinPath(root, 'team', role, 'SKILL.md'),
    joinPath(root, 'team', role, '角色.md'),
  ]
  let firstMiss: { error: string } | undefined
  for (const candidate of candidates) {
    const got = await readRootFile($, root, candidate)
    if (!('error' in got)) return got
    firstMiss ??= got
  }
  const teamRoleDir = joinPath(root, 'team', role)
  const team = await checkRootPath($, root, teamRoleDir, 'dir')
  const entries = 'error' in team ? [] : await $.fs.list(team.path).catch(() => [])
  const mdFiles = entries.filter(entry => entry.kind === 'file' && /\.md$/i.test(entry.name) &&
    !/^(grill|plan|doing|end)\.md$/i.test(entry.name))
  if (mdFiles.length === 1 && mdFiles[0] !== undefined) {
    const safeSingle = resolveSafeSubpath(root, `team/${role}/${mdFiles[0].name}`)
    if ('path' in safeSingle) {
      const got = await readRootFile($, root, safeSingle.path)
      if (!('error' in got)) return got
    }
  }
  return firstMiss ?? { error: '文件不存在' }
}

/**
 * 现读已配置的常驻项（goal / role / board），拼出常驻段。
 * 任一文件读不到只在对应节写明原因，不抛错。
 */
export async function buildResident(
  $: EngineInterface,
  config: ResidentConfig,
  now: number,
  { restore = false, keep = '' } = {},
): Promise<Resident> {
  const parts: ResidentPart[] = []
  const blocks: string[] = []
  const workspaceBlocks: string[] = []
  const injected: string[] = []
  let roleRoot: string | undefined
  const role = config.role?.trim()

  const appendFile = (
    label: string, displayName: string, { text, version }: WorkspaceFile, complete = true, chars = countChars(text), note?: string,
  ) => {
    const completeness = complete ? '完整' : '节选'
    parts.push({ label, chars, isRead: true, displayName, version, complete, ...(note ? { note } : {}) })
    injected.push(`${label}（${displayName}，版本 ${version}，${completeness}）`)
    workspaceBlocks.push(`――― ${label}（${displayName}｜版本 ${version}｜${completeness}）―――\n${text}`)
  }

  if (config.goal) {
    const goalText = config.goal
    parts.push({ label: '核心目标', chars: countChars(goalText), isRead: true })
    blocks.push(`【本会话不可丢失的总目标】\n${goalText}`)
  }

  if (config.constraints?.length) {
    const text = config.constraints.join('\n')
    parts.push({ label: '用户硬约束与禁做项', chars: countChars(text), isRead: true })
    blocks.push(`【用户硬约束与禁做项】\n${text}`)
  }

  if (keep) blocks.push(`${KEEP_MARK}\n${keep}`)

  if (role !== undefined) {
    if (!isRoleName(role)) {
      const note = '角色名不合法（仅允许字母、数字、下划线或连字符）'
      parts.push({ label: '角色卡', chars: 0, isRead: false, note })
      if (!restore) workspaceBlocks.push(`――― 角色卡 ―――\n读不到：${note}`)
    } else {
      // 引擎要求 $.env.get 写字面变量名，便于静态分析列出插件读取的环境变量
      const envSkillRaw = await $.env.get('COMPACT_SWITCH_SKILL_DIR').catch(() => undefined)
      const envPatternRaw = await $.env.get('COMPACT_SWITCH_ROLE_PATTERN').catch(() => undefined)
      const home = await homeDir($)
      const fileCfg = await loadUserConfig($, home)

      const envSkill = envSkillRaw?.trim() || undefined
      const envPattern = envPatternRaw?.trim() || undefined
      const cfgSkill = fileCfg.skillDir?.trim() || undefined
      const cfgPattern = fileCfg.roleFilePattern?.trim() || undefined
      const root = envSkill
        ? expandHome(envSkill, home)
        : cfgSkill
          ? expandHome(cfgSkill, home)
          : undefined

      const recordLoaded = (label: string, got: RoleFile) => {
        if ('error' in got) {
          parts.push({ label, chars: 0, isRead: false, note: `读不到：${got.error}` })
          if (!restore) workspaceBlocks.push(`――― ${label} ―――\n读不到：${got.error}`)
          return
        }
        appendFile(label, got.displayName, got)
      }

      if (root === undefined) {
        const note =
          home === undefined
            ? '找不到用户目录'
            : '未配置角色目录（请设 COMPACT_SWITCH_SKILL_DIR 或 ~/.agents/compact-switch/config.json）'
        parts.push({ label: `角色卡 ${role}`, chars: 0, isRead: false, note })
        if (!restore) workspaceBlocks.push(`――― 角色卡 ${role} ―――\n读不到：${note}`)
      } else {
        roleRoot = root
        const entryRel = fileCfg.entryFile !== undefined ? fileCfg.entryFile.trim() : 'SKILL.md'
        if (entryRel !== '') {
          const safeEntry = resolveSafeSubpath(root, entryRel)
          recordLoaded('入口', 'error' in safeEntry ? safeEntry : await readRootFile($, root, safeEntry.path))
        }

        const roleLabel = `角色卡 ${role}`
        const pattern = envPattern ?? cfgPattern
        if (pattern !== undefined) {
          const safePat = resolveSafeSubpath(root, pattern.replaceAll('{role}', role))
          if ('error' in safePat) {
            recordLoaded(roleLabel, safePat)
          } else {
            let patGot = await readRootFile($, root, safePat.path)
            if ('error' in patGot && envPattern === undefined && envSkill !== undefined) {
              const probed = await probeGenericRole($, root, role)
              if ('text' in probed) patGot = probed
            }
            recordLoaded(roleLabel, patGot)
          }
        } else {
          recordLoaded(roleLabel, await probeGenericRole($, root, role))
        }
      }
    }
  }

  if (config.board !== undefined) {
    const got = await readWorkspaceFile($, config.board)
    if ('error' in got) {
      parts.push({
        label: '看板顶',
        chars: 0,
        isRead: false,
        note: `读不到：${got.error}`,
      })
      if (!restore) workspaceBlocks.push(`――― 看板顶 ―――\n读不到：${got.error}`)
    } else {
      const hasRoleCard = parts.some(part => part.isRead && part.label === `角色卡 ${role}`)
      const firstLine = got.text.trimStart().split(/\r?\n/, 1)[0] ?? ''
      const stage = /-(grill|plan|doing|end)(?=阶段|[^\p{L}\p{N}_-]|$)/u.exec(firstLine)?.[1]
      if (hasRoleCard && roleRoot && role && stage) {
        const stagePath = joinPath(roleRoot, 'team', role, `${stage}.md`)
        const stageFile = await readRootFile($, roleRoot, stagePath)
        if ('text' in stageFile && stageFile.text.trim()) {
          const label = `阶段单关 ${role}/${stage}`
          appendFile(label, stageFile.displayName, stageFile)
        }
      }
      const top = boardTop(got.text)
      const displayName = config.board.split(/[\\/]/).at(-1) ?? ''
      appendFile(
        '看板顶', displayName, { text: top.text, version: got.version }, top.complete, top.chars,
        top.isCut ? `超过 ${BOARD_LIMIT} 字，已截断` : undefined,
      )
    }
  }

  if (injected.length > 0) blocks.push(`【已原样注入文件清单】角色：${role && isRoleName(role) ? role : '未绑'}｜${injected.join('；')}`)
  blocks.push(...workspaceBlocks)

  const head =
    `【压缩开关常驻原文】以下是压缩开关插件常驻在系统提示里的内容，压缩不会丢。` +
    `读于 ${localTime(now)}。磁盘文件改了，要等压缩后重新组装系统提示才换新。`
  const foot =
    `工具：${TOOL_COMPACT}（让本会话这一轮结束后压缩）、${TOOL_STATUS}（读用量和常驻段），` +
    `都在 ToolSearch 后面，用前先用 ToolSearch 载入。${COMPACT_GUIDANCE}`
  const text = (restore ? blocks : [head, ...blocks, foot]).join('\n\n')
  return { text, parts, total: countChars(text) }
}

async function checkRootPath(
  $: EngineInterface, root: string, path: string, leafKind: 'dir' | 'file',
): Promise<{ path: string } | { error: string }> {
  // list() exposes link metadata for every component below the configured root.
  const names = path.slice(joinPath(root, '').length).split(/[\\/]/)
  const isWindows = /^[a-zA-Z]:(?:[\\/]|$)|^\\\\/.test(root)
  let dir = root
  try {
    for (const [index, name] of names.entries()) {
      const kind = index === names.length - 1 ? leafKind : 'dir'
      const entries = await $.fs.list(dir)
      let entry = entries.find(entry => entry.name === name)
      if (entry === undefined && isWindows) {
        const lowerName = name.toLowerCase()
        const matches = entries.filter(entry => entry.name.toLowerCase() === lowerName)
        if (matches.some(entry => entry.isLink !== false)) return { error: '路径不能经过链接' }
        entry = matches[0]
      }
      if (entry === undefined) return { error: '文件不存在' }
      if (entry.isLink !== false) return { error: '路径不能经过链接' }
      if (entry.kind !== kind) return { error: entry.kind === 'dir' ? '路径是目录而非文件' : '路径不是目录' }
      dir = joinPath(dir, entry.name)
    }
  } catch (err) {
    return { error: readFailure(err) }
  }
  return { path: dir }
}

async function readRootFile($: EngineInterface, root: string, path: string): Promise<RoleFile> {
  const checked = await checkRootPath($, root, path, 'file')
  if ('error' in checked) return checked
  const got = await readWorkspaceFile($, checked.path)
  if ('error' in got) return got
  return { ...got, displayName: checked.path.slice(joinPath(root, '').length).replaceAll('\\', '/') }
}

/** 各常驻项的字数一行一份，加合计。 */
export function describeParts(resident: Resident): string[] {
  const lines = resident.parts.map(part => {
    const note = part.note ? `，${part.note}` : ''
    return `- ${part.label}：${part.chars.toLocaleString('en-US')} 字${note}`
  })
  lines.push(`- 常驻段合计（含说明行）：${resident.total.toLocaleString('en-US')} 字`)
  return lines
}
