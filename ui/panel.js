// Provider 内联面板：无 loopback 服务，走宿主 bridge 的 options / copy 能力
(async () => {
  const status = document.getElementById("status")
  const post = (height) => {
    try { parent.postMessage({ magpie: 1, method: "size", params: { height } }, "*") } catch {}
  }
  const fit = () => {
    const h = Math.max(34, Math.min(160, Math.ceil(document.body.getBoundingClientRect().height)))
    post(h)
    setTimeout(() => post(h), 200)
  }
  try {
    await magpie.ready
    document.getElementById("bridge-fallback")?.remove()
    const id = String(magpie.context?.provider?.id || "")
    if (!/codearts|officeace/i.test(id)) throw new Error("请在 CodeArts 设置中打开面板")
    const opts = (magpie.options?.get ? await magpie.options.get() : {}) || {}
    const auto = document.getElementById("auto")
    const sync = () => { auto.textContent = `自动签到：${opts.autoCheckin === true ? "开" : "关"}` }
    sync()
    fit()
    const act = async (action) => {
      status.textContent = `执行 ${action}…`
      try {
        const cmd = `magpie quota action codearts ${action}`
        if (magpie.copy) await magpie.copy(cmd)
        status.textContent = `已复制命令：${cmd}（可在终端执行，或直接点卡片按钮）`
      } catch {
        status.textContent = `命令：magpie quota action codearts ${action}`
      }
      fit()
    }
    document.getElementById("checkin").onclick = () => act("claim_daily")
    document.getElementById("refresh").onclick = () => act("refresh_quota")
    auto.onclick = async () => {
      if (!magpie.options?.set) return act("claim_daily")
      opts.autoCheckin = opts.autoCheckin !== true
      await magpie.options.set({ autoCheckin: opts.autoCheckin })
      sync()
      status.textContent = `自动签到已${opts.autoCheckin ? "开启" : "关闭"}`
      fit()
    }
    for (const el of document.querySelectorAll("button")) el.disabled = false
    status.textContent = "就绪：卡片按钮与面板共用同一套后端动作"
    fit()
  } catch (error) {
    if (typeof magpie !== "undefined") document.getElementById("bridge-fallback")?.remove()
    status.textContent = String(error?.message ?? error)
    fit()
  }
})()
