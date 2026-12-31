const profiles = {
  answer: { label: '问答', mode: 'ask' },
  auto: { label: '自动执行', mode: 'auto' },
  full: { label: '完全信任', mode: 'bypassPermissions' },
  custom: { label: '自定义' },
}
const actions = {
  create: '制作图片和文档',
  delegate: '创建和跟进子任务',
  plugins: '使用已连接的业务插件',
  read: '读取项目文件',
  edit: '修改项目文件',
  build: '运行项目构建和测试',
}
const projectActions = ['read', 'edit', 'build']
const formats = ['pdf', 'docx', 'xlsx', 'pptx']
function preset(profile, folder) {
  if (profile !== 'auto' && profile !== 'full') return []
  return Object.keys(actions).filter(
    (key) => folder || !projectActions.includes(key),
  )
}
function validateGrant(p, mode, folder, images, files) {
  if (
    !p ||
    typeof p.profile !== 'string' ||
    !Object.hasOwn(profiles, p.profile)
  )
    return '请选择授权方案'
  const required = profiles[p.profile].mode
  if (required && required !== mode) return '授权方案与话题执行权限不匹配'
  if (
    !Array.isArray(p.actions) ||
    !p.actions.every(
      (key) => typeof key === 'string' && Object.hasOwn(actions, key),
    )
  )
    return '工作范围无效'
  if (p.profile !== 'custom') {
    const expected = preset(p.profile, folder)
    if (
      p.actions.length !== expected.length ||
      !expected.every((key) => p.actions.includes(key))
    )
      return '工作范围与方案不匹配'
  }
  if (p.profile === 'answer' && (images || files)) return '问答只允许文字回复'
  if (p.actions.some((key) => projectActions.includes(key)) && !folder)
    return '请先指定项目文件夹'
  if (
    p.actions.some((key) => ['edit', 'build'].includes(key)) &&
    !p.actions.includes('read')
  )
    return '修改或构建项目需允许读取项目文件'
  if (
    p.expiresAt !== 0 &&
    (!Number.isSafeInteger(p.expiresAt) ||
      p.expiresAt <= Date.now() ||
      p.expiresAt > 8640000000000000)
  )
    return '授权已过期，请重新选择有效期'
}
module.exports = {
  profiles,
  actions,
  formats,
  preset,
  validateGrant,
  projectActions,
}
