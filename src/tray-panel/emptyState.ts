/**
 * 托盘面板「空列表」的两种成因判定（纯函数，便于单测）。
 *
 * # 为什么要区分两种空态（用户明确诉求）
 *
 * 最近项目按登录账号隔离：未登录时 Rust 侧 recent_repos_load 必然返回
 * 空数组。若和「已登录但从没打开过仓库」共用一句「还没有打开过项目」，
 * 用户会以为是自己没用过，实际上是压根没登录——在空列表前白困惑。
 * 因此未登录必须明确说「登录后才能查看最近项目」并给出可点的登录入口；
 * 已登录无记录则沿用原有文案，不做无谓改动。
 *
 * # 登录态口径
 *
 * username 来自 Rust 只读命令 get_tray_auth（托盘登录态槽位）：
 * - ''      ：明确未登录 → 提示去登录；
 * - 非空串  ：已登录（主窗口登录/登出时由 set_tray_auth 同步槽位）→ 原有空态；
 * - null    ：尚未读到（首次弹出 invoke 未返回 / 读取失败）→ 保守走原有空态，
 *   绝不把「登录态未知」误报成「未登录」，避免把已登录用户误导去登录页。
 */
export type PanelEmptyState = 'none' | 'logged-out' | 'no-recents'

/**
 * 判定当前应展示哪种空态。
 *
 * @param repoCount 最近项目条数
 * @param username Rust 槽位用户名；null = 登录态未知
 * @returns 'none' 有数据不展示空态 / 'logged-out' 未登录 / 'no-recents' 已登录但无记录
 */
export function resolveEmptyState(repoCount: number, username: string | null): PanelEmptyState {
  // 有真实数据时登录态如何都不影响展示（列表优先，避免空态盖掉内容）
  if (repoCount > 0) {
    return 'none'
  }
  // 只有「明确读到空用户名」才判定为未登录；null 一律按原有空态处理
  return username === '' ? 'logged-out' : 'no-recents'
}
