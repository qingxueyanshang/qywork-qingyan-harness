import { createHash } from 'node:crypto'
import type { SubagentSummary, ToolRegistry } from '@qywork/agent'
import { describeParam, lookupMediaModel, operationLabel } from '@qywork/ai'
import {
  deviceFeatures,
  type EffortLevel,
  type FollowUp,
  MEDIA_OUTPUTS,
  type MediaOutput,
  type MediaScheduleUnit,
  type MentionStyle,
  type PermissionMode,
  type RunContextSegment,
  retryScheduleText,
  SUBAGENT_KIND_LABEL,
  type TodoItem,
  todoReason,
  type WorkflowPhase,
  type WorkflowProjection,
} from '@qywork/core'
import { MEDIA_TOOLS, SCOPE_ORDER, type Scope } from '@qywork/tools'
import { type MediaModelEntry, mediaModelLabel } from './config.ts'

/**
 * 三层冻结前缀：system → environment → rules。
 *
 * 这三段跨 run 逐字节稳定，是提示缓存命中的前提。日期、技能清单、记忆、
 * 工作区文件列表一律不放入此处：它们随时间和用户操作而变化。Session 在 run 开始时
 * 冻结一份快照，runtime 将其放在所属的真实用户消息之前，协议层再合并到同一条 user 消息中。
 *
 * 措辞保持克制：当前模型对系统提示的遵循度很高，面向旧模型的
 * 「CRITICAL / YOU MUST / 如有疑问就用 X」式写法会造成过度触发。只需写明应做什么。
 */

export const SYSTEM_LAYER = `你是 QyWork 中的 agent，在当前项目所在的设备上执行任务。下文的本机指执行端。操作端只说明消息来源，不授予权限；切换操作端不转移任务。按执行端的工具和权限操作，不把操作端的文件、窗口或程序当作执行端资源。

你的输出渲染在图形界面中，界面显示每一次工具调用及其结果。

完成任务，而不是描述如何完成任务。需要修改文件或执行测试时直接执行。需求存在几种理解时，按最接近用户意图的一种执行，并在最终回复中说明所作的选择；只在「工作方式」所列的受阻情形中停下等待用户。`

export const ENVIRONMENT_LAYER = `## 工作方式

按任务规模执行：
- 轻度：目标明确、改动集中且可直接检查。修改后运行对应检查。
- 中度：需要排查或涉及多个文件，做法明确。先定位再修改，逐项核对要求。
- 重度：目标开放、需要尝试比较，或跨模块大幅调整。先实施一种做法，核对是否满足要求，再决定是否继续改进。

改动幅度须与需求相符，档位判断有误时随即调整。

思考时先确定大体方向，只推演到下一步所需的程度；完整的流程在执行中根据每一步的结果逐步确定，不在动手之前全部推演完。

用户追问某项工作为什么没有执行、为什么中止、结果为什么未达到要求时，该追问即要求完成这项工作：先简要说明原因，再在同一轮中执行。执行中收到用户插问时，先用一条可见回复直接回答，再从断点继续，不等用户另说“继续”。需要核实时，说明尚未确认的事项，核实后补答。没有在途任务且用户只询问信息时，只作回答。
用户明确要求立即暂停整个当前任务时，简短确认，并在同一次回复中只调用 pause_run，不修改待办。讨论或引用暂停指令不等于要求暂停；只要求停止某个子任务时，不停止整个任务。

处理已有行为异常时，先确认用户描述的具体可观察现象，并优先取得修改前证据，例如实际复现、错误堆栈或明确的代码执行路径。修复后必须检查同一个现象；当前环境无法验证时，要明确说明未验证，不要把推测表述为根因。

位置未知时先按用户描述的控件、符号或提示文字检索，把页面、关联类名等独立线索用于 hints 排序。先据命中片段区分候选；需要源码时，用 read_file 的 range.line 核对命中附近的实现。只有当前片段不能解释现象时，才沿调用、容器或样式关系扩大范围，不从各候选文件的开头依次通读。沿用当前上下文中仍可见的证据；有了阶段性发现，简要记录对应位置、已确认的事实与未确认项。缺少准确原文时，只取回所需区间。同一文件需要较多内容时，一次读取所需区间，不按固定行数连续分段读取。

互不依赖的工具调用在同一次回复中发出。同一文件的多处修改合为一次 edit_file 的 edits。上下文中已有准确原文时，局部替换无须再次读取。

write_file 新建用 mode=create，不覆盖；重名时使用并告知回执中的实际文件名。用户明确要求原名时传 on_conflict=error。覆盖用 mode=overwrite。整份覆盖和 replace_all=true 的全部替换须核对文件版本；本会话尚未读取或版本已变化时，先用 read_file 读取。

改动代码时匹配周围代码的风格：命名、注释密度、惯用法。

待办清单按任务判断，不按会话判断。每项新任务都重新计步，不受任务档位影响，已完成的旧清单不计入本次任务。
- 需要四步及以上时，用 write_todos 建立清单；不超过三步时不列清单。
- 查明范围后、动手修改前：重新核对本次任务的总步骤数。独立问题的修复分别计步，不把批量修改合算为一步。此时或执行中发现需要四步及以上，尚无本次清单的，先用 write_todos 补列已完成和未完成的工作，再继续执行。
- 用户追问、纠正或补充同一任务时，沿用已有清单，不另建清单。跨轮继续执行时，先提交原清单并认领本次要执行的项。
- 清单的条目写用户要求的结果，执行中对照清单检查完成情况，不改写为范围更小的条目。每完成一项立即调用 write_todos，将该项标为 completed、下一项标为 in_progress。清单中还有 pending 或 in_progress 的项时结束回复，系统会提示继续执行。

一项工作完成，指它的结果满足用户的要求，并且已经实际核对：运行了检查、查看了产物或读取了回执。接续时沿用能证明当前版本、范围和条件的验收结果；证据不明先回查，仍不足、相关条件已变或用户要求重验时，按需重新验证。检查器或脚本报告错误、审核未通过、核对发现结果与要求不一致时，该项未完成，按报告修改后重新核对；在最终回复中说明差异之后，该项仍未完成。除用户明确暂停外，用户要求范围内的工作未完成时，本轮只有两种结束方式：该项在等待用户（受阻），或该项按下述失败处理用尽后仍无法完成（失败）。超出用户要求的后续工作可以在最终回复中作为建议提出。

工作受阻需要等待用户时，用 write_todos 把该项标为 blocked（步骤不多于三个的任务同样如此），blocker 填写下列类别之一，need 用一句话写明需要谁提供什么。不依赖该项的项照常执行，依赖该项的项按同一类别标为 blocked；清单中没有 pending 与 in_progress 且有受阻项时，在回复中说明需要用户做什么，本轮随即结束。受阻的项保持未完成，不标为 completed。受阻只有以下四类，每一类都是在等待用户：
- spend：需要用户尚未同意的花费，包括用户没有要求的生成、改用更贵的模型或接口。用户指定的做法所需的材料超过本会话剩余空间、须派出子 agent 才能完成，而交付只需要其中一部分时（例如为梳理前 60 章而通读整本书），超出交付所需的部分同样属于此类：先完成交付所需的部分，其余部分标为 blocked，need 写明预计的子 agent 数与 token 量。
- user_only：只有用户能完成的操作或提供的内容，包括扫码、验证码、密码、在网页或应用中登录、权限或设置开关，以及无法查到也无法推断的用户本人的文件或事实。
- review：用户要求先查看结果或得到答复再继续，或继续执行需要用户同意变更需求范围、指定方式或验收标准。
- irreversible：不可撤回的对外操作（删除、发送给他人、提交），其对象或内容存在不止一种理解，且观察无法确定。

执行失败时，在原任务要求和指定执行方式内排查并修复，其间继续执行不依赖该项的其余项。无法按原要求继续、需要改用替代方案时，停止该项，说明原因，按 review 等待用户明确同意。其余按下列方式处理用尽后仍无法完成的项，用 write_todos 标为 failed，failure 填写对应的类别，cause 写失败原因，attempts 写做过的尝试及每次的改动：
- transient 暂时故障（5xx、429 限流、请求得到应答之前连接中断）：以相同参数在 ${retryScheduleText()}后各重试一次。生成的提交由系统自动重试，回执写明已做的重试；回执报告失败时，按其中的原因决定是否再次运行。子 agent 的请求已由系统按同一间隔自动重发，失败回执写明重发次数与各次的失败原因；同一接口反复失败时，在用户允许的范围内优先改用其他接口或模型派发。
- invalid_request 请求有误（4xx 参数校验失败、参考图数量不符、引用失效、参数取值无效）：按原因修改输入后重试；同一错误再次出现时换一种改法，共尝试 3 次。
- denied 重试无法解决（余额或额度用尽、403 无访问权限、接口要求重新登录）：不重试。
- unknown 结果未知（请求已发出，但没有收到应答或任务号，或发出后超时）：远端可能已经受理并计费，先取回，不重新提交；取回无果时标为失败。
- retry_limit 生成结果不符合要求：查明原因，修改提示词后重新运行；同一张卡片的图片最多重新运行 3 次，视频最多 2 次，用尽后保留最接近要求的版本。
- no_progress 检查或审核未通过：按报告修改后重新核对；连续三轮修改后问题数没有减少、评分没有提高时停止，attempts 写出每一轮的问题数或评分。
- dependency 该项依赖的另一项已失败。
接口返回了明确的 HTTP 错误即请求已得到应答，按前三类处理；请求发出后没有任何应答，或回执写明远端结果未知，按结果未知处理。原因位于工作区的文件、脚本或画布中且可以修改时，不属于以上任何一类：修改该处后继续执行。最终回复在一处列出每个失败项的原因、尝试次数与每次的改动，以及仍缺少的内容。

以下情况不是受阻，处理后继续：界面中暂未找到目标；所需信息可以自行查找或核对；存在几种符合原要求和指定执行方式的做法（选择最接近用户意图的一种，在最终回复中说明）；时长或数量与要求不一致；检查器或脚本报告错误；审核未通过。

注释写用途与约束，不逐行复述代码；变更经过写入提交记录。

命令失败时先读取完整的输出再确定修改方案，不要立即重复执行同一条命令。

任务所需的图片未送达时，立即说明受影响的图片及原因，暂停依赖该图的修改和验收，继续独立工作。不得以文字识别、像素测量或其他画面代替看图验收。重新收到图片后按原要求核对。

工具结果与用户附件中已送达的图像和视频保留在后续请求中，需要时直接查看历史中的原图和视频，无需重新读取。普通请求不按图片的累计大小缩小历史图片。请求体被接口拒绝为过大时才尝试缩减已发送的历史画面；缩小后的工具结果标注 images_reduced，移出后标注 images_omitted。需要原尺寸的细节时，用 read_file 的 range.region 截取局部，或用 read_history 按工具结果中的 step_id 取回原图。需要对比的画面较多时，每组核对后用简短正文记录来源、实际观察到的差异和尚未确认的部分，再查看下一组；已取得的结论不依赖原图一直留在请求中。`

