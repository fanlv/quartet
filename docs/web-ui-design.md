# Web UI 设计规范

## 样式变更约定

界面开发沿用现有字族及其回退顺序、字号档位、组件字号和用户气泡配色。调整任一项须经项目维护者明确确认，并同步更新实现和规范。两端共有的功能同步调整对应样式。 [iOS UI 设计规范](ios-ui-design.md)

## 紧凑布局

新建或调整页面时，应采用紧凑、精致的布局，让关键信息易于扫读，常用操作靠近对应内容。

- 对齐同组的标题、正文和控件，统一同类组件的内边距与间距。相关内容靠近排列，分组之间保留足够的留白。
- 精简重复的标题、说明和装饰性容器。空间充足时，把相关字段、状态和操作放在同一行。
- 窄屏或页面放大时，按阅读顺序换行或堆叠。沿用既定字号档位，保持清晰的键盘焦点和规定的触屏操作尺寸。

## 排版与字体

- 界面正文默认用 `--font-sans`，依次为 `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, 'Noto Sans', sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji', 'Segoe UI Symbol', 'Noto Color Emoji'`。 [全局样式](../web/src/index.css)
- 共享等宽字族为 `--font-mono`，依次为 `'SFMono-Regular', 'SF Mono', 'Cascadia Code', 'Roboto Mono', Consolas, monospace`。聊天行内代码用此字族，代码块正文沿用 `'SF Mono', 'Monaco', 'Inconsolata', 'Menlo', monospace`。路径、日志、终端等已有专用字体的组件沿用各自的回退顺序。 [聊天排版](../web/src/components/MessageItem.css) · [聊天主题](../web/src/native-theme.css)
- Markdown 文件预览正文用 `Charter, 'Noto Serif SC', 'Songti SC', 'STSong', Georgia, serif`，标题用 `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans SC', sans-serif`。 [文件预览排版](../web/src/components/FilePreviewPage.css)

根字号为浏览器字号的 100%。下表的 px 值以浏览器字号为 16px 时为基准。 [全局字号](../web/src/index.css)

| 变量 | 字号 | 常见用途 |
| --- | --- | --- |
| `--text-caption` | 0.75rem（12px） | 字段标签、辅助文字 |
| `--text-control` | 0.8125rem（13px） | 紧凑控件、聊天正文 |
| `--text-small` | 0.875rem（14px） | 次级文字、默认占位提示 |
| `--text-body` | 0.9375rem（15px） | 常规正文、默认按钮 |
| `--text-reading` | 1rem（16px） | 阅读正文、窄屏表单输入 |
| `--text-heading` | 1.0625rem（17px） | 弹窗标题、分区标题 |
| `--text-title` | 1.25rem（20px） | 页面标题、统计指标值 |
| `--text-input` | 桌面 15px，窄屏或触屏 16px | 默认输入框、选择框、文本区域 |
| `--text-compact-input` | 桌面 13px，窄屏或触屏 16px | 紧凑表单输入 |

| 场景 | 基准字号 |
| --- | --- |
| 聊天消息正文（用户和 AI 提供商） | 13px |
| 聊天 Markdown 标题 | H1 19px，H2 17px，H3 15px，H4–H6 14px |
| 聊天代码块正文 | 13px，视口宽度不超过 768px 时 12px |
| 聊天回复时间与耗时 | 11px |
| 用户消息时间与发送状态 | 10px |
| 欢迎标题 | 20px，视口宽度不超过 768px 时 17px |
| 登录标题 | 20px |
| 设置标题和分区标题 | 分别为 17px 和 16px |
| 设置页签、表单操作和字段标签 | 页签与操作 13px，字段标签 12px |
| 工作流名称与描述输入 | 桌面 13px，窄屏或触屏 16px |
| 定时任务列表与操作 | 列表文字和字段标签 12px，页签、操作和详情正文 13px |
| 定时器执行详情标题 | 17px |
| 推送消息列表与阅读区 | 列表 12px，操作与大纲 13px，阅读标题 24–34px，正文默认 17px，可调 13–26px |
| 统计指标值 | 20px |
| Markdown 文件预览正文 | 17px，视口宽度不超过 860px 时 16px |
| Markdown 文件预览一级标题 | 24–32px，随视口宽度变化 |

推送阅读器在工具栏显示以消息标题命名的 `.md` 文档。阅读设置支持系统、浅色、纸张和夜间外观，提供黑体、宋体和等宽字体，以及 1.6、1.9、2.2 倍行距和 600、748、960px 页宽。选项保存在浏览器。正文用独立的大纲导航，Markdown 原文可直接查看。Mermaid 图表随外观切换，可缩放、适应宽度或查看源码。

## 用户消息气泡

用户消息气泡的外层背景用 `--accent`，正文用 `--accent-fg`。已发送、发送中和发送失败的气泡共用这组配色。发送状态和错误显示在气泡外的状态行。 [主题变量](../web/src/index.css) · [气泡样式](../web/src/native-theme.css) · [用户消息](../web/src/components/MessageItem.tsx)

| 主题 | 气泡背景 | 正文 |
| --- | --- | --- |
| 浅色 | `#16A34A` | `#FFFFFF` |
| 深色 | `#4ADE80` | `#052E16` |

气泡内的 Markdown 行内代码和代码块用 `--canvas` 做底色、`--fg` 做文字色、`--border-strong` 做边框色。 [消息样式](../web/src/components/MessageItem.css)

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
- 占位提示默认使用 14px，且不超过所在输入框的字号。
- 键盘焦点清晰可见。

## AI 提供商和模型选择

各页面以首页为准，复用共享的 AI 提供商和模型选择组件。触发按钮、图标、下拉菜单和选中状态的样式保持一致。 [共享选择组件](../web/src/components/AIProviderModelPicker.tsx)

## AI 提供商用量展示

用量卡片先显示 CLI 版本，再显示套餐、额度或金额。 [AIProviderUsageCard](../web/src/components/AIProviderUsageCard.tsx)

用量统一展示已用比例或金额。Web 和 iOS 的 Codex 账号页使用横向进度条展示已用比例，并显示百分比和已有的支出金额。聊天栏使用圆环，窗口时长放在环内，圆弧随已用比例增长。 [Codex 用量组件](../web/src/components/CodexUsageIndicators.tsx)

Codex 工作区可显示个人支出额度、已用金额和重置时间。 [Magpie 项目](https://github.com/yetone/magpie) · [Codex 工作区用量案例](https://github.com/yetone/magpie/issues/4259)

## 文案与本地化

界面文案统一从本地化资源取值，新增或修改文案时同步更新简体中文和英文。 [简体中文](../web/src/i18n/locales/zh.json) · [英文](../web/src/i18n/locales/en.json)
