import { catalogModelForRequest } from './modelCatalog.js'
import { getModelEnvironment } from './runtimeModelContext.js'
import { sshTextOnlyModel, usesSshModelTunnel } from './sshReasoningPolicy.js'

export function isTextOnlyModel(model: string): boolean {
  const env = getModelEnvironment()
  return usesSshModelTunnel(env) ? sshTextOnlyModel(model, env) : catalogModelForRequest(model, env)?.inputModality === 'text'
}