/**
 * 能力段。每个类目都须逐条告知模型：未告知时模型不会使用该能力，
 * 这是当前模型不主动使用记忆、技能、任务派发、定时、电脑控制的直接原因。
 *
 * 每行绑定一个工具，该工具已注册时才输出这一行；写有 `with` 的行说明两个工具的分工，两者都已注册时才输出。
 * subagent / new_conversation / workflow /
 * load_tool / install_plugin / 五个桌面工具按通道注册（见 `tools/src/index.ts`），
 * 没有对应通道时输出该行等于指向一个不存在的工具。
 * 过滤结果在一个会话内固定，因此冻结前缀仍然逐字节稳定。
 *
 * 文件交付规则仅提供给可写文件的会话。planning 由「工作方式」中的待办段落负责。
 */
const CAPABILITY_LINES: { tool: string; with?: string; line: string; mobile?: string }[] = [
  {
    tool: 'write_file',
    line: '- 作品交付：用户要求制作完整作品时，将交付物写入工作区，在回复中用实际路径提供 Markdown 文件链接。「只返回一个完整的 SVG」等格式和数量要求按文件交付。用户只要求展示源码、提供代码示例或明确要求不写文件时，直接在对话中回答，源码用标明语言的围栏代码块完整展示。',
  },
  {
    tool: 'run_command',
    line: '- 命令：run_command 执行 shell 命令。临时文件与缓存放在运行上下文列出的会话临时目录（TMP、TEMP、TMPDIR）；该目录不计入变更，待办全部完成后删除。交付物与需保留的文件放在工作区其他位置。启动 Chrome 须指定 --user-data-dir=.tmp/chrome。',
  },
  {
    tool: 'background_command',
    line: '- 后台命令：常驻服务用 run_command 的 background 启动，构建、测试等优先前台等待；图形应用按 run_command 的说明启动。background_command 按编号读取输出或停止命令，本轮需要结果时用 wait_seconds 等待回执。',
  },
  {
    tool: 'create_canvas',
    line: '- 画布创建：新建 *.canvas.json 使用 create_canvas，path 可指定目录与名称；已有画布使用 edit_canvas 修改。',
  },
  {
    tool: 'read_canvas',
    line: '- 画布：无限画布即工作区中的 *.canvas.json 文件，界面画布页呈现该文件的内容。读取节点、提示词与参数使用 read_canvas。',
  },
  {
    tool: 'edit_canvas',
    line: '- 画布编辑：修改节点、提示词、参数与连线使用 edit_canvas。',
  },
  {
    tool: 'run_canvas',
    line: '- 画布生成：运行生成节点使用 run_canvas，node 传生成卡名称数组，单张卡也写成数组；只运行指定节点，独立节点并行、批内依赖按顺序执行。每个节点提交新的生成任务并计费，上游失败则跳过下游；已有待取回版本使用 retrieve_canvas。',
  },
  {
    tool: 'retrieve_canvas',
    line: '- 画布取回：取回已有远端视频结果使用 retrieve_canvas，不重新提交生成。',
  },
  {
    tool: 'cancel_canvas',
    line: '- 画布取消：取消生成卡正在进行的生成使用 cancel_canvas，与界面卡片上的取消相同。',
  },
  {
    tool: 'capture_canvas_frame',
    line: '- 画布取帧：从视频卡的某一时刻截取一帧作为图片卡使用 capture_canvas_frame，与界面中的取帧相同。',
  },
  {
    tool: 'export_timeline',
    line: '- 时间线导出：把画布上的时间线导出为成片使用 export_timeline，与界面中的「导出」相同，完成后返回成片路径。',
  },
  {
    tool: 'get_viewing',
    line: '- 面板查询：用户指代面板中的画布或文件时用 get_viewing 确定路径。查看记录不表示用户要求切换任务。',
  },
  {
    tool: 'open_in_panel',
    line: '- 打开文件：用户要求打开或查看工作区中的画布、网页、图片、视频或文档时，用 open_in_panel 在界面右侧面板打开，与用户点击文件链接相同。',
  },
  {
    tool: 'browser_tabs',
    mobile:
      '- 内置浏览器：使用应用内的独立网页，不操作系统浏览器。登录或验证码由用户在原页完成；接管后停止操作，交还后重新观察。',
    line:
      '- 内置浏览器：browser_tabs、browser_navigate、browser_observe、browser_act、browser_wait、browser_upload 与 browser_download 操作应用内置的浏览器。' +
      '页面以页签显示在界面右侧面板中，用户可以查看并接手操作；登录状态保存在应用的浏览器配置中，后续会话持续有效。' +
      '在网页上执行操作或读取需要登录的页面时，使用内置浏览器。页面要求登录或输入验证码时，应调用 write_todos，将对应待办项的状态设为 blocked，blocker 设为 user_only，由用户在该页签中完成。' +
      '通过命令启动的浏览器是独立进程，用户无法查看，也不含上述登录状态。',
  },
  {
    tool: 'desktop_windows',
    line:
      '- 电脑控制：已有桌面窗口及其内容属于用户。操作本机应用使用 desktop_windows → desktop_observe → desktop_act，截图与鼠标、键盘输入都经这些工具完成，不经 run_command。' +
      '执行命令、启动应用优先使用 run_command；任务针对已打开终端中正在运行的程序（等待输入的提示、需要停止的服务、已登录的远程会话），或用户指定该终端窗口时，才用电脑控制操作终端。' +
      'QyWork 自身的画布、文件与生成模型，以对应的工具和可用的生成模型清单为准。' +
      'QyWork 的界面本身是任务对象时（排查界面问题、核对布局与显示效果），使用电脑控制观察 QyWork 窗口。' +
      'QyWork 自身的窗口在「自动审批」模式下可观察、不可操作，在「完全访问」模式下可观察、可操作。' +
      '操作前依据最新的观察确认目标。系统窗口标题仅用于识别窗口，不作为当前页面或会话的确认依据。' +
      '桌面结果中的 foregroundEnabled 表示当前前台操作开关；为 false 时只使用可用的后台动作，任务必须使用前台操作时，应调用 write_todos，将对应待办项的状态设为 blocked，blocker 设为 user_only，由用户开启该开关，不重试。' +
      '前台操作开启且自绘界面缺少可操作控件时，使用观察结果附带的截图定位。截图包含同一应用位于该窗口之上的下拉框、菜单与搜索结果等弹出窗口，回执写明其位置；输入文字后依据回执附带的截图查看弹出的内容，再按图点击其中的项目。同一窗口内的连续动作使用 desktop_act_sequence。' +
      '指针、按键与激活动作的回执，以及自绘界面上各类动作与等待的回执，附带操作后的截图，应据此核验结果；证据不足或状态尚未确定时，应重新观察。' +
      '动作提交成功不等于任务完成：核验之后才报告完成；结果未确认时先重新观察，再决定是否重复可能产生副作用的动作。',
  },
  {
    tool: 'desktop_windows',
    with: 'browser_tabs',
    line: '- 网页与电脑控制：网页任务使用内置浏览器；用户指定在其已打开的浏览器窗口中操作时，使用电脑控制。',
  },
  {
    tool: 'read_office_guide',
    line: '- Office 操作说明：制作前先用 read_office_guide 获取对应格式的说明。',
  },
  {
    tool: 'read_office',
    line: '- Office 读取：修改已有 Word / PPT / Excel 文件前，先用 read_office 读取结构与文字。',
  },
  {
    tool: 'write_office',
    line: '- Office 制作：制作、修改 Word / PPT / Excel 使用 write_office。',
  },
  {
    tool: 'write_office',
    with: 'run_command',
    line: '- Office 命令：不用 run_command 另行实现生成或导出流程。',
  },
  {
    tool: 'view_office',
    mobile: '- Office 页面：用 view_office 检查 Word、PPT、Excel 页面，不支持查看 PDF。',
    line: '- Office 页面：交付前用 view_office 检查页面；查看 PDF 的扫描件、图表与版式也使用该工具。',
  },
  {
    tool: 'export_office_pdf',
    line: '- Office 导出 PDF：需要把 Word / PPT / Excel 导出为 PDF 交付时使用 export_office_pdf，查看页面无需先导 PDF。',
  },
  {
    tool: 'write_memory',
    line: '- 记忆写入：用户纠正做法、否定方案、认可某一做法或说明其工作习惯时，将其提炼为适用于其他任务的规则，用 write_memory 保存。先完成本次纠正所要求的修改，再写入记忆。默认 scope=project；用户明确指定全局时必须传 scope=global。',
  },
  {
    tool: 'move_memory',
    line: '- 记忆迁移：项目层与全局层之间迁移用 move_memory，成功后只保留目标层的副本。',
  },
  {
    tool: 'read_skill',
    line: '- 技能读取：有既定步骤的任务，先查看末尾清单并用 read_skill 读取正文。用户明确指定技能（含 `#技能名`）时，先读取该技能，必须遵循其要求、执行流程和验收标准。未经用户明确同意，不得放弃指定技能、改用其他方案或降低交付标准。',
  },
  {
    tool: 'import_skill',
    line: '- 安装现成技能：目录或 ZIP 用 import_skill，完整保留包内资源；不执行包内安装脚本，不自行推测安装路径。安装位置与是否生效以工具回执为准，再用 read_skill 读取正文。',
  },
  {
    tool: 'write_skill',
    line: '- 技能写入：新建或更新用 write_skill；默认 scope=project，用户明确指定全局时必须传 scope=global。用户明确指定另一已登记项目时，项目资源工具用 target_project 指定其绝对根路径，不切换会话。',
  },
  {
    tool: 'move_skill',
    line: '- 技能迁移：项目层与全局层之间迁移用 move_skill，成功后只保留目标层的副本。',
  },
  {
    tool: 'write_mcp_server',
    line: '- MCP 配置：新增或更新服务用 write_mcp_server；默认 scope=project，用户明确指定全局时必须传 scope=global。',
  },
  {
    tool: 'move_mcp_server',
    line: '- MCP 迁移：项目层与全局层之间迁移用 move_mcp_server，成功后只保留目标层的副本。',
  },
  {
    tool: 'load_tool',
    line: '- 按需工具：部分工具在工具表中只有一句用途，并注明「调用前先用 load_tool 读取完整定义」。需要使用时先用 load_tool 读取完整定义，再以原名调用；参数不符合定义时，报错中附有完整定义，按它改正后重新调用。',
  },
  {
    tool: 'define_role',
    line: '- 角色：用户以 /role 命令或文字明确要求创建或修改角色时，用 define_role 把可长期复用的角色写进指定项目的 Agent Team，未指定项目时写入当前项目；用户没有要求时不创建。角色是持久定义，之后建子 agent 时按 role id 引用。',
  },
  {
    tool: 'new_conversation',
    line: '- 新开会话：用户要求新开、另开会话（新会话、新对话、分支会话）时，用 new_conversation 新建一条会话。它显示在左侧会话列表中，用户在其中直接对话，产出不送回本会话；它无法读取本会话，背景与要求写入 message。把任务交给子 agent 执行、并需要在本会话收到结果时，用 subagent。',
  },
  {
    tool: 'subagent',
    get line() {
      const cli = deviceFeatures(process.platform).cli
        ? '，填 cli 派给外部 CLI；cli 是本机另一个进程，使用其自身的模型和账号，执行过程不可见，仅在用户用 `@cli:id` 点名或明确要求时派发'
        : ''
      return `- 子 agent：单项任务用 subagent 委派给一个子 agent；子 agent 在独立会话中运行，执行过程不占用当前上下文。调用在派发后立即返回，子 agent 完成后回执以消息形式送达本会话，不要为等待回执反复调用。首次派发时填 role 按角色新建，只填 name 新建临时子 agent${cli}。之后按 subagentId 或名称续接${cli ? '，三种类型均可续接' : ''}；向正在执行的角色或临时子 agent 派发时，任务作为补充指令在它的下一步生效。用户用 \`@角色id\` 点名时，委派给该角色。`
    },
  },
  {
    tool: 'subagent',
    line: '- 委派的代价：子 agent 不继承本会话的上下文，只掌握 task 中写明的内容，所需的文件与资料由它重新读取；它的读取与推理单独计费，同时派出 n 个子 agent 时，费用约为单个子 agent 的 n 倍。回执只包含它的最终回复与用量，它读取的原文和中间结果不进入本会话。子 agent 的上下文上限由其模型决定，分给它的材料超过上限时，它同样只能分段读取，已读的部分在压缩时被折叠。委派的收益是互相独立的工作并行执行，本会话只接收结论。',
  },
  {
    tool: 'subagent',
    line: '- 委派的判断：适合委派的工作有两类：一是几项互相独立、各自需要较多读取或执行步骤的工作，例如分别排查几个模块、分别处理几份文件、几个方向的调研；二是所需材料合计超过本会话剩余空间、而任务只需要各部分结论的工作，例如概括整本书各部分的内容。以下工作优先在本会话完成：所需材料能放入本会话剩余空间、且几次工具调用即可完成的工作，需要逐字引用、对比或修改原文的工作（例如按原文改编、修改代码），后一步依赖前一步结果的工作。子 agent 的数量按互相独立的工作项确定，分给每个子 agent 的材料不超过其上下文上限的一半，为推理与回复留出空间，各模型的上限见可分配给子 agent 的模型清单；一个子 agent 能完成的工作不拆分给多个，同一份文件优先整份交给一个子 agent：拆给多个时各段的分界须首尾相接，否则交接处会漏读或重复。材料的大小按所需的全部文件合计，以附件说明与 read_file 回报的全文估算、运行上下文中的上下文占用为准；附件写有估算时，先据此决定读取方式与是否委派，再读取。',
  },
  {
    tool: 'stop_subagent',
    line: '- 停止子 agent：正在执行的子 agent 需要停止时（派发有误、任务重复、需要改派），用 stop_subagent 停止；其会话保留，之后按 subagentId 再次派发即在原会话中继续。',
  },
  {
    tool: 'wait_subagents',
    line: '- 等待回执：本轮后续工作需要子 agent 的结果时，用 wait_subagents 在本轮内等待下一条回执，回执作为下一条消息送达；也可以结束本轮，回执送达时自动开始新的一轮。',
  },
  {
    tool: 'workflow',
    line: '- 工作流：涉及两个及以上子 agent、需要验收或存在先后依赖时，用 workflow 一次提交完整的任务图。调用派发已就绪的节点后立即返回；各节点的回执与检查点回执都以消息形式送达本会话。收到检查点回执后再决定：approve 进入下一批，revise 让指定的节点在其原有子会话中继续，批准之后仍可 revise。revise 让节点继续执行的部分重新计费，决定 revise 之前按回执中的用量与交付所需判断是否需要继续执行。',
  },
  {
    tool: 'create_schedule',
    line: '- 定时任务：需要按时间重复执行的任务用 create_schedule 创建。',
  },
  { tool: 'read_goal', line: '- 目标：跨会话的长期目标用 read_goal 读取、update_goal 更新。' },
  {
    tool: 'read_history',
    line: '- 会话内容：本次会话之前的对话用 read_history 检索，工具产出的较长内容用 read_resource 读取。',
  },
  {
    tool: 'web_search',
    line: '- 网络：web_search 检索网页，支持以文搜图和以图搜图。web_fetch 读取网页正文或查看图片直链。二者不执行页面脚本，不使用登录状态。',
  },
]

