// 常驻与恢复段：极简路径指针卡（角色、文档与地图路径、核心目标、可选补充）。
// 空项不显示；不再灌入角色卡全文、看板正文或活图节选。
// 没有常驻项的会话在系统提示末尾只加一行首次使用提示（HINT）。
import type { EngineInterface } from 'claude-code'

export const TOOL_COMPACT = 'mcp__compact-switch__compact'
export const TOOL_STATUS = 'mcp__compact-switch__status'
export const BOARD_LIMIT = 1500
export const CUT_NOTE = '（以下截断，原文见文件）'
export const ROLE_MARK = '【角色】'
export const DOCS_MARK = '【文档与地图】'
export const GOAL_MARK = '【目标】'
export const KEEP_MARK = '【补充】'
export const CONSTRAINTS_MARK = '【用户硬约束与禁做项】'

export const isRoleName = (name: string): boolean => /^[A-Za-z0-9_-]+$/.test(name)

export function isValidRole(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return false
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed) || trimmed.includes('\\')) return false
  return true
}

const DEFAULT_ROLES = ['boss', 'planner-lead', 'reviewer', 'builder', 'scout']

function matchesRolePrefix(caller: string, prefix: string): boolean {
  return caller.startsWith(prefix) && /^(?:$|[\s_\-/:：·－—\d])/.test(caller.slice(prefix.length))
}

export function resolveRoleSlug(role: string, aliases: Record<string, string> = {}): string | undefined {
  const trimmed = role.trim()
  if (!trimmed) return undefined
  const lower = trimmed.toLowerCase()
  const alias = Object.entries(aliases).sort(([a], [b]) => b.length - a.length)
    .find(([prefix]) => matchesRolePrefix(lower, prefix.toLowerCase()))
  if (alias) return alias[1]
  for (const slug of DEFAULT_ROLES) {
    if (matchesRolePrefix(lower, slug)) return slug
  }
  return isRoleName(trimmed) ? trimmed : undefined
}

export function docPathKey(entry: string): string {
  const text = entry.trim()
  if (!text) return ''
  let candidate = text
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch !== ':' && ch !== '：') continue
    const isDrive = ch === ':' && i === 1 && /^[A-Za-z]$/.test(text[0] ?? '') && (text[2] === '/' || text[2] === '\\')
    const isScheme = ch === ':' && text.slice(i, i + 3) === '://'
    if (isScheme) break
    if (isDrive) continue
    const rest = text.slice(i + 1).trim()
    if (rest) {
      candidate = rest
      break
    }
  }
  candidate = candidate.replace(/^["'`]|["'`]$/g, '')
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(candidate)) return candidate
  return candidate.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
}

export function normalizeDocs(value: unknown): { docs: string[] } | { problem: string } {
  if (!Array.isArray(value)) {
    return { problem: 'docs 要写非空单行字符串数组（每条写明「用途: 路径」），传 [] 清除。' }
  }
  const out: string[] = []
  const keyIndex = new Map<string, number>()
  for (const raw of value) {
    if (typeof raw !== 'string') {
      return { problem: 'docs 要写非空单行字符串数组（每条写明「用途: 路径」），传 [] 清除。' }
    }
    const item = raw.trim()
    if (!item || /[\r\n\0]/.test(item)) {
      return { problem: 'docs 每条须为非空单行字符串（每条写明「用途: 路径」）。' }
    }
    const key = docPathKey(item)
    if (key && keyIndex.has(key)) {
      out[keyIndex.get(key)!] = item
    } else {
      if (key) keyIndex.set(key, out.length)
      out.push(item)
    }
  }
  return { docs: out }
}

export function mergeDocs(existing: readonly string[] | undefined, incoming: unknown): { docs: string[] } | { problem: string } {
  const clean = normalizeDocs(incoming)
  if ('problem' in clean) return clean
  if (clean.docs.length === 0) return { docs: [] }
  const base = Array.isArray(existing) ? existing.filter(item => typeof item === 'string' && item.trim()) : []
  return normalizeDocs([...base, ...clean.docs])
}

/**
 * 未设置任何常驻项时，系统提示末尾只加这一行首次使用提示。
 */
export const HINT =
  `压缩开关：首次使用请先用 ToolSearch 载入 ${TOOL_STATUS} 存极简三要素（role 角色、docs「用途: 路径」列表、goal 一句话目标），` +
  `可分批记录或跳过。docs 追加，replaceDocs 换入口，keep 整段替换。旧记录无用时自调 ${TOOL_COMPACT} 压缩，禁让用户执行 /compact。`

const FOOT =
  `压缩开关：用 ${TOOL_STATUS} 补充或取回，用 ${TOOL_COMPACT} 自动压缩（用前先 ToolSearch 载入）；禁让用户执行 /compact。`

