import { Db } from './db.js';
import { EventBus } from './events.js';
import { Faults } from './fault.js';
import { TaskService, CreateTaskInput, TaskBundle, StepRow } from './state.js';
import { ModelGateway, ThinkingDepth } from './gateway.js';
import { PermissionService } from './permissions.js';
import { PromptService } from './prompts.js';

export interface Persona {
  id: string;
  name: string;
  identity: string;
  behavior: string;
  capability: string;
  memory: string;
  collaboration: string;
  builtin?: boolean;
}

export const DEFAULT_PERSONAS: Persona[] = [
  {
    id: 'planner',
    name: '规划者 Planner',
    identity: '负责任务拆解与验收标准制定',
    behavior: '先澄清目标，再输出可执行的步骤清单，每步给出完成判据',
    capability: '只读分析，不直接修改代码',
    memory: '保留任务上下文与历史决策',
    collaboration: '向 coder 派发子任务，向 reviewer 提交验收清单',
    builtin: true,
  },
  {
    id: 'coder',
    name: '编码者 Coder',
    identity: '负责实现具体改动',
    behavior: '小步提交，每步说明改了什么、为什么',
    capability: '读写工作区代码、运行测试',
    memory: '记录已修改文件与失败尝试',
    collaboration: '接受 planner 的拆解，完成后交给 reviewer',
    builtin: true,
  },
  {
    id: 'reviewer',
    name: '审查者 Reviewer',
    identity: '负责质量把关',
    behavior: '逐条对照验收标准，指出风险与遗漏',
    capability: '只读审查与运行校验命令',
    memory: '记录问题与整改结论',
    collaboration: '向 coder 反馈修改意见，向 planner 汇报',
    builtin: true,
  },
];

export interface StepExecutor {
  (step: StepRow, bundle: TaskBundle): Promise<Record<string, unknown>>;
}

export interface OrchestratorOptions {
  dek?: Buffer;
  personaId?: string;
  thinkingDepth?: ThinkingDepth;
  modelId?: string;
  userId?: number;
  sessionId?: string;
}

/**
 * Boot 编排器（阶段 3 精简版）：
 * 接令 → 拆子任务 → 角色路由（规划/编码/审查）→ 上下文传递 → 结果聚合。
 * 复用阶段 1b 的 Task/Run/Step 状态机；并发写库走单写者队列。
 */
export class Orchestrator {
  constructor(
    private readonly db: Db,
    private readonly tasks: TaskService,
    private readonly gateway: ModelGateway,
    private readonly permissions: PermissionService,
    private readonly prompts: PromptService,
    private readonly faults: Faults,
    private readonly bus: EventBus,
  ) {}

  listPersonas(): Persona[] {
    const stored = this.db.get('personas');
    const custom: Persona[] = stored ? JSON.parse(stored) : [];
    return [...DEFAULT_PERSONAS, ...custom];
  }

  async savePersona(persona: Persona): Promise<Persona> {
    if (!/^[a-z0-9_-]{2,32}$/.test(persona.id)) throw new Error('人设 id 仅允许小写字母/数字/-/_，长度 2-32');
    const fields: (keyof Persona)[] = ['name', 'identity', 'behavior', 'capability', 'memory', 'collaboration'];
    for (const f of fields) {
      if (typeof persona[f] !== 'string' || !(persona[f] as string).trim()) throw new Error(`人设字段 ${String(f)} 不能为空`);
    }
    const existing = this.listPersonas().filter((p) => !p.builtin);
    const idx = existing.findIndex((p) => p.id === persona.id);
    const next = { ...persona, builtin: false };
    if (idx >= 0) existing[idx] = next;
    else existing.push(next);
    await this.db.set('personas', JSON.stringify(existing));
    return next;
  }

  /** 拆子任务：按角色生成 规划 → 编码 → 审查 三步（可按角色裁剪） */
  decompose(instruction: string, role?: string): CreateTaskInput['steps'] {
    const base: { name: string; role: string; input: Record<string, unknown> }[] = [
      { name: '规划', role: 'planner', input: { instruction, prompt: '拆解任务并给出验收标准' } },
      { name: '编码', role: 'coder', input: { instruction, prompt: '按规划实现改动' } },
      { name: '审查', role: 'reviewer', input: { instruction, prompt: '对照验收标准审查结果' } },
    ];
    if (role === 'planner') return base.slice(0, 1);
    if (role === 'coder') return base.slice(1, 2);
    if (role === 'reviewer') return base.slice(2, 3);
    return base;
  }