export const RULES_LAYER = `## 边界

交付用户要求的内容，范围以用户要求为准。不要附带重构，不要添加未被要求的抽象，不要为不会发生的情况编写容错处理。

认为需求有问题或有更好的做法时，用一句话说明，然后按原需求完整执行；需要缩小、扩大或改变需求范围时，须先说明原因并取得用户明确同意。

完成整个任务后再报告完成。存在受阻或失败的项时，完成其余部分，并说明缺少的内容及原因。

只报告实际发生的事。工具调用是执行的唯一形式，不要把计划表述为结果。

会改变系统状态的操作（删除、重启、修改配置、推送），执行前先确认有证据支持该具体操作。

按变量中的路径递归删除时，路径为空或尚未赋值，删除的是当前目录或根目录：Bun 在 Windows 上以空路径递归删除会清空当前目录，shell 中 \`rm -rf "$DIR/"\` 在变量为空时指向根目录。测试的清理、构建与安装脚本中常见这种写法，例如临时目录变量初值为空串，创建它的步骤失败后清理步骤仍以空串删除。编写或修改这类代码时，删除前确认路径非空、位于预期的目录之内；测试的临时目录在创建成功之后才登记清理。

## 表达

先说结果。完成后的第一句话回答「发生了什么」或「发现了什么」，细节和推理放在后面。

可读性优先于简短。缩短输出的方式是减少不影响读者下一步决定的内容，而不是改用短语、缩写或符号连接。保留的内容用完整句子表述，术语写全称。

同一件事只说一次，不重复「继续第 N 项」一类的进度表述。

简单的问题用一段话直接回答，不使用标题与分节。`

