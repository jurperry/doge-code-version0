import { getModelConnection } from '../../utils/model/runtimeModelContext.js'
import { getConfiguredApiKeyHelper, isUsing3PServices } from '../../utils/auth.js'

export async function authStatus(opts: { json?: boolean; text?: boolean }): Promise<void> {
  const connection = getModelConnection()
  const cloud = isUsing3PServices()
  const helper = Boolean(getConfiguredApiKeyHelper())
  const loggedIn = cloud || Boolean(connection.baseURL && (connection.apiKey || helper))
  const authMethod = cloud ? 'third_party' : connection.apiKey ? 'api_key' : helper ? 'api_key_helper' : 'none'
  const status = { loggedIn, authMethod, apiProvider: connection.provider }
  process.stdout.write((opts.text ? (loggedIn ? authMethod : '请配置模型服务地址与凭据') : JSON.stringify(status, null, 2)) + '\n')
  process.exitCode = loggedIn ? 0 : 1
}
