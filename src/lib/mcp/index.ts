// 对外 Agent 接入（一个网址）。谁能调用由运行方式决定：
// cloud = Lovable Cloud 的授权；wechat = 工作台自己签发（公众号验证码登录后点同意）；local = 本机单人使用，不需要授权。
import { auth, defineMcp } from '@lovable.dev/mcp-js';
import { CLIENT_AUTH_MODE, MCP_PATH, PUBLIC_ORIGIN } from '../hosting';
import createTask from './tools/create-task';
import deleteKnowledgeFile from './tools/delete-knowledge-file';
import getSop from './tools/get-sop';
import getTask from './tools/get-task';
import listConnectors from './tools/list-connectors';
import listResults from './tools/list-results';
import listSkills from './tools/list-skills';
import listSops from './tools/list-sops';
import listTasks from './tools/list-tasks';
import listTuning from './tools/list-tuning';
import listRemarks from './tools/list-remarks';
import listConflicts from './tools/list-conflicts';
import listKnowledge from './tools/list-knowledge';
import readKnowledgeFile from './tools/read-knowledge-file';
import readResult from './tools/read-result';
import searchKnowledge from './tools/search-knowledge';

// 构建时写入的项目编号；运行时的地址可能是代理，不能当签发方。
const projectRef = import.meta.env['VITE_SUPABASE_PROJECT_ID'] ?? 'project-ref-unset';
const guard =
  CLIENT_AUTH_MODE === 'local' ? undefined
  : CLIENT_AUTH_MODE === 'wechat' ? auth.oauth.issuer({ issuer: PUBLIC_ORIGIN || 'https://public-url-unset.invalid', resource: `${PUBLIC_ORIGIN || 'https://public-url-unset.invalid'}${MCP_PATH}`, jwksUri: `${PUBLIC_ORIGIN || 'https://public-url-unset.invalid'}/oauth/jwks`, algorithms: ['ES256'] })
  : auth.oauth.issuer({ issuer: `https://${projectRef}.supabase.co/auth/v1`, acceptedAudiences: 'authenticated' });

export default defineMcp({
  name: 'ai-workbench-studio',
  title: 'AI Workbench Studio',
  version: '0.1.0',
  instructions: 'Tools for the owner\'s AI workbench: read tasks, SOPs, results and the knowledge base, add a new task for the owner, and move knowledge files to the recycle bin (soft delete only, recoverable by the owner). Nothing here can confirm, publish, contact customers, spend money, or permanently destroy data: the owner approves every irreversible action inside the workbench.',
  ...(guard ? { auth: guard } : {}),
  tools: [listTasks, getTask, listSops, getSop, listKnowledge, searchKnowledge, readKnowledgeFile, deleteKnowledgeFile, listResults, readResult, createTask, listSkills, listConnectors, listTuning, listRemarks, listConflicts],
});
