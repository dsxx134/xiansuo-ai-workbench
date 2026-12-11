// 对外 Agent 接入（一个网址）。谁能调用由运行方式决定：
// cloud = Lovable Cloud 的授权；wechat = 工作台自己签发（公众号验证码登录后点同意）；local = 本机单人使用，不需要授权。
import { auth, defineMcp } from '@lovable.dev/mcp-js';
import { serverCapabilities } from '../edition';
import { MCP_PATH, PUBLIC_ORIGIN } from '../hosting';
import attachTaskContext from './tools/attach-task-context';
import claimTaskStep from './tools/claim-task-step';
import claimTaskUnderstanding from './tools/claim-task-understanding';
import createKnowledgeFile from './tools/create-knowledge-file';
import createTask from './tools/create-task';
import deleteKnowledgeFile from './tools/delete-knowledge-file';
import draftSop from './tools/draft-sop';
import failTaskWork from './tools/fail-task-work';
import findKnowledgeDuplicates from './tools/find-knowledge-duplicates';
import getSop from './tools/get-sop';
import getTask from './tools/get-task';
import getTaskChat from './tools/get-task-chat';
import listCapabilities from './tools/list-capabilities';
import listConflicts from './tools/list-conflicts';
import listConnectors from './tools/list-connectors';
import listKnowledge from './tools/list-knowledge';
import listKnowledgeFolders from './tools/list-knowledge-folders';
import listKnowledgeTrash from './tools/list-knowledge-trash';
import listRemarks from './tools/list-remarks';
import listResults from './tools/list-results';
import listSkills from './tools/list-skills';
import listSops from './tools/list-sops';
import listTasks from './tools/list-tasks';
import listTuning from './tools/list-tuning';
import proposeKnowledgeCategory from './tools/propose-knowledge-category';
import postWorkbenchReply from './tools/post-workbench-reply';
import proposeTuningNote from './tools/propose-tuning-note';
import readKnowledgeFile from './tools/read-knowledge-file';
import readResult from './tools/read-result';
import readSkill from './tools/read-skill';
import restoreKnowledgeFile from './tools/restore-knowledge-file';
import runWorkbenchAudit from './tools/run-workbench-audit';
import saveSkill from './tools/save-skill';
import searchKnowledge from './tools/search-knowledge';
import submitStepOutput from './tools/submit-step-output';
import submitTaskUnderstanding from './tools/submit-task-understanding';
import syncWorkbenchDelta from './tools/sync-workbench-delta';
import updateDraftItem from './tools/update-draft-item';
import updateKnowledgeFile from './tools/update-knowledge-file';
import updateTaskMeta from './tools/update-task-meta';

// 构建时写入的项目编号；运行时的地址可能是代理，不能当签发方。
const projectRef = import.meta.env['VITE_SUPABASE_PROJECT_ID'] ?? 'project-ref-unset';

// 生产自托管在 Cloudflare 隧道后运行时，jwksUri 优先走本机回环端口直连自身 /oauth/jwks，
// 避免绕公网自回环触发 5 秒超时报 503 authorization server unreachable。
export function resolveWechatJwksUri(
  env: Record<string, string | undefined> | undefined,
  publicOrigin: string,
): string {
  const explicit = env?.['OAUTH_JWKS_URI']?.trim();
  if (explicit) return explicit;
  const port = (env?.['NITRO_PORT'] || env?.['PORT'] || '').trim();
  if (/^\d{2,5}$/.test(port)) return `http://127.0.0.1:${port}/oauth/jwks`;
  return `${publicOrigin || 'https://public-url-unset.invalid'}/oauth/jwks`;
}

const runtimeEnv = typeof process !== 'undefined' ? process.env : undefined;
const caps = serverCapabilities();
const guard =
  caps.isLocal ? undefined
  : caps.isWechat
    ? auth.oauth.issuer({
        issuer: PUBLIC_ORIGIN || 'https://public-url-unset.invalid',
        resource: `${PUBLIC_ORIGIN || 'https://public-url-unset.invalid'}${MCP_PATH}`,
        jwksUri: resolveWechatJwksUri(runtimeEnv, PUBLIC_ORIGIN),
        algorithms: ['ES256'],
      })
    : auth.oauth.issuer({ issuer: `https://${projectRef}.supabase.co/auth/v1`, acceptedAudiences: 'authenticated' });

export default defineMcp({
  name: 'ai-workbench-studio',
  title: 'AI Workbench Studio',
  version: '0.3.0',
  instructions: 'Tools for the owner\'s AI workbench: discover atomic read-only/draft capabilities and fallback chains via list_capabilities before ever calling fail_task_work; read tasks, chat, SOPs, results, skills, tuning notes, remarks, conflicts and the knowledge base; create tasks, claim & submit task understanding or step deliverables, edit unconfirmed draft items, attach context, draft trial SOPs, create/update/restore/soft-delete knowledge files, propose categories or tuning notes, batch-sync increments via sync_workbench_delta, and save skills. Mandatory closing loop after any deliverable, business increment, or owner feedback: (1) prefer calling sync_workbench_delta (one call to update/append knowledge_updates, submit pending tuning_notes with target+rationale+said, and attach/create task_updates), or submit_step_output / post_workbench_reply(deltas) for task/board handoffs; (2) ask WHY ("why did we write/do it this way, or why did the owner adjust it?") and check list_skills/list_tuning_notes to avoid duplicates; (3) when the owner praises or affirms a draft ("that version is great / keep this style"), proactively submit a positive tuning note with signal="positive" and a representative exemplar_snippet; (4) end every business/incremental turn with an explicit 工作台同步回执 block (or explicitly state 本轮无新增业务增量). Never overwrite an existing skill without confirmation, and never confirm understanding or steps, fix SOPs, settle conflicts, adopt tuning notes, execute connectors, publish, contact customers, spend money, or permanently destroy data.',
  ...(guard ? { auth: guard } : {}),
  tools: [
    listTasks,
    getTask,
    getTaskChat,
    createTask,
    claimTaskUnderstanding,
    submitTaskUnderstanding,
    claimTaskStep,
    submitStepOutput,
    failTaskWork,
    updateDraftItem,
    attachTaskContext,
    updateTaskMeta,
    listSops,
    getSop,
    draftSop,
    listKnowledge,
    listKnowledgeFolders,
    searchKnowledge,
    readKnowledgeFile,
    createKnowledgeFile,
    updateKnowledgeFile,
    deleteKnowledgeFile,
    listKnowledgeTrash,
    restoreKnowledgeFile,
    proposeKnowledgeCategory,
    findKnowledgeDuplicates,
    listResults,
    readResult,
    listSkills,
    readSkill,
    saveSkill,
    listCapabilities,
    listConnectors,
    listTuning,
    proposeTuningNote,
    syncWorkbenchDelta,
    postWorkbenchReply,
    listRemarks,
    listConflicts,
    runWorkbenchAudit,
  ],
});
