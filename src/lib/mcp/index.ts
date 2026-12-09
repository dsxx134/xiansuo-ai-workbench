// 对外 Agent 接入（一个网址）。谁能调用由运行方式决定：
// cloud = Lovable Cloud 的授权；wechat = 工作台自己签发（公众号验证码登录后点同意）；local = 本机单人使用，不需要授权。
import { auth, defineMcp } from '@lovable.dev/mcp-js';
import { CLIENT_AUTH_MODE, MCP_PATH, PUBLIC_ORIGIN } from '../hosting';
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
import saveSkill from './tools/save-skill';
import searchKnowledge from './tools/search-knowledge';
import submitStepOutput from './tools/submit-step-output';
import submitTaskUnderstanding from './tools/submit-task-understanding';
import updateDraftItem from './tools/update-draft-item';
import updateKnowledgeFile from './tools/update-knowledge-file';

// 构建时写入的项目编号；运行时的地址可能是代理，不能当签发方。
const projectRef = import.meta.env['VITE_SUPABASE_PROJECT_ID'] ?? 'project-ref-unset';
const guard =
  CLIENT_AUTH_MODE === 'local' ? undefined
  : CLIENT_AUTH_MODE === 'wechat' ? auth.oauth.issuer({ issuer: PUBLIC_ORIGIN || 'https://public-url-unset.invalid', resource: `${PUBLIC_ORIGIN || 'https://public-url-unset.invalid'}${MCP_PATH}`, jwksUri: `${PUBLIC_ORIGIN || 'https://public-url-unset.invalid'}/oauth/jwks`, algorithms: ['ES256'] })
  : auth.oauth.issuer({ issuer: `https://${projectRef}.supabase.co/auth/v1`, acceptedAudiences: 'authenticated' });

export default defineMcp({
  name: 'ai-workbench-studio',
  title: 'AI Workbench Studio',
  version: '0.2.0',
  instructions: 'Tools for the owner\'s AI workbench: read tasks, chat, SOPs, results, skills, tuning notes, remarks, conflicts and the knowledge base; create tasks, claim & submit task understanding or step deliverables, edit unconfirmed draft items, attach context, draft trial SOPs, create/update/restore/soft-delete knowledge files, propose categories or tuning notes, and save skills. Mandatory closing loop after any deliverable or owner feedback: (1) sync the finalized output into the workbench (submit_step_output for task steps, create_knowledge_file/update_knowledge_file for standalone outputs); (2) ask WHY ("why did we write/do it this way, or why did the owner adjust it?"); (3) check list_skills and list_tuning_notes to avoid duplicates, then call propose_tuning_note as pending (setting target=skill/preference/sop/knowledge, rationale=WHY, and said=owner quote) so reusable rules are distilled for the owner to adopt. When the owner praises or affirms a draft/output ("that version is great / keep this style"), also proactively call propose_tuning_note with signal="positive" and a short representative exemplar_snippet. Never overwrite an existing skill without confirmation, and never confirm understanding or steps, fix SOPs, settle conflicts, adopt tuning notes, execute connectors, publish, contact customers, spend money, or permanently destroy data: the owner approves every irreversible action inside the workbench.',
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
    listConnectors,
    listTuning,
    proposeTuningNote,
    postWorkbenchReply,
    listRemarks,
    listConflicts,
  ],
});
