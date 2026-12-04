// dsh-quorum / standalone.js —— 脱离 DSH 宿主的面板进程
//
// 为什么要它：桌面快捷方式不能依赖「DSH 恰好开着、而且面板恰好启动过」。
// 这个模块把面板做成一个可独立运行的小服务：读同一份 personas.json、同一套 provider 配置，
// 关掉窗口也不影响 DSH 里的插件；DSH 里的面板在跑时优先复用它（见 launch.mjs）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startPanel } from './panel.js';
import { resolveConfig } from './config.js';
import { createBridge } from './llm/bridge.js';
import { runQuorum } from './orchestrator.js';
import { translateProcess } from './translate.js';
import { normalizePersonas, PERSONAS } from './personas.js';
import { loadHistory, saveHistory } from './history.js';
import { appendEvent } from './logstore.js';
import { detectProject } from './project.js';

export function quorumHome() {
  const home = (process.env.DSH_HOME ?? '').trim() || path.join(os.homedir(), '.dsh');
  return path.join(home, 'quorum');
}

function loadPersonas() {
  const file = path.join(quorumHome(), 'personas.json');
  try {
    if (!fs.existsSync(file)) return PERSONAS.map((p) => ({ ...p }));
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normalizePersonas(parsed?.personas ?? parsed).personas;
  } catch {
    return PERSONAS.map((p) => ({ ...p }));
  }
}

/**
 * 起一个独立面板。
 *
 * @param {object} [options]
 * @param {number} [options.port] 首选端口（被占用自动顺延）
 * @param {object} [options.config] 配置覆盖；缺省读环境变量
 * @returns {Promise<{url: string, port: number, personas: object[], close: () => Promise<void>}>}
 */
export async function startStandalone({ port = 7845, config = {} } = {}) {
  const effective = resolveConfig({
    provider: process.env.DSH_QUORUM_PROVIDER || 'auto',
    baseUrl: process.env.DSH_QUORUM_BASE_URL || '',
    model: process.env.DSH_QUORUM_MODEL || '',
    apiKey: process.env.DSH_QUORUM_API_KEY || '',
    // 评审团独立模型：独立面板以前只认席位模型，等于永远「自己评自己」，
    // LLM 评分权重还按 0.6 算。两个变量补上这条线，同模型时把权重降到 0.4。
    criticProvider: process.env.DSH_QUORUM_CRITIC_PROVIDER || '',
    criticModel: process.env.DSH_QUORUM_CRITIC_MODEL || '',
    // 本地思考模型必须给 none，否则思维链吃满预算、正文为空（实测 47s→0.3s）
    reasoningEffort: process.env.DSH_QUORUM_REASONING_EFFORT || '',
    mockScenario: process.env.DSH_QUORUM_SCENARIO || 'auto',
    llmCritic: process.env.DSH_QUORUM_LLM_CRITIC !== '0',
    // 本地模型跑一轮动辄半分钟，轮次和超时得能在启动前就压下来，否则 3 轮能跑 10 分钟。
    ...(process.env.DSH_QUORUM_MAX_ROUNDS ? { maxRounds: Number(process.env.DSH_QUORUM_MAX_ROUNDS) } : {}),
    ...(process.env.DSH_QUORUM_TIMEOUT_MS ? { timeoutMs: Number(process.env.DSH_QUORUM_TIMEOUT_MS) } : {}),
    ...config,
  });

  const bridge = createBridge(effective);
  const criticSeparate = Boolean(effective.criticProvider || effective.criticModel);
  const criticConfig = criticSeparate
    ? resolveConfig({
        ...effective,
        provider: effective.criticProvider || effective.provider,
        model: effective.criticModel || effective.model,
      })
    : effective;
  const criticBridge = criticSeparate ? createBridge(criticConfig) : bridge;
  let personas = loadPersonas();

  const savePersonas = (input) => {
    const { personas: next, warnings } = normalizePersonas(input);
    personas = next;
    try {
      fs.mkdirSync(quorumHome(), { recursive: true });
      fs.writeFileSync(path.join(quorumHome(), 'personas.json'), JSON.stringify({ updatedAt: new Date().toISOString(), personas: next }, null, 2), 'utf8');
    } catch (error) {
      warnings.push(`落盘失败：${String(error?.message ?? error)}`);
    }
    return { personas: next, warnings };
  };

  const runDebate = async ({ requirement, maxRounds, mockScenario }) => {
    const configForRun = mockScenario ? resolveConfig({ ...effective, mockScenario }) : effective;
    const project = detectProject();
    const result = await runQuorum({
      requirement,
      config: configForRun,
      personas,
      capture: true,
      project,
      // 独立面板以前不落事件日志，/logs 页在它上面永远是空的
      onEvent: (type, payload) => {
        const { project: eventProject, ...rest } = payload ?? {};
        appendEvent({ project: eventProject ?? project, runId: payload?.runId, type, payload: rest });
      },
      llm: bridge,
      criticLlm: criticBridge,
      criticWeight: effective.llmCritic ? (criticSeparate ? 0.6 : 0.4) : 0,
      criticNote: `独立面板｜席位 ${bridge.id}/${effective.model || '默认模型'}｜评审 ${criticBridge.id}/${(criticSeparate ? criticConfig.model : effective.model) || '默认模型'}｜${
        criticSeparate ? '独立模型，LLM 评分权重 0.6' : '同模型自评，LLM 评分权重降到 0.4'
      }`,
    });
    // 先读盘再追加：独立面板和 DSH 插件共用 runs.json，
    // 用启动时的内存副本覆盖写会把另一边刚跑完的记录抹掉。
    const current = loadHistory();
    current.push({
      ...result.meta,
      requirement: String(requirement).slice(0, 120),
      markdown: result.markdown,
      transcript: result.transcript ?? [],
      timeLabel: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    });
    saveHistory(current);
    return result;
  };

  const panel = await startPanel({
    port,
    getState: () => {
      // 每次读盘：DSH 插件进程和这个独立进程共用 runs.json，
      // 只在启动时 load 一次的话，另一边跑完的评审这里永远看不见。
      const fresh = loadHistory();
      return {
        version: 'standalone',
        provider: bridge.id,
        model: effective.model || '',
        criticModel: criticSeparate ? criticConfig.model || '' : '',
        personas,
        defaultPersonas: PERSONAS,
        sandboxCount: fresh.length,
        runs: fresh.slice().reverse(),
      };
    },
    runDebate,
    savePersonas,
    translate: async ({ runId, target }) => {
      const run = loadHistory().find((r) => r.runId === runId);
      if (!run) {
        const err = new Error(`找不到运行记录：${runId}`);
        err.status = 404;
        throw err;
      }
      return translateProcess({ transcript: run.transcript, requirement: run.requirement, target, llm: bridge });
    },
  });

  return { ...panel, personas, close: panel.close };
}
