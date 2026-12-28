/** 按工具设置官方额度查询。 */
import { readFileSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './config.js';

const PATH = join(DATA_DIR, 'quota-polling.json');
const DEFAULT = Object.freeze({ 'claude-code': true });

export function validateQuotaPolling(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return ['配置必须是对象'];
  const keys = Object.keys(config);
  if (keys.length !== 1 || keys[0] !== 'claude-code') return ['仅支持 claude-code'];
  if (typeof config['claude-code'] !== 'boolean') return ['claude-code 必须是布尔值'];
  return [];
}

export function loadQuotaPolling() {
  try {
    const config = JSON.parse(readFileSync(PATH, 'utf8'));
    const errors = validateQuotaPolling(config);
    return errors.length
      ? { config: { 'claude-code': false }, config_error: '额度查询配置无效，已禁用 Claude 官方额度查询，可重新保存设置恢复' }
      : { config, config_error: null };
  } catch (err) {
    if (err.code === 'ENOENT') return { config: { ...DEFAULT }, config_error: null };
    return { config: { 'claude-code': false }, config_error: '额度查询配置无法读取或 JSON 损坏，已禁用 Claude 官方额度查询，可重新保存设置恢复' };
  }
}

export function saveQuotaPolling(config) {
  if (validateQuotaPolling(config).length) throw new Error('额度查询配置校验失败');
  mkdirSync(DATA_DIR, { recursive: true });
  const temp = join(DATA_DIR, `.quota-polling-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(config) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, PATH);
  } catch (err) {
    try { rmSync(temp, { force: true }); } catch { /* 保留原始错误 */ }
    throw err;
  }
}
