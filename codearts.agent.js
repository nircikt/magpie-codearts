// magpie-codearts agent 桥接（moejs 单文件、无 import、无 fetch）
// 将宿主注入的 magpie 网关与模型映射给 CodeArts Agent 的 CLI 配置。
export const agent = {
  id: "codearts",
  name: "CodeArts",
  icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMjggMTI4Ij48cmVjdCB3aWR0aD0iMTI4IiBoZWlnaHQ9IjEyOCIgcng9IjI4IiBmaWxsPSIjZmM2YjAwIi8+PHRleHQgeD0iNjQiIHk9Ijc0IiBmb250LXNpemU9IjU0IiBmb250LWZhbWlseT0ic2Fucy1zZXJpZiIgZmlsbD0iI2ZmZiIgdGV4dC1hbmNob3I9Im1pZGRsZSI+QyA8L3RleHQ+PC9zdmc+",
  config: "~/.codeartsdoer/codearts_cli.json",
  format: "json",
  model: "auto",
  bin: "codearts",
  ua: ["codearts", "opencode"],
}

export function connect(input) {
  const data = input || {}
  const gateway = data.gateway || {}
  const models = Array.isArray(data.models) ? data.models : []
  const v1 = typeof gateway.v1 === "string" && gateway.v1 ? gateway.v1 : ""
  const url = typeof gateway.url === "string" ? gateway.url : ""
  const model = typeof data.model === "string" && data.model ? data.model : agent.model
  return {
    OPENAI_BASE_URL: v1 || url,
    OPENAI_API_KEY: typeof gateway.key === "string" ? gateway.key : "",
    MODEL: model,
    MODEL_LIST: models.map((item) => String(typeof item === "string" ? item : (item?.id ?? item?.name ?? ""))).filter(Boolean).join(","),
    AGENT_ID: agent.id,
    CONFIG_FORMAT: agent.format,
  }
}