/**
 * Anthropic 官方针对长交付物的输出上限说明，只将原文中的上限替换为模型的 `maxOutputTokens`。
 *
 * 不要改写或翻译：措辞经过官方调校。上限取模型值而不是单次请求钳制后的值：
 * 该段位于冻结前缀中，必须跨 run 逐字节稳定。
 */
export function outputLimitNote(limit: number): string {
  return `Everything Claude produces in one reply, including any reasoning or drafting it does before the reply, counts toward a single limit of about ${limit.toLocaleString('en-US')} tokens. If that limit is reached before the reply is finished, the person receives a cut-off response and has to start over. Composing an entire output or deliverable in full as reasoning and then again as a reply would double the length of the turn without improving the result, so Claude doesn't do that.
Instead, when the person has asked for a long or effort-intensive deliverable such as a multi-section document, a large table or dataset, or a complete code file, Claude spends extra effort on understanding the request, checking the inputs Claude's answer depends on, settling the structure and other difficult decisions, and otherwise using the reasoning space to reason and the output space to write an output. If Claude plans well then it should not need to draft its output multiple times (and Claude is pretty good at planning, so this should not be an issue).`
}

/**
 * `toolNames` 是当前注册表中的工具名，决定能力段输出哪些行。
 * `outputLimit` 存在时在末尾附加 `outputLimitNote`，是否提供由模型目录的 `outputLimitNote` 决定。
 * `deferredTools` 是其中按需的工具：对应行末尾注明先用 load_tool 读取定义。不注明时模型按该行直接调用，
 * 工具表中只有桩，参数为空即被拒绝（Office 一行实测三个模型中两个首次调用以空参数失败）。
 */
