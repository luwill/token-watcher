import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { SOURCES, DB_PATH, DATA_DIR, EXTRA_ROOTS, isOffline } from './config.js';
import { isUnderRoot, scanOnce } from './scanner.js';
import { zstdInstallHint } from './zstd.js';
import { computeHealth } from './health.js';
import { zcodeQuotaTargets } from './zcodeQuota.js';
import { readClaudeOauthToken } from './claudeUsage.js';
import { getLeaderboardState } from './leaderboard.js';
import { deviceDb } from './devices.js';
import { loadQuotaPolling } from './quotaPolling.js';

/**
 * token-watcher doctor：把面板上的健康自检带到终端，外加环境与库体检。
 * 退出码：0 = 正常或有警示（stale/empty/missing/unavailable），1 = 解析失败、库损坏等错误。
 */
const pad = (s, n) => String(s).padEnd(n, ' ');
const ICON = { ok: '✓', empty: '·', missing: '·', unavailable: '⚠', stale: '⚠', error: '✗' };

export async function runDoctor(store, scannerStats, { log = console.log } = {}) {
  const problems = [];

  log('环境');
  const v = process.version;
  const [maj, min] = v.slice(1).split('.').map(Number);
  const nodeOk = maj > 22 || (maj === 22 && min >= 13);
  log(`  ${nodeOk ? '✓' : '✗'} node ${v}（要求 ≥22.13，node:sqlite 免 flag）`);
  if (!nodeOk) problems.push('node 版过低');
  log(`  ${isOffline() ? '⚠' : '✓'} 离线模式：${isOffline() ? '已开启（跳过汇率/牌价/余额/配额外网请求）' : '关闭'}`);

  // dsh 源依赖外部 zstd：有 dsh 数据却解不开是最常见的"整源归零"成因
  const hasDsh = !!store.db.prepare("SELECT 1 FROM events WHERE tool = 'dsh' LIMIT 1").get();
  if (hasDsh) {
    const zstd = (() => {
      try { execFileSync('zstd', ['--version'], { stdio: 'ignore', timeout: 3000 }); return true; }
      catch { return false; }
    })();
    log(`  ${zstd ? '✓' : '⚠'} 系统 zstd（dsh 多帧会话必需）：${zstd ? '可用' : '未找到，' + zstdInstallHint()}`);
  }

  log('数据库');
  const integrity = String(store.db.prepare('PRAGMA quick_check').get()?.quick_check ?? 'unknown');
  log(`  ${integrity === 'ok' ? '✓' : '✗'} PRAGMA quick_check: ${integrity}`);
  if (integrity !== 'ok') problems.push('数据库完整性检查失败');
  const { n, total } = store.countEvents();
  log(`  ✓ ${DB_PATH}（${n} 事件 / ${(total / 1e6).toFixed(1)}M tokens）`);
  try {
    const backups = readdirSync(join(DATA_DIR, 'backups')).filter(f => f.endsWith('.db'));
    log(`  ${backups.length ? '✓' : '⚠'} 每日备份：${backups.length ? `最近 ${backups.slice(-1)[0]}（共 ${backups.length} 份）` : '尚无（服务跑满 30 秒后生成）'}`);
  } catch { log('  ⚠ 每日备份：尚无（服务跑满 30 秒后生成）'); }

  log('数据源');
  const display = deviceDb(store.db);
  const health = computeHealth(display, scannerStats || {});
  for (const h of health) {
    const src = SOURCES.find(s => s.tool === h.tool);
    const icon = ICON[h.status] ?? '?';
    const tail = [];
    if (h.status === 'missing') tail.push('未找到数据源，可能未安装或未挂载，保留历史');
    if (h.status === 'unavailable') tail.push(`本轮 ${h.read_errors} 处不可读，保留游标并重试`);
    if (h.status === 'stale') tail.push('文件在写但无新事件，疑似格式漂移');
    if (h.status === 'error') tail.push(`解析失败：${h.last_error ?? ''}`);
    if (h.last_error && h.status !== 'error') tail.push(h.last_error);
    log(`  ${icon} ${pad(src?.label ?? h.tool, 12)} ${pad(h.status, 5)} 事件 ${String(h.events).padStart(7)}  ${tail.join('；')}`);
    if (h.status === 'error') problems.push(`${h.tool} 解析失败`);
  }

  if (hasDsh) {
    const pending = store.db.prepare("SELECT COUNT(*) n FROM events WHERE tool = 'dsh' AND trace_id IS NOT NULL").get().n;
    if (pending) log(`  ⚠ DSH 有 ${pending} 条本地 Codex 记录无法与原生请求核对，已保留，可能有重叠。`);
  }
  // 仅体检时统计三段旧键，不在每次文件扫描时遍历历史。
  const legacy = display.prepare(`SELECT tool, COUNT(*) n FROM events
    WHERE tool IN ('doubao', 'doubaowork') AND dedup_key GLOB (tool || ':*:*')
      AND dedup_key NOT GLOB '*:*:*:*' GROUP BY tool`).all();
  for (const { tool, n } of legacy) {
    log(`  ⚠ ${tool} 保留 ${n} 条三段旧键记录，未找到可核对的新阶段，历史合计可能包含重叠用量。`);
  }

  // ccmr 的 transcript 只落盘 Claude Code 采纳的响应；网关用量日志把被放弃、超时和没落盘的请求补回来。
  // 日志缺失不是错误（ccmr < 1.29.0 或网关还没重启），但统计只含落盘部分这件事必须看得见。
  const usageLog = SOURCES.find(s => s.tool === 'ccmr')?.usageLog;
  if (usageLog) {
    const { n, t } = store.ccmrGatewaySupplement();
    const tail = existsSync(usageLog)
      ? `${usageLog}（累计补记 ${n} 条 / ${(t / 1e6).toFixed(1)}M tokens）`
      : `${usageLog} 未找到——需 ccmr ≥ 1.29.0 并重启网关；此前只统计 transcript 落盘的请求`;
    log(`  ${existsSync(usageLog) ? '✓' : '·'} ccmr 网关用量日志：${tail}`);
  }

  // extra roots：多机合并的镜像目录要看得见——同步悄悄断了没人发现，统计会静默缺量
  log('扩展 root（多机合并镜像）');
  const extraPairs = Object.entries(EXTRA_ROOTS).flatMap(([t, roots]) => roots.map((r) => [t, r]));
  if (!extraPairs.length) {
    log('  · 未配置（可选；多台机器用量合并的配方见 README「extra roots」）');
  } else {
    for (const [tool, root] of extraPairs) {
      if (!existsSync(root)) { log(`  ⚠ ${tool} ${root} 目录不存在（未同步/未挂载？恢复后自动续扫）`); continue; }
      let count = 0, newest = 0;
      for (const r of display.prepare('SELECT path, mtime_ms FROM files WHERE tool = ?').all(tool)) {
        if (!isUnderRoot(r.path, root)) continue;
        count++;
        if (r.mtime_ms > newest) newest = r.mtime_ms;
      }
      if (!count) { log(`  · ${tool} ${root} 尚无数据（首次同步后自动入库）`); continue; }
      const idleDays = Math.floor((Date.now() - newest) / 86400_000);
      const when = new Date(newest).toLocaleString('zh-CN');
      log(`  ${idleDays > 7 ? '⚠' : '✓'} ${tool} ${root}（${count} 文件，最新 ${when}${idleDays > 7 ? `，${idleDays} 天无新数据（远端未用或同步中断）` : ''}）`);
    }
  }

  // 凭证探测只报"有没有"，不打印任何值
  log('凭证（只探测存在性，不显示内容）');
  const envPath = join(homedir(), '.ccmr', '.env');
  log(`  ${existsSync(envPath) ? '✓' : '·'} ${envPath}${existsSync(envPath) ? '' : '（无 → 余额轮询跳过，不影响其他功能）'}`);
  const quotaPolling = loadQuotaPolling();
  if (quotaPolling.config_error) log(`  ⚠ ${quotaPolling.config_error}`);
  else if (!quotaPolling.config['claude-code']) log('  · Claude 官方额度查询已关闭（跳过凭证探测）');
  else {
    const claudeTok = await readClaudeOauthToken().catch(() => null);
    log(`  ${claudeTok ? '✓' : '·'} Claude Code OAuth 凭证${claudeTok ? '（官方配额轮询可用）' : '（无 → 面板用 5h 窗口推算兜底）'}`);
  }
  const zcodeTargets = await zcodeQuotaTargets().catch(() => []);
  log(`  ${zcodeTargets.length ? '✓' : '·'} ZCode coding-plan API key${zcodeTargets.length ? `（GLM 配额轮询可用，${zcodeTargets.length} 个）` : '（无 → GLM 配额卡跳过，不影响其他功能）'}`);

  // 排行榜是唯一的出网数据通道，参与状态必须可见（默认关闭也如实展示，不制造"偷偷上报"疑虑）
  log('社区排行榜');
  const lb = getLeaderboardState(store);
  if (!lb.enabled) {
    log('  · 未参与（默认；token-watcher leaderboard on <昵称> 加入，只上报聚合数字）');
  } else {
    const when = lb.last_push_ms ? new Date(lb.last_push_ms).toLocaleString('zh-CN') : '尚未上报';
    log(`  ${lb.last_error ? '⚠' : '✓'} 已参与（昵称「${lb.name}」→ ${lb.url}）`);
    log(`    上次上报 ${when}${lb.last_error ? ` · 失败：${lb.last_error}` : ''}`);
    // 上报失败只警示不置 error：可选的虚荣功能不应把整个 doctor 判红
  }

  log(problems.length ? `结论：${problems.length} 项需要处理（见上）` : '结论：未发现问题');
  return { ok: problems.length === 0, problems };
}

/** 供 bin 使用：先扫一轮拿到新鲜 parse_errors，再体检 */
export async function doctorCommand(store, { log = console.log } = {}) {
  const stats = await scanOnce(store, { quiet: true });
  return runDoctor(store, stats, { log });
}
