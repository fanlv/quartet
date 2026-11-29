# Web UI 设计规范

## 表单与弹窗

紧凑配置表单以「新增定时器」为参考。 [新增定时器弹窗](../web/src/components/ScheduleEditModal.tsx)

| 元素 | 尺寸 |
| --- | --- |
| 桌面端单行原生控件和表单按钮 | 高 34px，字号 13px |
| 弹窗标题 | 17px |
| 分组标题 | 13px |
| 字段标签 | 12px，与控件间隔约 4px |

- 宽度充足时，相关字段并排对齐。Prompt 等长文本独占一行。窄屏将长字段排成单列，短字段按可读宽度换行。
- 用小标题、细分隔线和间距组织字段组。多字段弹窗的内容区独立滚动，保存等操作始终可见。
- 窄屏或触屏的原生输入框、选择框和文本区域使用至少 16px 字号。触屏的原生单行控件和表单按钮保留至少 44px 的操作高度。
- 键盘焦点清晰可见。

## Agent 和模型选择

各页面以首页为准，复用共享的 Agent 和模型选择组件。触发按钮、图标、下拉菜单和选中状态的样式保持一致。 [共享选择组件](../web/src/components/AgentModelPicker.tsx)

## Agent 用量展示

用量卡片先显示 CLI 版本，再显示套餐、额度或金额。 [AgentUsageCard](../web/src/components/AgentUsageCard.tsx)

Codex 工作区可显示个人支出额度、余额和重置时间。 [Magpie 项目](https://github.com/yetone/magpie) · [Codex 工作区用量案例](https://github.com/yetone/magpie/issues/4259)

## 文案与本地化

界面文案统一从本地化资源取值，新增或修改文案时同步更新简体中文和英文。 [简体中文](../web/src/i18n/locales/zh.json) · [英文](../web/src/i18n/locales/en.json)