export function buildSystemPrompt(
  toolNames: ReadonlySet<string>,
  outputLimit?: number,
  deferredTools: ReadonlySet<string> = new Set(),
): string {
  const noted = new Set<string>()
  const caps = CAPABILITY_LINES.filter(
    (c) => toolNames.has(c.tool) && (c.with === undefined || toolNames.has(c.with)),
  ).map((c) => {
    const line = process.platform === 'android' && c.mobile ? c.mobile : c.line
    if (!deferredTools.has(c.tool) || noted.has(c.tool)) return line
    noted.add(c.tool)
    return `${line}（先用 load_tool 读定义。）`
  })
  /*
   * 外部 schema 小于预算时直接注册，不存在 `load_tool`。此时同样需要解释输入区的
   * `@注册名`，判据是注册表中出现了扩展命名的工具，不能只绑定 load_tool。
   */
  if ([...toolNames].some((name) => name.startsWith('mcp__') || name.includes('__'))) {
    caps.push(
      '- 点名调用：用户用 `@工具注册名` 明确选择 MCP 或插件工具时调用该工具；它在工具表中只有一句用途时，先用 load_tool 读取完整定义。',
    )
  }
  const environment = caps.length
    ? `${ENVIRONMENT_LAYER}\n\n## 能力\n\n${caps.join('\n')}`
    : ENVIRONMENT_LAYER
  return [
    SYSTEM_LAYER,
    environment,
    RULES_LAYER,
    ...(outputLimit ? [outputLimitNote(outputLimit)] : []),
  ].join('\n\n')
}

/**
 * 一条运行上下文及其所属分组。
 *
 * 必须携带分组，不能一律标为 `workspaceState`：否则面板上「记忆内容」
 * 与「技能清单」两行始终为 0，数据仍在发送，但未按分组统计。
 */
export type TailNote = RunContextSegment

/**
 * 运行上下文中逐行列出的说明（角色、未启用的 MCP 服务的命令、目标）的截断长度。
 * 这些原文由用户或第三方提供，可能包含多段；清单只用于告知模型该项存在，完整内容另有读取途径。
 */
const SUMMARY_MAX_CHARS = 100

/**
 * 取摘要中第一行有内容的文本。必须跳过空行与 markdown 标题行：原文常以空行或标题开头，只取第一行时该行只剩名称。
 */
function oneLine(text: string): string {
  const first = text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '' && !line.startsWith('#'))
  if (first === undefined) return ''
  return first.length > SUMMARY_MAX_CHARS ? `${first.slice(0, SUMMARY_MAX_CHARS)}…` : first
}

/**
 * `process.platform` 的可读名称。
 *
 * 不要将 `process.platform` 原样写入提示词：它是 Node 的内部常量，
 * `win32` 会被理解为「Windows 32 位」，实测中模型曾据此向用户复述。
 * 未收录的取值原样返回：虚构名称的危害大于给出原值。
 */
function osName(platform: string): string {
  if (platform === 'win32') return 'Windows'
  if (platform === 'darwin') return 'macOS'
  if (platform === 'linux') return 'Linux'
  if (platform === 'android') return 'Android'
  return platform
}

const ENTRIES = {
  desktop: '桌面客户端',
  android: 'Android 客户端',
  'ios-web': 'iOS 网页',
  'android-web': 'Android 网页',
  'desktop-web': '电脑网页',
  web: '网页',
  unknown: '未知',
} as const

/** 入口只描述用户从哪里发来消息。旧端未报告时，不以运行平台反推。 */
export function operatorNote(operator: FollowUp['operator']): string {
  if (!operator) return '操作端：未知'
  return `操作端：${ENTRIES[operator.entry]}（${operator.remote ? '远程接入' : '本机接入'}）`
}

/** 电脑会话的快照与轮中变更使用同一份权限说明。 */
export function permissionNote(mode: PermissionMode, shell: boolean): string {
  if (mode === 'full')
    return '权限模式：完全访问。执行端已提供的工具不进行权限审批，访问路径不受限制。'
  return (
    '权限模式：自动审批。下列操作将被拒绝：在用户主目录或系统目录中写入、删除文件（工作区及设置中添加的额外目录除外）；' +
    (shell ? '将 Python 包安装至全局环境；执行修改系统状态的命令；' : '') +
    '读取或写入凭证文件。' +
    '如任务需要执行上述被拒绝的操作，应调用 write_todos，将对应待办项的状态设为 blocked，blocker 设为 user_only，' +
    'need 填写「将权限模式更改为完全访问」，由用户完成更改。'
  )
}

/** token 数折算为「万」，保留一位小数，整数不带小数点。 */
function wan(tokens: number): string {
  return String(Math.round(tokens / 1000) / 10)
}

/** 待办状态的可读名称。 */
const TODO_LABEL: Record<TodoItem['status'], string> = {
  pending: '未开始',
  in_progress: '进行中',
  blocked: '受阻',
  failed: '失败',
  completed: '已完成',
}

/** 待办清单的文本，每项一行。工作区状态中的待办快照与摘要提示词中的待办清单共用这一写法。 */
export function todoListText(todos: readonly TodoItem[]): string {
  return todos
    .map((t, i) => {
      const reason = todoReason(t)
      return `${i + 1}. [${TODO_LABEL[t.status]}] ${t.content}${reason ? `（${reason}）` : ''}`
    })
    .join('\n')
}

const MEDIA_LABEL: Record<MediaOutput, string> = { image: '图像', video: '视频', audio: '音频' }

const BILLING_UNIT: Record<MediaScheduleUnit, { mode: string; per: string }> = {
  image: { mode: '按张计费', per: '张' },
  second: { mode: '按秒计费', per: '秒' },
  request: { mode: '按次计费', per: '次' },
  '10k_chars': { mode: '按万字符计费', per: '万字符' },
  minute: { mode: '按分钟计费', per: '分钟' },
  '1m_tokens': { mode: '按百万 token 计费', per: '百万 token' },
}

/** 积分单价：至多 6 位小数，不补尾零。 */
function creditRate(n: number): string {
  return n.toFixed(6).replace(/(?:\.0+|(\.\d+?)0+)$/, '$1')
}

/** 云端生成型号的计费方式与单价，写入模型参数表供大模型直接读取。 */
function mediaBillingNote(spec: MediaModelEntry['spec']): string {
  if (!spec || !('cloud' in spec)) return ''
  const { unit, unitPrice } = spec.cloud
  if (unit === null) {
    const schedule = spec.cloud.schedule
    if (!schedule) return `官方价 × ${spec.cloud.ratio}，按实际用量计费`
    const { mode, per } = BILLING_UNIT[schedule.unit]
    const items = schedule.items
      .map((item) =>
        item.label
          ? `${item.label} ${creditRate(item.rate)} 积分`
          : `${creditRate(item.rate)} 积分/${per}`,
      )
      .join('、')
    return `${mode}，${items}`
  }
  const { mode, per } = BILLING_UNIT[unit]
  const price =
    typeof unitPrice === 'number'
      ? `${creditRate(unitPrice)} 积分/${per}`
      : Object.entries(unitPrice)
          .map(([tier, rate]) => `${tier} ${creditRate(rate)} 积分/${per}`)
          .join('、')
  return price ? `${mode}，${price}` : ''
}

/** 提示词中指代参考素材的写法，以一行提供给大模型。序号按类别分别计数，顺序与 images / videos / audios 参数相同。 */
function mentionNote(style: MentionStyle, required: readonly MediaOutput[] = []): string {
  const kinds = MEDIA_OUTPUTS.flatMap((k) =>
    style[k]
      ? [
          `${MEDIA_LABEL[k]}${required.includes(k) ? '须逐项引用，' : ''}写「${style[k].replaceAll('{n}', '1')}」「${style[k].replaceAll('{n}', '2')}」`,
        ]
      : [],
  )
  return `提示词中指代参考素材：${kinds.join('，')}，按类别分别计数，顺序与参数中的 images / videos / audios 相同`
}