  async boot(instruction: string, opts: { role?: string; taskType?: string; personaId?: string; modelId?: string } = {}): Promise<TaskBundle> {
    const title = instruction.trim().slice(0, 60) || '未命名任务';
    return this.tasks.createTask({
      title,
      instruction,
      role: opts.role ?? 'planner',
      recoverPolicy: 'rerun',
      meta: { personaId: opts.personaId ?? 'planner', taskType: opts.taskType ?? 'coding' },
      steps: this.decompose(instruction, opts.role),
    });
  }

  private async defaultExecute(step: StepRow, bundle: TaskBundle, opts: OrchestratorOptions): Promise<Record<string, unknown>> {
    const instruction = bundle.task.instruction;
    const input = JSON.parse(step.input || '{}') as { prompt?: string };

    if (opts.dek) {
      // 有路由且权限允许时走模型网关；否则降级为本地规划占位（不阻塞状态机验收）
      const route = this.gateway.resolveRoute({ role: step.role ?? undefined, taskType: 'coding' });
      if (route) {
        const agent = step.role ?? 'coder';
        const thinking: ThinkingDepth = opts.thinkingDepth ?? 'medium';
        const perm = this.permissions.check({ agent, providerId: route.providerId, capability: 'thinking_depth', value: thinking });
        if (!perm.allowed) throw new Error(perm.reason);
        const merged = this.prompts.merge({ modelId: opts.modelId, userId: opts.userId ?? 1, sessionId: opts.sessionId });
        const res = await this.gateway.chat(
          {
            providerId: route.providerId,
            model: route.model,
            thinkingDepth: thinking,
            taskId: bundle.task.id,
            messages: [
              { role: 'system', content: [merged.text, `你是${agent}。`].filter(Boolean).join('\n') },
              { role: 'user', content: `${input.prompt ?? step.name}\n\n任务：${instruction}` },
            ],
          },
          opts.dek,
        );
        return { simulated: false, content: res.content, provider: res.providerLabel, model: res.model };
      }
    }
    return {
      simulated: true,
      note: '未配置模型路由或未解锁凭证，使用本地占位执行',
      summary: `[${step.role ?? 'coder'}] 已完成：${input.prompt ?? step.name}（任务：${instruction.slice(0, 40)}）`,
    };
  }

  /** 执行任务：领取→执行→完成/失败；崩溃注入点位于 Step 执行中 */
  async runTask(taskId: string, opts: OrchestratorOptions = {}, executor?: StepExecutor): Promise<TaskBundle | undefined> {
    const bundle = this.tasks.getTaskDetail(taskId);
    if (!bundle) return undefined;
    if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(bundle.task.status)) return bundle;
    try {
      await this.tasks.startRun(bundle.run.id);
    } catch (err) {
      // 已是 RUNNING 的恢复场景：继续处理 PENDING 步骤
      if ((err as Error).name !== 'StateError') throw err;
    }

    for (;;) {
      const steps = this.tasks.listSteps(bundle.run.id);
      const next = steps.find((s) => s.status === 'PENDING');
      if (!next) break;
      const claimed = await this.tasks.claimStep(next.id);
      this.bus.publish('agent_status', { agent: claimed.role, status: 'working', taskId, stepId: claimed.id, step: claimed.name });
      try {
        if (this.faults.has('crash_in_step') && !process.env.NEXUS_CRASH_ONCE_DONE) {
          // 崩溃注入：执行中 SIGKILL，用于验证重启恢复
          process.kill(process.pid, 'SIGKILL');
        }
        const output = executor ? await executor(claimed, bundle) : await this.defaultExecute(claimed, bundle, opts);
        await this.tasks.completeStep(claimed.id, output);
      } catch (err) {
        await this.tasks.failStep(claimed.id, (err as Error).message || 'Step 执行失败');
        break;
      }
    }
    const result = this.tasks.getTaskDetail(taskId);
    if (result) {
      const mood = result.task.status === 'COMPLETED' ? 'success' : result.task.status === 'FAILED' ? 'error' : 'working';
      this.bus.publish('agent_status', { agent: 'planner', status: mood, taskId });
    }
    return result;
  }

  /** 停机/崩溃后继续执行被恢复为 RUNNING 的任务 */
  async resumeRecovered(opts: OrchestratorOptions = {}, executor?: StepExecutor): Promise<TaskBundle[]> {
    const rows = this.db.read((d) => d.prepare("SELECT id FROM tasks WHERE status = 'RUNNING'").all() as { id: string }[]);
    const out: TaskBundle[] = [];
    for (const r of rows) {
      const res = await this.runTask(r.id, opts, executor);
      if (res) out.push(res);
    }
    return out;
  }
}
