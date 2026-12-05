// compact-switch 放在 $.state 里的值（本会话内有效，插件重载后还在）。

/**
 * 一条要求的阶段：waiting（记下了，还没代发）→ sent（已代发 /compact）
 * → compacting（压缩钩子认领了）→ 清掉。
 */
export type CompactSwitchPhase = 'waiting' | 'sent' | 'compacting'

/** 一次待压的要求：compact 工具记下，插件代发一条带编号的 /compact。 */
export type CompactSwitchPending = {
  /** 这条要求的随机编号：/compact 的参数里带着它，压缩钩子凭它认、清也只清它。 */
  id: string
  /** 压缩后必须原样留下的极简补充。 */
  keep: string
  /** 待发时随显式写入更新，代发后冻结；旧要求可能缺字段。 */
  role?: string | null
  docs?: string[]
  goal?: string | null
  constraints?: string[]
  /** 记下的时间，毫秒。 */
  at: number
  /** 走到了哪一步；每次改都带版本写。 */
  phase: CompactSwitchPhase
  /** 代发 /compact 的时间；还没代发为 null。同一编号只代发一次。 */
  sentAt: number | null
}

/** 上一次压缩（主对话、压缩钩子见到的）的记录。 */
export type CompactSwitchLast = {
  /** 触发来源：manual / auto / plugin。 */
  trigger: string
  /** 是否本插件那条要求的压缩、在结果末尾接上了原话。 */
  isOurs: boolean
  /** 接上的是哪条要求（编号）；不是本插件的为 null。 */
  forId: string | null
  /** 压缩前后的 token 数，引擎报的；“后”不含插件接上的原话。 */
  tokensBefore: number | null
  tokensAfter: number | null
  /** 压完的时间，毫秒。 */
  at: number
  /** 本会话已确认的压缩次数。旧记录只供诊断。 */
  confirmedCount?: number
  /** 本次尚未被压后提示或显式恢复读取的快照。 */
  recovery?: CompactSwitchRecovery | null
}

export type CompactSwitchRecovery = {
  role?: string | null
  docs?: string[]
  goal: string | null
  constraints: string[]
  keep: string
}

export type CompactSwitchWatermark = { level: 'soft' | 'hard'; tokens: number }

/** 上一次出错：原因和时间。 */
export type CompactSwitchError = {
  reason: string
  at: number
}

declare module 'claude-code' {
  interface PluginState {
    'compact-switch': {
      pending: CompactSwitchPending | null
      'last-keep-at': number
      last: CompactSwitchLast | null
      error: CompactSwitchError | null
      watermark: CompactSwitchWatermark | null
    }
  }
}