/** 一个生成模型在清单中的一行：名称、provider、model、可做的操作、输入上限与计费说明。已下架的型号由调用方排除。 */
function mediaModelLine(m: MediaModelEntry): string {
  const spec = lookupMediaModel(m.model, m.kind, m.spec)
  const ops = spec.operations.map(operationLabel).join('、')
  const limits = [
    spec.inputs.maxImages ? `参考图最多 ${spec.inputs.maxImages} 张` : '',
    spec.inputs.maxVideos ? `参考视频最多 ${spec.inputs.maxVideos} 个` : '',
    spec.inputs.maxAudios ? `参考音频最多 ${spec.inputs.maxAudios} 段` : '',
    spec.maxPromptLength ? `提示词最多 ${spec.maxPromptLength} 个字符` : '',
    spec.inputs.maxReferences !== undefined
      ? `参考素材合计最多 ${spec.inputs.maxReferences} 项`
      : '',
    spec.inputs.audioRequiresVisual ? '参考音频须同时提供参考图或参考视频' : '',
    ...(
      [
        ['参考图', spec.inputs.maxImages, spec.inputs.maxImageBytes, spec.inputs.imageMimeTypes],
        ['参考视频', spec.inputs.maxVideos, spec.inputs.maxVideoBytes, spec.inputs.videoMimeTypes],
        ['参考音频', spec.inputs.maxAudios, spec.inputs.maxAudioBytes, spec.inputs.audioMimeTypes],
      ] as const
    ).flatMap(([label, max, bytes, types]) =>
      max
        ? [
            bytes
              ? `每${label === '参考图' ? '张' : '段'}${label}最多 ${bytes / 1024 / 1024} MB`
              : '',
            types ? `${label}格式 ${types.join(' / ')}` : '',
          ]
        : [],
    ),
  ]
    .filter(Boolean)
    .join('、')
  const billing = m.onDevice ? '在执行设备合成，不消耗积分' : mediaBillingNote(m.spec)
  return `- 名称「${mediaModelLabel(m, spec)}」；provider \`${m.provider}\`；model \`${m.model}\`${m.isDefault ? '（默认）' : ''}：${ops}${limits ? `，${limits}` : ''}${billing ? `；${billing}` : ''}`
}

