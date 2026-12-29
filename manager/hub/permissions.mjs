/** 权限规则与由用户决策唤醒的审批队列。 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const KINDS = ['file', 'command', 'mcp', 'network_handoff'];
const PRESETS = ['fast', 'default', 'strict'];

export function preset_for(config = {}, { harness, cwd, permission_preset }) {
  const workspace = Object.entries(config.workspaces || {}).find(([dir]) => cwd && !path.relative(dir, cwd))?.[1];
  const preset = permission_preset ?? workspace?.[harness] ?? workspace?.preset ?? (typeof workspace === 'string' ? workspace : null) ??
    config.harnesses?.[harness] ?? config.default ?? config.preset ?? 'default';
  if (!PRESETS.includes(preset)) throw new Error('无效的权限档位');
  return preset;
}

function _regex(pattern) {
  if (pattern.startsWith('regex:')) return new RegExp(pattern.slice(6));
  const hit = /^\/(.+)\/([imu]*)$/.exec(pattern);
  return hit && new RegExp(hit[1], hit[2]);
}

export function validate_rule(rule) {
  if (!KINDS.includes(rule.category) || !['allow', 'ask', 'deny'].includes(rule.action) ||
      typeof rule.pattern !== 'string' || !rule.pattern) throw new Error('无效的权限规则');
  _regex(rule.pattern);
  return { ...rule, id: rule.id || randomUUID(), created_at: rule.created_at || new Date().toISOString() };
}

function _score(rule, request) {
  const { category, scope = {}, pattern } = rule;
  if (category !== request.kind || (scope.harness && scope.harness !== request.harness) ||
      (scope.workspace && (!request.cwd || path.relative(scope.workspace, request.cwd))) ||
      (scope.operation && scope.operation !== request.operation) ||
      (scope.depth != null && scope.depth !== request.depth) ||
      (scope.cross_workspace != null && scope.cross_workspace !== request.cross_workspace)) return -1;
  let target = request.target;
  const regex = _regex(pattern);
  let exact = false;
  if (regex) {
    if (!regex.test(target)) return -1;
  } else if (pattern.startsWith('exact:')) {
    if (target !== pattern.slice(6)) return -1;
    exact = true;
  } else if (pattern.startsWith('prefix:')) {
    if (!target.startsWith(pattern.slice(7))) return -1;
  } else {
    let glob = pattern;
    if (category === 'file') {
      glob = glob.replaceAll('\\', '/');
      target = target.replaceAll('\\', '/');
      if (process.platform === 'win32') {
        glob = glob.toLowerCase();
        target = target.toLowerCase();
      }
    }
    const prefix = category === 'command' && target.startsWith(glob + ' ');
    exact = target === glob && category !== 'command';
    if (!exact && !prefix && glob !== '*' && !path.matchesGlob(target, glob)) return -1;
  }
  return (exact ? 1e6 : 0) + pattern.replace(/^(exact|prefix|regex):|[*?]/g, '').length * 10 + Object.keys(scope).length;
}

export function evaluate_permission(config, request) {
  let best = -1;
  let action;
  for (const rule of config.rules || []) {
    const score = _score(rule, request);
    if (score < 0) continue;
    if (rule.action === 'deny') return 'deny';
    if (score >= best) {
      action = rule.action;
      best = score;
    }
  }
  if (action) return action;
  const preset = preset_for(config, request);
  if (preset === 'fast') return 'allow';
  if (preset === 'strict') return 'ask';
  if (request.kind === 'file' && request.operation === 'read') return 'allow';
  if (request.kind === 'network_handoff' && !request.cross_workspace && !request.high_risk) return 'allow';
  return request.kind === 'mcp' && request.internal ? 'allow' : 'ask';
}

export function create_permissions(db, emit = () => {}, defaults = {}) {
  const pending = new Map();
  const config = () => ({ ...(typeof defaults === 'function' ? defaults() : defaults), ...db.settings.get('permissions', {}) });

  function request_approval(request) {
    const { task_id, kind, harness, target, cwd, operation, summary, payload } = request;
    const task = db.tasks.get(task_id);
    if (!task || ['cancelled', 'done', 'failed'].includes(task.status)) return Promise.resolve('cancelled');
    const suggestion = { category: kind, pattern: 'exact:' + target, action: 'allow',
      scope: { harness, workspace: cwd || task.cwd, operation, depth: request.depth, cross_workspace: request.cross_workspace } };
    const approval = db.transaction(() => {
      const row = db.approvals.create({ task_id, harness, kind, target, summary: summary || target,
        payload_json: payload || {}, rule_suggestion_json: suggestion });
      db.tasks.update(task_id, { status: 'waiting_approval' });
      return row;
    });
    // 在发布事件之前安装回调，避免同步审批丢失唤醒信号。
    const promise = new Promise(resolve => pending.set(approval.id, resolve));
    emit('task.updated', db.tasks.get(task_id));
    emit('approval.created', approval);
    return promise;
  }

  function _settle(id, decision) {
    const row = db.transaction(() => {
      const current = db.approvals.get(id);
      if (current?.status !== 'pending') throw new Error('审批不存在或已处理');
      if (decision === 'allow_always') {
        const policy = config();
        const rule = validate_rule(current.rule_suggestion_json);
        db.settings.set('permissions', { ...policy, rules: [...(policy.rules || []), rule] });
      }
      const cancelled = decision === 'cancelled';
      const updated = db.approvals.update(id, { decision, status: cancelled ? 'cancelled' : 'resolved',
        decided_at: new Date().toISOString() });
      const task = db.tasks.get(current.task_id);
      if (task.status === 'waiting_approval' && !db.approvals.list({ task_id: task.id, status: 'pending' }).length) {
        // 服务重启后原 RPC 通道无法复用。保留审批结果，禁止自动重放有副作用的指令。
        const status = cancelled ? 'cancelled' : pending.has(id) ? 'running' : 'paused';
        db.tasks.update(task.id, { status });
      }
      return updated;
    });
    pending.get(id)?.(decision);
    pending.delete(id);
    emit('approval.resolved', row);
    emit('task.updated', db.tasks.get(row.task_id));
    if (decision === 'allow_always') emit('settings.updated', { key: 'permissions' });
    return row;
  }

  function resolve_approval(id, decision) {
    if (!['allow_once', 'allow_always', 'deny'].includes(decision)) throw new Error('无效的审批决定');
    return _settle(id, decision);
  }

  function cancel_task_approvals(task_id) {
    for (const row of db.approvals.list({ task_id, status: 'pending' })) _settle(row.id, 'cancelled');
  }

  async function authorize(request) {
    const action = evaluate_permission(config(), request);
    if (action === 'ask') return request_approval(request);
    return action === 'allow' ? 'allow_once' : 'deny';
  }

  return { config, authorize, request_approval, resolve_approval, cancel_task_approvals,
    requestApproval: request_approval, resolveApproval: resolve_approval, cancelTaskApprovals: cancel_task_approvals };
}