/** 单项常驻内容统计。 */
export type ResidentPart = {
  /** 角色 / 文档与地图 / 目标 / 硬约束 / 补充 */
  label: string
  /** 放进恢复段的字数。 */
  chars: number
  /** 是否成功纳入。 */
  isRead: boolean
  /** 读不到、未配置或截断时的说明。 */
  note?: string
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
  /** 角色名（中英文均可）。 */
  role?: string | undefined
  /** 文档或地图路径数组（每条写明「用途: 路径」）。 */
  docs?: readonly string[] | undefined
  /** 一句话核心目标。 */
  goal?: string | undefined
  /** 兼容旧会话已存的硬约束。 */
  constraints?: readonly string[] | undefined
  /** 兼容旧会话或显式绑定的看板绝对路径。 */
  board?: string | undefined
}

type UserConfig = {
  roleAliases?: Record<string, string>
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

/** 保留供外部工具/测试使用的看板首段截取函数。 */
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
 * 安全解析角色根目录下的相对子路径：
 * 拒绝绝对路径、盘符前缀、`~`、`.`、`..`，并校验最终路径严格位于 root 目录内部。
 */
export function resolveSafeSubpath(root: string, rel: string): { path: string } | { error: string } {
  const trimmed = rel.trim()
  if (trimmed === '') return { error: '配置子路径为空' }
  if (/^([A-Za-z]:|[\\/]|~([\\/]|$))/.test(trimmed)) {
    return { error: '配置路径须为相对子路径，不能使用绝对路径' }
  }
  const segs = trimmed.split(/[\\/]+/).filter(Boolean)
  const windows = /^(?:[A-Za-z]:|[\\/]{2})/.test(root)
  const invalidWindowsName = (s: string) => windows && (/[<>|"?*\x00-\x1f]|[. ]$/.test(s) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))
  if (segs.length === 0 || segs.some(s => s === '.' || s === '..' || /[:\0]/.test(s) || invalidWindowsName(s))) {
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

const readFailure = (err: unknown): string => {
  const text = err instanceof Error ? err.message : String(err)
  const code = /(?:^|[\s:])(ENOENT|EISDIR|ENOTDIR|EACCES|EPERM)(?=[:\s]|$)/.exec(text)?.[1]
  if (code === 'ENOENT') return '文件不存在'
  if (code === 'EISDIR') return '路径是目录而非文件'
  if (code === 'ENOTDIR') return '路径不是目录'
  if (code === 'EACCES' || code === 'EPERM') return '无读取权限'
  return '读取失败'
}

async function readFile(
  $: EngineInterface,
  path: string,
): Promise<{ text: string } | { error: string }> {
  if (path.includes('\0')) return { error: '路径不能包含空字符' }
  try {
    const got = await $.fs.read(path)
    return typeof got === 'string' ? { text: got.replace(/^\uFEFF/, '') } : { error: '不是文本' }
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
    const aliases = parsed.roleAliases
    const roleAliases = aliases && typeof aliases === 'object' && !Array.isArray(aliases)
      ? Object.fromEntries(Object.entries(aliases).filter(([prefix, slug]) =>
        prefix.trim() && typeof slug === 'string' && isRoleName(slug)).map(([prefix, slug]) => [prefix.trim(), slug]))
      : undefined
    const contextWindowTokens = claudeTokens(parsed.contextWindowTokens)
    const hardContextTokens = claudeTokens(parsed.hardContextTokens)
    return {
      ...(roleAliases && { roleAliases }),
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

async function checkRootPath(
  $: EngineInterface, root: string, path: string, leafKind: 'dir' | 'file',
): Promise<{ path: string } | { error: string }> {
  const names = path.slice(joinPath(root, '').length).split(/[\\/]/)
  const isWindows = /^[a-zA-Z]:(?:[\\/]|$)|^(?:\\\\|\/\/)/.test(root)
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

async function probeRolePath($: EngineInterface, root: string, slug: string): Promise<string | undefined> {
  const candidates = [
    joinPath(root, 'roles', `${slug}.md`),
    joinPath(root, 'team', slug, 'ROLE.md'),
    joinPath(root, 'team', slug, 'SKILL.md'),
    joinPath(root, 'team', slug, '角色.md'),
  ]
  for (const candidate of candidates) {
    const checked = await checkRootPath($, root, candidate, 'file')
    if ('path' in checked) return checked.path
  }
  const team = await checkRootPath($, root, joinPath(root, 'team', slug), 'dir')
  if ('error' in team) return undefined
  const entries = await $.fs.list(team.path).catch(() => [])
  const mdFiles = entries.filter(entry => entry.kind === 'file' && entry.isLink === false && /\.md$/i.test(entry.name) &&
    !/^(grill|plan|doing|end)\.md$/i.test(entry.name))
  if (mdFiles.length === 1 && mdFiles[0] !== undefined) {
    const safeSingle = resolveSafeSubpath(root, `team/${slug}/${mdFiles[0].name}`)
    if ('path' in safeSingle) {
      const checked = await checkRootPath($, root, safeSingle.path, 'file')
      if ('path' in checked) return checked.path
    }
  }
  return undefined
}

async function resolveOptionalRolePointers(
  $: EngineInterface,
  role: string,
  boardPath: string | undefined,
): Promise<string[]> {
  const envSkillRaw = await $.env.get('COMPACT_SWITCH_SKILL_DIR').catch(() => undefined)
  const envPatternRaw = await $.env.get('COMPACT_SWITCH_ROLE_PATTERN').catch(() => undefined)
  const home = await homeDir($)
  const fileCfg = await loadUserConfig($, home)
  const slug = resolveRoleSlug(role, fileCfg.roleAliases)
  if (!slug) return []
  const envSkill = envSkillRaw?.trim() || undefined
  const envPattern = envPatternRaw?.trim() || undefined
  const cfgSkill = fileCfg.skillDir?.trim() || undefined
  const cfgPattern = fileCfg.roleFilePattern?.trim() || undefined
  const root = envSkill ? expandHome(envSkill, home) : cfgSkill ? expandHome(cfgSkill, home) : undefined
  if (!root) return []

  let roleFile: string | undefined
  const pattern = envPattern ?? cfgPattern
  if (pattern !== undefined) {
    const safePat = resolveSafeSubpath(root, pattern.replaceAll('{role}', slug))
    if ('path' in safePat) {
      const checked = await checkRootPath($, root, safePat.path, 'file')
      if ('path' in checked) roleFile = checked.path
      else if (envPattern === undefined && envSkill !== undefined) roleFile = await probeRolePath($, root, slug)
    }
  } else {
    roleFile = await probeRolePath($, root, slug)
  }
  if (!roleFile) return []

  const pointers = [`角色卡: ${roleFile.replaceAll('\\', '/')}`]
  if (boardPath) {
    const got = await readFile($, boardPath)
    if ('text' in got) {
      const firstLine = got.text.trimStart().split(/\r?\n/, 1)[0] ?? ''
      const stage = /-(grill|plan|doing|end)(?=阶段|[^\p{L}\p{N}_-]|$)/u.exec(firstLine)?.[1]
      if (stage) {
        const stageCandidate = joinPath(root, 'team', slug, `${stage}.md`)
        const stageChecked = await checkRootPath($, root, stageCandidate, 'file')
        if ('path' in stageChecked) {
          const stageRead = await readFile($, stageChecked.path)
          if ('text' in stageRead && stageRead.text.trim()) {
            pointers.push(`当前关: ${stageChecked.path.replaceAll('\\', '/')}`)
          }
        }
      }
    }
  }
  return pointers
}

/**
 * 组装极简指针恢复卡：仅输出非空区块（角色、文档与地图、目标、兼容硬约束、补充）。
 */
export async function buildResident(
  $: EngineInterface,
  config: ResidentConfig,
  _now: number,
  { restore = false, keep = '' }: { restore?: boolean; keep?: string; workspaceRoot?: string | undefined } = {},
): Promise<Resident> {
  const parts: ResidentPart[] = []
  const blocks: string[] = []

  const role = config.role?.trim()
  if (role) {
    if (!isValidRole(role)) {
      parts.push({ label: '角色', chars: 0, isRead: false, note: '角色名不合法' })
    } else {
      const pointers = await resolveOptionalRolePointers($, role, config.board)
      const roleLine = pointers.length > 0 ? `${role}（${pointers.join('；')}）` : role
      parts.push({ label: '角色', chars: countChars(roleLine), isRead: true })
      blocks.push(`${ROLE_MARK}\n${roleLine}`)
    }
  }

  const docLines = Array.isArray(config.docs)
    ? config.docs.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim())
    : []
  const seenKeys = new Set(docLines.map(docPathKey).filter(Boolean))
  if (config.board?.trim()) {
    const boardDisplay = config.board.trim().replaceAll('\\', '/')
    const key = docPathKey(boardDisplay)
    if (!seenKeys.has(key)) {
      docLines.push(`进度看板: ${boardDisplay}`)
      if (key) seenKeys.add(key)
    }
  }
  if (docLines.length > 0) {
    const docsText = docLines.join('\n')
    parts.push({ label: '文档与地图', chars: countChars(docsText), isRead: true })
    blocks.push(`${DOCS_MARK}\n${docsText}`)
  }

  const goalText = typeof config.goal === 'string' && config.goal.trim() ? config.goal : ''
  if (goalText) {
    parts.push({ label: '目标', chars: countChars(goalText), isRead: true })
    blocks.push(`${GOAL_MARK}\n${goalText}`)
  }

  if (config.constraints?.length) {
    const text = config.constraints.join('\n')
    parts.push({ label: '硬约束', chars: countChars(text), isRead: true })
    blocks.push(`${CONSTRAINTS_MARK}\n${text}`)
  }

  if (keep.trim()) {
    parts.push({ label: '补充', chars: countChars(keep), isRead: true })
    blocks.push(`${KEEP_MARK}\n${keep}`)
  }

  const text = blocks.length === 0 ? '' : (restore ? blocks : [...blocks, FOOT]).join('\n\n')
  return { text, parts, total: countChars(text) }
}

/** 各常驻项的字数一行一份，加合计。 */
export function describeParts(resident: Resident): string[] {
  const lines = resident.parts.map(part => {
    const note = part.note ? `，${part.note}` : ''
    return `- ${part.label}：${part.chars.toLocaleString('en-US')} 字${note}`
  })
  lines.push(`- 恢复段合计：${resident.total.toLocaleString('en-US')} 字`)
  return lines
}