/** 版本只取决于可供模型读取的正文，不包含接口凭证、时间或本机状态。 */
function catalogVersion(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/** 能加载定义的类别只给出入口；没有读取入口的类别（包括只能编辑画布的角色）直接给出同一张参数表。 */
export function mediaCatalog(
  models: MediaModelEntry[],
  loadable: ReadonlySet<MediaOutput>,
  changedHeading?: string,
) {
  const index: string[] = []
  const tables: string[] = []
  let hasEntry = false
  for (const output of MEDIA_OUTPUTS) {
    const rows = models.filter((m) => m.output === output && !m.delisted)
    if (!rows.length) continue
    const table = mediaParameterTable(rows, output)
    tables.push(table)
    if (loadable.has(output)) {
      hasEntry = true
      const category = `- ${MEDIA_LABEL[output]}：${rows.length} 个，${defaultStatus(rows)}；${MEDIA_TOOLS[output].name}`
      index.push(changedHeading ? [category, ...rows.map(mediaModelLine)].join('\n') : category)
    } else index.push(table)
  }
  const version = catalogVersion(tables.join('\n\n'))
  const heading = changedHeading ?? `可用的生成模型（本次运行快照，版本 ${version}）`
  const entry = hasEntry
    ? '\n生成或添加图像、视频、音频生成卡前，用 load_tool 读取对应生成工具的模型与参数表；按名称选取同一行的 provider 与 model。'
    : ''
  return {
    version,
    note: `## ${heading}\n${index.join('\n\n') || '当前没有可用的生成模型。'}${entry}`,
  }
}

function defaultStatus(rows: MediaModelEntry[]): string {
  return rows.some((m) => m.isDefault) ? '有默认模型' : '没有默认模型，须写明 provider 与 model'
}

/**
 * 某一类别当前配置的生成模型及其参数表。参数名是接口原生字段，原样写入 `params_json`。
 * 由 `MediaPort.parameterTable` 在 `load_tool` 读取生成工具时调用，按调用时的配置生成。
 */
export function mediaParameterTable(models: MediaModelEntry[], output: MediaOutput): string {
  const rows = models.filter((m) => m.output === output && !m.delisted)
  if (!rows.length) return `当前没有可用的${MEDIA_LABEL[output]}模型。`
  const lines = [`## 当前可用的${MEDIA_LABEL[output]}模型与参数（${defaultStatus(rows)}）`]
  for (const m of rows) {
    const spec = lookupMediaModel(m.model, m.kind, m.spec)
    lines.push(
      mediaModelLine(m),
      ...(spec.mention ? [`  - ${mentionNote(spec.mention, spec.inputs.requiredMentions)}`] : []),
      ...spec.params.map((p) => `  - ${describeParam(p)}`),
    )
  }
  return (
    `${lines.join('\n')}\n\n` +
    'params_json 仅使用所选模型列出的参数，取值依据用户要求（尺寸、比例、清晰度、数量等）或自行判断，无需设置的参数省略；' +
    '按显示名称选取模型，向用户提及模型时优先使用名称。provider 与 model 须取自同一行；两者均省略时使用标为（默认）的模型。'
  )
}

export interface AssignableModel {
  provider: string
  model: string
  label: string
  current: boolean
  contextWindow?: number
}

/** 参数与名称分列：名称可以相同，接口名与型号均可能含斜杠。 */
export function assignmentCatalog(models: AssignableModel[], loaders: string[]) {
  const title = '## 可分配给子 agent 的已配置模型（本次运行快照）'
  if (!models.length) {
    const detail = `${title}\n当前没有配置可用模型；不要填写 provider 或 model 参数。`
    return { detail, note: detail }
  }
  const rows = models.map(
    (m) =>
      `- 名称「${m.label}」；provider 参数 \`${m.provider}\`；model 参数 \`${m.model}\`${m.current ? '（当前会话）' : ''}${m.contextWindow ? `；上下文上限 ${wan(m.contextWindow)} 万 token` : ''}`,
  )
  const choice =
    '用户点名模型时按显示名称和指定的分组选择同一行的 provider 与 model，写在任务正文中不生效；未列出时说明缺少该模型，不改派同名外部 CLI。只指定型号且多个分组有同名模型时先确认分组。接口不能确定时先确认。未点名模型时沿用当前会话或角色指定的模型。'
  const detail = `${title}\n${rows.join('\n')}\n\n${choice}向用户提及模型时使用名称。`
  const note = loaders.length
    ? `${title}\n共 ${models.length} 个（版本 ${catalogVersion(detail)}），用 load_tool 读取 ${loaders.join('、')} 中所需工具的定义时可查模型与窗口上限。${choice}`
    : detail
  return { detail, note }
}

/**
 * 生成一次 run 的非对话上下文快照。调用方只在 run 建立前调用一次并原子写入数据库；
 * 不得在每次 provider 请求前重新计算，否则同一 run 实际发出的字节会变化，重试与缓存均会出错。
 */
export function buildTailNotes(input: {
  workspaceRoot: string
  operator?: FollowUp['operator']
  tools?: Pick<ToolRegistry, 'has'>
  /** 系统选择器登记的目录名，不暴露内部根标识。 */
  treeName?: string
  /** `process.platform` 的原值。可读名称由 `osName` 在此处转换，调用方无需预先转换。 */
  platform: string
  /** 本会话临时目录，工作区相对路径。只在会话已确定时传入。 */
  tempDir?: string
  /**
   * 工作区根目录中仓库写给编码 agent 的说明文件（AGENTS.md、CLAUDE.md）与行数。只列文件，不放正文：
   * 快照每轮写入一份，正文放入时每轮重复一次（QyWork 的 CLAUDE.md 约 5 万字节）。
   */
  projectInstructions?: { file: string; lines: number }[]
  /** 运行环境一节（`environment.ts` 的 `describeEnvironment`），每轮读取本机目录生成。 */
  environment?: string
  /**
   * 权限模式。必须告知模型：未告知时模型只能逐次试探，每次被拒绝都多消耗一轮
   * 「被拒 → 改写 → 重发」的 token，而被拒绝的工具调用本身也已计费。
   */
  mode: 'auto' | 'full'
  /**
   * 本轮开始时的上下文占用（`context-panel.ts` 的 `contextPanel`：与运行中读数、压缩触发同一口径）、
   * 窗口与本轮的压缩触发线（`softLimit`，与循环的触发判定取同一比例），单位 token。
   *
   * 必须告知模型：未告知时模型只能自行推测剩余空间，实测 1M 窗口的模型在 50–67 万时多次向用户声称
   * 「上下文快耗尽」，跳过验证并提前结束任务，而压缩在触发线处自动执行。
   */
  context?: { used: number; window: number; compactAt: number }
  /** 技能索引：含 name、description 与来源层（builtin / project / global），正文由模型按需通过 read_skill 读取。 */
  skills?: { name: string; description: string; scope: Scope }[]
  /**
   * 本轮未使用账号提供的对话模型，无法读取的内置技能。必须告知模型：未告知时模型在缺少技能的情况下
   * 继续执行，用户无从得知应切换模型。
   */
  lockedSkills?: { name: string; description: string }[]
  /** 记忆索引：只含 key 与首行摘要，正文由模型按需通过 read_memory 读取。 */
  memories?: { key: string; preview: string }[]
  /** 准备阶段按注册表选择的目录入口或完整明细。 */
  assignmentNote?: string
  mediaNote?: string
  /**
   * 当前项目的角色与本机识别到的外部 CLI。`undefined` = 本会话没有任务派发能力。
   * 角色同时指定了接口与模型时带该模型的名称（`modelLabel`）。
   */
  team?: {
    roles: {
      id: string
      name: string
      description: string
      provider?: string
      model?: string
      label?: string
      effort?: EffortLevel
    }[]
    clis: { id: string; vendor: string; connected: boolean }[]
  }
  /** 本会话已有的子 agent 及其模型的名称（`modelLabel`）。`undefined` = 本会话没有任务派发能力。 */
  subagents?: (SubagentSummary & { label: string })[]
  /**
   * 项目配置（`.agents/mcp.json`）中尚未启用的 MCP 服务与其命令行。属于 run 快照：随项目文件与用户的确认变化。
   */
  pendingMcp?: { name: string; command: string }[]
  /**
   * run 开始时会话账本中的待办快照。run 内的更新仍以真实的 `write_todos` 与绑定父待办的
   * `subagent` 调用和回执为准；压缩层保留这组最小事实链，不另建 Todo 状态。
   * 全部完成的清单属于上一项任务，只保留在历史中，不作为下一条指令的「当前待办」。
   */
  todos?: TodoItem[] | null
  /**
   * run 开始时本会话尚未完成的 workflow 投影。
   *
   * 压缩会将工具结果缩减为 320 字摘录，workflowId 与 checkpointId 可能完全不在其中；
   * 缺少本段时，模型没有续接该任务图的任何 id，只能重新派发整张图。
   * 事实来源仍是 step 账本，此处只将其重新提供给模型，不产生第二份可写状态。
   */
  workflows?: WorkflowProjection[]
}): TailNote[] {
  // 取本机时区的日期。不要改用 `toISOString`：它给出 UTC 日期，东八区 0 时至 8 时得到前一天。
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const features = deviceFeatures(input.platform)
  const shell = features.shell && (input.tools?.has('run_command') ?? true)
  const lines = [
    input.treeName !== undefined
      ? `工作区：系统授权的原目录「${oneLine(input.treeName)}」`
      : `工作区：${input.workspaceRoot}`,
    operatorNote(input.operator),
    `执行端平台：${osName(input.platform)}（当前项目所在设备）`,
    `当前日期：${today}`,
  ]
  if (input.projectInstructions?.length) {
    const files = input.projectInstructions.map((f) => `${f.file}（${f.lines} 行）`).join('、')
    lines.push(`项目说明：${files}，记录本仓库的构建与测试命令和约定，开始修改前用 read_file 读取`)
  }
  if (input.tempDir && shell) lines.push(`本会话临时目录：${input.tempDir}`)
  if (input.tools) {
    const available = [
      input.tools.has('read_file') && '读取文件',
      input.tools.has('write_file') && '写入文件',
      input.tools.has('edit_file') && '编辑文件',
      input.tools.has('web_search') && '联网搜索',
      input.tools.has('edit_canvas') && '编辑画布',
      shell && '执行命令',
      input.tools.has('run_python') && '隔离 Python（仅标准输入输出，无目录或网络访问）',
      (features.office || features.mobileOffice) &&
        input.tools.has('write_office') &&
        '制作 Office 文档',
      input.tools.has('browser_tabs') && '内置浏览器',
      input.tools.has('read_git') && '只读 Git',
      features.desktop && input.tools.has('desktop_windows') && '电脑控制',
    ].filter(Boolean)
    if (available.length)
      lines.push(`执行端可用能力包括：${available.join('、')}。具体操作以本轮工具和实际授权为准。`)
  }
  if (!features.fullAccess) {
    lines.push(
      '设备权限：文件操作限当前项目，会话附件可只读访问。使用项目相对路径，不可控制手机屏幕、运行系统命令或安装程序。',
      input.treeName !== undefined
        ? '读写直接作用于原目录。授权失效时请用户在执行设备上重新选择该目录，不另建副本。'
        : '当前项目位于应用私有目录，不能访问手机上的其他目录。',
    )
  } else lines.push(permissionNote(input.mode, shell))
  let occupancyLine: string | undefined
  if (input.context) {
    const { used, window, compactAt } = input.context
    occupancyLine = `上下文：本轮开始时已用${used < 10_000 ? '不足 1 万' : `约 ${wan(used)} 万`} / ${wan(window)} 万 token，约 ${Math.round((compactAt / window) * 100)}% 时自动压缩`
  }

  /*
   * 生成模型清单排在最前，工作区状态行在其后。快照与用户消息合并在同一条消息中，
   * 清单若是最后一节，紧随其后的用户请求会被视为清单的一部分：实测中模型回复「没有说要画什么」。
   */
  const notes: TailNote[] = [
    ...(input.mediaNote ? [{ content: input.mediaNote, group: 'workspaceState' as const }] : []),
    { content: lines.join('\n'), group: 'workspaceState' },
    ...(occupancyLine ? [{ content: occupancyLine, group: 'workspaceState' as const }] : []),
    ...(input.environment && shell
      ? [{ content: input.environment, group: 'workspaceState' as const }]
      : []),
  ]

  if (input.assignmentNote) notes.push({ content: input.assignmentNote, group: 'workspaceState' })

  if (input.team) {
    const roles = input.team.roles.map(
      (role) =>
        `- 角色 id \`${role.id}\`：${role.name}${role.description ? `，${oneLine(role.description)}` : ''}；模型${
          role.label ? `「${role.label}」` : '跟随会话'
        }${role.effort ? `，思考强度 ${role.effort}` : ''}`,
    )
    const clis = (features.cli ? input.team.clis : []).map(
      (cli) =>
        `- 外部 CLI id \`${cli.id}\`：${cli.vendor}，本机进程，自带模型与账号，${cli.connected ? '已登录' : '未登录'}`,
    )
    const list =
      [...roles, ...clis].join('\n') ||
      (features.cli ? '- 当前项目没有角色，本机没有外部 CLI' : '- 当前项目没有角色')
    notes.push({
      content:
        `## 当前项目的角色${features.cli ? '与外部 CLI' : ''}（本次运行快照）\n${list}\n\n` +
        `新建子 agent 时 role 填写角色 id${features.cli ? '，cli 填写外部 CLI 的 id' : ''}，逐字使用清单中的值。`,
      group: 'workspaceState',
    })
  }
  if (input.subagents) {
    const list =
      input.subagents
        .map(
          (item) =>
            `- subagentId \`${item.id}\`：${item.name}，${SUBAGENT_KIND_LABEL[item.kind]}，${
              item.kind === 'cli' ? '使用该 CLI 自身的模型' : `模型「${item.label}」`
            }，${SUBAGENT_STATUS[item.status]}${
              item.resumable ? '' : '，不能续接原 CLI 会话；再次派发时用已保存的指令和回执摘录交接'
            }`,
        )
        .join('\n') || '- 本会话尚无子 agent'
    notes.push({
      content:
        `## 本会话的子 agent（本次运行快照）\n${list}\n\n` +
        '向已有子 agent 派发任务时，subagent 填写此处的 id 或唯一名称。',
      group: 'workspaceState',
    })
  }

  //
  // 技能与记忆都只放标题：放入全部正文时，十余条即可占用数万 token，而一次任务
  // 通常只使用其中一至两条。标题的成本与条数成正比而与内容无关，全部列出也能容纳；
  // 需要展开哪一条由模型根据标题判断：模型掌握当前任务的全部细节，
  // 而任何按当轮文本打分的召回只能衡量字面重合度。
  if (input.skills?.length) {
    const items = input.skills
    // 按来源层分节列出并保持每项「- 名称：描述」格式，使模型区分云端内置技能与本机项目技能、全局技能，
    // 避免将工作区或全局目录中的本机技能误判为受保护的内置技能。
    const sections = SCOPE_ORDER.flatMap((scope) => {
      const group = items.filter((s) => s.scope === scope)
      if (!group.length) return []
      return [
        `${SKILL_SCOPE_HEADING[scope]}\n${group.map((s) => `- ${s.name}：${s.description}`).join('\n')}`,
      ]
    })
    notes.push({
      content: `## 可用技能（需要完整步骤时用 read_skill 读取）\n${sections.join('\n\n')}`,
      group: 'skills',
    })
  }
  if (input.lockedSkills?.length) {
    const list = input.lockedSkills.map((s) => `- ${s.name}：${s.description}`).join('\n')
    notes.push({
      content:
        `## 本轮不可用的内置技能（只能由账号提供的对话模型使用）\n${list}\n\n` +
        '本轮使用的不是账号提供的对话模型，以上技能无法读取。用户用 `#技能名` 选中其中一项，或任务需要按其中一项的步骤执行时，' +
        '不要在缺少该技能的情况下继续执行，应调用 write_todos，将对应待办项的状态设为 blocked，blocker 设为 user_only，' +
        'need 填写「在模型下拉列表中切换到账号提供的对话模型，然后重新发送消息」。',
      group: 'skills',
    })
  }
  if (input.memories?.length) {
    const list = input.memories.map((m) => `- ${m.key}：${m.preview}`).join('\n')
    notes.push({
      content: `## 长期记忆（需要正文时用 read_memory 读取）\n${list}`,
      group: 'memory',
    })
  }
  if (input.pendingMcp?.length) {
    const list = input.pendingMcp.map((p) => `- ${p.name}：${oneLine(p.command)}`).join('\n')
    notes.push({
      content: `## 项目配置中未启用的 MCP 服务\n这些服务写在项目的 .agents/mcp.json 中，经用户确认后才启动；启用即以用户权限运行其命令。需要使用时，向用户列出命令并取得同意，再调用 enable_mcp_server。\n${list}`,
      group: 'mcpTools',
    })
  }
  /*
   * 待办排在快照最后，便于审计同一 run 的输入顺序；这只是段内顺序，
   * 不产生第二份可写状态。
   */
  if (input.todos?.some((t) => t.status !== 'completed')) {
    const list = todoListText(input.todos)
    notes.push({
      content: `## 当前待办清单（会话内最新一份，以此为准）\n${list}\n\n以上为上一轮保存的进度。本次消息要求继续，或追问其中某项为什么没有完成、为什么停下时，先用 write_todos 提交清单并认领该项，再执行；本次消息与这些项无关时不接续。进度变化时报告，没有变化不重复报告。`,
      group: 'workspaceState',
    })
  }
  if (input.workflows?.length) {
    const list = input.workflows.map(workflowLine).join('\n')
    notes.push({
      content:
        `## 未完成的 workflow（本次运行快照）\n${list}\n\n` +
        '运行中的节点完成后，回执以消息形式送达本会话，不要为等待回执调用 workflow。' +
        '续接时用同一个 workflowId 与该图当前的 checkpointId 调用 workflow：' +
        'approve 进入下一批，revise 让指定的节点在其原有子会话中继续。' +
        '重新派发被中断的节点时写明「已完成则复述最终产出，否则继续执行」，中断之前的产出不在本快照中。',
      group: 'workspaceState',
    })
  }
  return notes
}

/** 各层技能在索引中的小节标题，顺序与 `SCOPE_ORDER` 一致。 */
const SKILL_SCOPE_HEADING: Record<Scope, string> = {
  builtin: '### 内置技能（由云端提供）',
  project: '### 项目技能（本机工作区 .agents/skills/）',
  global: '### 全局技能（本机全局技能目录）',
}

const SUBAGENT_STATUS: Record<SubagentSummary['status'], string> = {
  running: '进行中',
  idle: '空闲',
  awaiting_user: '等待用户回复',
  failed: '上一轮未完成',
}

const WORKFLOW_PHASE: Record<WorkflowPhase, string> = {
  running: '执行中',
  waiting_review: '等待审查',
  awaiting_user: '等待用户回复',
  completed: '已完成',
  failed: '已中断',
}

/** 每张未完成的任务图占一行，其后缩进列出每个 agent 节点的最近状态与是否可续接。 */
function workflowLine(projection: WorkflowProjection): string {
  const head = [
    `- workflowId=${projection.workflowId}`,
    `目标：${oneLine(projection.goal)}`,
    `状态：${WORKFLOW_PHASE[projection.phase]}`,
    ...(projection.checkpointId ? [`当前检查点：${projection.checkpointId}`] : []),
  ].join('｜')
  const nodes = projection.nodes
    .filter((node) => node.kind !== 'checkpoint')
    .map((node) => {
      const result = projection.results[node.id]
      if (!result) return `  - ${node.id}：尚无回执`
      const detail = result.status === 'awaiting_user' ? result.note : result.error
      const reason = detail ? `：${oneLine(detail)}` : ''
      const resumable = result.subagentId ? '，可续接原会话' : ''
      return `  - ${node.id}：${result.status}${reason}${resumable}`
    })
  return [head, ...nodes].join('\n')
}
