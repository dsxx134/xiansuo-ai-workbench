import { z } from 'zod';
export const addTaskInput=z.object({input:z.string().min(1).max(20000),playbookId:z.string().max(80).nullable().optional()}).strict();
export const readResultInput=z.object({id:z.string()}).strict();
export const noToolInput=z.object({}).strict();
export const noInputSchema={type:'object',properties:{},additionalProperties:false};
