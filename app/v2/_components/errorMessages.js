const access = '当前账号无权执行此操作，请确认项目和账号权限。';
const errors = {
  NEED_ACCOUNT: '已填写实付金额，请先选择付款账户后再提交审批。',
  USE_ADJUSTMENT: '独立收款、预付及往来款请通过资金登记提交。',
  DUPLICATE_CONFIRMATION: '近期有同品名同金额记录，请确认是否重复。',
  MULTI_ITEM_REQUIRES_REVIEW: '检测到原话包含多笔事项，请先点击「从文字提取候选」逐项确认，或明确选择「按单笔/单批合并录入」。',
  NEED_TARGET: '请先选择关联的原单或源预付款单，并核对可用余额。',
  ZERO_MEMO_CONFIRMATION: '请显式确认金额为零的结算或备忘行。',
  CATEGORY: '请选择当前项目的成本大类。',
  NEED_AGENT: '原话涉及代付，请填写代付方后再保存。',
  COUNTERPARTY_OVERAPPLY: '金额超过这笔往来的剩余余额。',
  COUNTERPARTY_SETTLEMENT_EXISTS: '请先冲销这笔往来已登记的退回或偿还。',
  LINE_SUM: '单价 × 数量与行成本不一致，请核对明细金额。',
  PAYMENT_OVERAPPLY: '金额超出可用预付余额，请调小金额。',
  DENIED: access, ACCOUNT: access, PROJECT: access, OWN: access, SELF: access,
  UNAUTHORIZED: '登录已失效，请重新登录。',
  BAD_INPUT: '填写不完整或格式有误，请核对必填项、日期和金额格式。',
  BAD_ACTION: '当前操作不可用，请刷新页面。',
  NOT_FOUND: '未找到记录，请确认项目和业务号，或刷新后重试。',
  VERSION: '草稿已被修改，请重新加载并核对最新版本。',
  ALREADY_DECIDED: '这笔单据已处理或已有待办，请刷新查看。',
  ALREADY_REVERSED: '这笔单据已冲销，请刷新查看。',
  KEY_CONFLICT: '操作已提交或数据已变化，请刷新后核对。',
  REFUND_EXISTS: '请先冲销关联的预付退款，再冲销源预付款。',
  COUNTERPARTY_MISMATCH: '往来方与关联单据不一致。',
  FILTER_FORBIDDEN: '当前角色无权使用该筛选条件。',
};

export function errorMessage(error) {
  return errors[error?.code] || (error?.status === 403 ? access
    : error?.status === 401 ? errors.UNAUTHORIZED
      : !error?.status ? '无法连接服务，请检查网络后重试。'
        : '操作未完成，请检查输入或稍后重试。');
}
