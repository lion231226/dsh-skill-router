// 测试/CLI 缺宿主包时的最小 defineTool 兼容层（0.5.0 评审 M1）。
// DSH 运行时始终由宿主提供真正的 @deepseek-ai/dsh-tools；仓库测试/干净检出不能依赖开发者
// 本地 node_modules 的联接，所以 index.js 动态导入宿主包失败时退回这里。
// 行为与宿主 defineTool 的常用表面保持一致：把简写 parameters 归一成 JSON Schema，
// 保留 output.render / execute，供工具注册与直接执行测试使用。
function normalizeParameters(spec) {
  const properties = {}
  const required = []
  const source = spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : {}
  for (const [name, raw] of Object.entries(source)) {
    const def = raw && typeof raw === 'object' ? raw : {}
    const prop = { type: def.type === 'integer' ? 'integer' : def.type === 'boolean' ? 'boolean' : def.type === 'object' ? 'object' : def.type === 'array' ? 'array' : 'string' }
    if (typeof def.description === 'string') prop.description = def.description
    if (def.items && typeof def.items === 'object') prop.items = { ...def.items }
    properties[name] = prop
    if (def.required === true) required.push(name)
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

function normalizeSchema(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} }
  const out = { ...schema }
  if (out.properties && typeof out.properties === 'object') {
    const props = {}
    const required = Array.isArray(out.required) ? [...out.required] : []
    for (const [k, v] of Object.entries(out.properties)) {
      if (!v || typeof v !== 'object') { props[k] = v; continue }
      const { required: isRequired, ...rest } = v
      props[k] = rest
      if (isRequired === true && !required.includes(k)) required.push(k)
    }
    out.properties = props
    if (required.length) out.required = required
  }
  return out
}

export function defineTool(options = {}) {
  const parameters = normalizeParameters(options.parameters)
  const outputSchema = normalizeSchema(options.output?.schema)
  const userExecute = options.execute
  const userRender = options.output?.render
  return {
    name: options.name,
    description: options.description,
    parameters,
    output: {
      schema: outputSchema,
      ...(typeof userRender === 'function' ? { render: (args, value) => userRender(args, value) } : {}),
    },
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    async execute(args, exec) {
      const missing = (parameters.required ?? []).filter(k => args?.[k] === undefined || args?.[k] === null)
      if (missing.length) throw new Error(`defineTool(${options.name}): missing required argument(s): ${missing.join(', ')}`)
      return userExecute(args, exec)
    },
  }
}
