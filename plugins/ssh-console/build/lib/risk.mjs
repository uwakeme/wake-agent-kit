/**
 * Heuristic detection of destructive remote commands.
 *
 * This matches the command text only. A determined caller can obfuscate a
 * dangerous command, so the guardrail is a safety net for honest mistakes,
 * not a sandbox. The UI states this limitation next to every approval card.
 */
const RULES = [
  { id: 'rm_recursive', re: /\brm\s+(?:-\w+\s+)*-\w*r\w*\b/i, why: '递归删除（rm -r）' },
  { id: 'rm_system_path', re: /\brm\b[^\n]*\s\/(etc|bin|usr|boot|lib|lib64|sbin|var|opt)\b/i, why: '删除系统目录' },
  { id: 'mkfs', re: /\bmkfs(\.\w+)?\b/i, why: '格式化文件系统' },
  { id: 'dd_device', re: /\bdd\b[^\n]*\bof=\/dev\//i, why: 'dd 写入裸设备' },
  { id: 'wipefs', re: /\bwipefs\b/i, why: '擦除文件系统' },
  { id: 'fork_bomb', re: /:\s*\(\s*\)\s*\{[^}]*\}\s*;?\s*:/, why: 'fork 炸弹' },
  { id: 'power', re: /\b(shutdown|reboot|poweroff|halt)\b/i, why: '关机或重启' },
  { id: 'init_power', re: /\binit\s+[06]\b/i, why: '关机或重启' },
  { id: 'drop_db', re: /\bdrop\s+(database|schema|table)\b/i, why: '删除数据库对象' },
  { id: 'truncate_table', re: /\btruncate\s+table\b/i, why: '清空表数据' },
  { id: 'delete_all_rows', re: /\bdelete\s+from\s+[\w.`"]+\s*(;|$)/i, why: '无 WHERE 的全表删除' },
  { id: 'chmod_root', re: /\bchmod\s+(-R\s+)?[0-7]{3,4}\s+\/\b/i, why: '修改根目录权限' },
  { id: 'chown_recursive', re: /\bchown\s+-R\b/i, why: '递归改属主' },
  { id: 'raw_device', re: />\s*\/dev\/(sd|nvme|hd|vd)/i, why: '写入裸设备' },
  { id: 'iptables_flush', re: /\biptables\s+(-F|--flush)\b/i, why: '清空防火墙规则' },
  { id: 'ufw_disable', re: /\bufw\s+disable\b/i, why: '关闭防火墙' },
  { id: 'service_stop', re: /\bsystemctl\s+(stop|disable|mask)\b/i, why: '停用系统服务' },
  { id: 'kill_process', re: /\bkill\s+-9\s+1\b|\bkillall\b|\bpkill\s+-9\b/i, why: '强杀进程' },
  { id: 'account_change', re: /\bpasswd\b|\buserdel\b|\busermod\b|\bgroupdel\b|\bvisudo\b/i, why: '修改账户或密码' },
  { id: 'download_execute', re: /\b(curl|wget)\b[^\n]*\|\s*(sudo\s+)?(ba|z|k)?sh\b/i, why: '下载内容直接执行' },
  { id: 'sudo_pipe', re: /\|\s*sudo\b/i, why: '管道提权' },
  { id: 'docker_prune', re: /\bdocker\s+(system|volume|image)\s+prune\b/i, why: '清理 Docker 资源' },
  { id: 'docker_remove_force', re: /\bdocker\s+(rm|rmi)\s+-\w*f/i, why: '强制删除容器或镜像' },
  { id: 'kubectl_delete', re: /\bkubectl\s+delete\b/i, why: '删除 Kubernetes 资源' },
  { id: 'git_destructive', re: /\bgit\s+(push\s+(--force|-f)|reset\s+--hard|clean\s+-\w*f)/i, why: '不可逆 Git 操作' },
  { id: 'crontab_clear', re: /\bcrontab\s+-r\b/i, why: '删除计划任务' },
  { id: 'sensitive_etc', re: />\s*\/etc\/(passwd|shadow|sudoers)/i, why: '覆写敏感系统文件' },
  { id: 'history_clear', re: /\bhistory\s+-c\b/i, why: '清除命令历史' },
  { id: 'chattr', re: /\bchattr\b/i, why: '修改文件属性' },
];

/**
 * @param {string} command
 * @returns {{ level: 'safe' | 'dangerous', reasons: string[] }}
 */
export function evaluateCommand(command) {
  const text = String(command ?? '');
  const reasons = [];
  for (const rule of RULES) {
    if (rule.re.test(text) && !reasons.includes(rule.why)) reasons.push(rule.why);
  }
  return { level: reasons.length > 0 ? 'dangerous' : 'safe', reasons };
}

/**
 * Does this command need a human decision before it runs?
 * @param {string} command
 * @param {string} mode one of GUARDRAIL_MODES
 */
export function requiresApproval(command, mode) {
  if (mode === 'off') return false;
  if (mode === 'confirm_all') return true;
  return evaluateCommand(command).level === 'dangerous';
}
