/**
 * ishop Web 前端脚本（配合 public/index.html + public/styles.css 使用）。
 *
 * 一、职责
 * 1. 采集用户输入，POST /api/chat_sse，按行解析后端返回的流式事件并增量渲染；
 * 2. 维护对话历史（messageHistory），每次请求把历史回传给后端作为上下文；
 * 3. 渲染工具调用卡片（参数 / 结果 / 错误），支持 JSON 高亮与折叠展开；
 * 4. 请求 GET /api/tools 渲染右侧"可用工具"面板。
 *
 * 二、协议说明（重要）
 * 虽然文件名与接口名都带 "sse"，但 /api/chat_sse 实际响应的是
 * `application/x-ndjson`：每个事件是**一行独立的 JSON**，以 "\n" 结尾，
 * 既不是标准 SSE 的 `data: xxx\n\n` 帧，也没有 event/id/retry 字段。
 * 因此前端按 "\n" 切行 + JSON.parse 解析即可，无需 EventSource（也因此可以用 POST + 请求体）。
 *
 * 事件类型（与 src/web-server.ts 的 StreamEvent 一一对应）：
 * - stream_start      ：流开始，创建空的机器人消息气泡作为流式写入目标；
 * - thinking_update   ：阶段性提示文案（"AI正在分析您的问题..."等），渲染为系统消息；
 * - text_delta        ：正文增量，累积到 accumulatedRawText 并做打字机效果；
 * - tool_call_request ：模型请求调用工具，渲染一行系统提示；
 * - tool_call_result  ：工具执行结果，渲染成可折叠的工具卡片；
 * - final_response_start：最终回复开始（当前与 thinking_update 同样处理）；
 * - error             ：服务端错误，渲染为错误消息；
 * - stream_end        ：流结束，用累积文本整体做一次 Markdown 渲染并回填历史。
 *
 * 三、与 index.html 的元素/类名对应关系
 * - #chat-messages ：聊天消息滚动容器（本文件所有消息节点都追加到这里）；
 * - #user-input    ：多行输入框（Enter 发送、Shift+Enter 换行）；
 * - #send-button   ：发送按钮；
 * - #tools-list    ：右侧工具列表容器。
 * 消息节点的类名约定（styles.css 中已定义对应样式）：
 * - .message.user / .message.bot / .message.system / .message.tool-call
 * - .tool-call-header.collapsible（含 .tool-icon / .status-icon / .collapse-icon 与 .collapsed 状态）
 * - .tool-call-content / .tool-call-input / .tool-call-result
 * - JSON 高亮：.json-key / .json-string / .json-number / .json-boolean / .json-null
 * - 结构化结果：.result-array / .result-object / .result-item / .result-property / .empty-result
 * - 可展开值：.expandable-value（点击切换 .expanded）/ .preview-content
 * - 等待动画：.thinking（含 .dots）
 *
 * 四、状态管理（全部为模块级/局部变量，无框架、无 store）
 * - messageHistory：全局唯一的多轮上下文，元素形如 { role:'user'|'assistant', content }；
 *   ⚠️ 只有纯文本会被保存，工具调用过程不入历史（后端每轮会重建工具消息链路）。
 * - accumulatedRawText（sendMessage 内局部）：本次流式响应的原始 Markdown 累积缓冲；
 * - currentBotMessageContentDiv（sendMessage 内局部）：当前流式写入目标的 DOM 引用；
 * - typingQueue（模块级 Promise 链）：打字机效果串行队列，保证增量片段按到达顺序逐字显示。
 *
 * 五、注意事项 / 历史坑
 * 1. 流式读取必须保留"半行缓冲"：网络分块不会按行对齐，直接把每个 chunk 当完整行解析会
 *    在中文长回复时频繁 JSON.parse 失败（本实现把最后一行留在 buffer 里等下一个 chunk）。
 * 2. text_delta 阶段写入的是**未解析的原始文本**（逐字符 innerHTML 追加），
 *    只有在 stream_end 时才整体用 marked.parse 渲染一次；这样避免边流边解析 Markdown
 *    导致表格/代码块结构被截断而产生闪烁。
 * 3. 打字机效果可能落后于流：stream_end 时通过 `_typingCancelled` 标志中止仍在排队的打字任务，
 *    并用完整文本覆盖 innerHTML，防止"打字机"把已渲染好的内容再次追加（重复文本）。
 * 4. 机器人气泡在 stream_start 时以空字符串入历史，stream_end 时再回填真实内容；
 *    这就是 addMessage 中 `isUser || !content` 这个看似奇怪条件的原因。
 * 5. 本文件不做鉴权与 XSS 沙箱：后端返回的文本经 marked 解析后直接写入 innerHTML，
 *    工具结果同样以 innerHTML 拼接（仅对 & < > 做了 HTML 转义），属于演示级实现。
 */

// ===== 一、DOM 引用（页面加载时一次性获取，index.html 中必须存在对应 id） =====
const chatMessages = document.getElementById('chat-messages'); // 聊天消息显示区域的容器
const userInput = document.getElementById('user-input'); // 用户输入文本框
const sendButton = document.getElementById('send-button'); // 发送按钮
const toolsList = document.getElementById('tools-list'); // 可用工具列表显示区域

// 消息历史记录数组，用于存储对话上下文
let messageHistory = [];

// ===== 二、消息渲染 =====

/**
 * 把聊天容器滚动到底部。
 *
 * 副作用：直接修改 #chat-messages 的 scrollTop。
 * 说明：消息节点在追加后调用；流式打字过程中也会逐字调用，
 * 这里没有节流，属于演示级实现（消息很多时可考虑 requestAnimationFrame 合并）。
 */
function scrollToBottom() {
    chatMessages.scrollTop = chatMessages.scrollHeight; // 将滚动条位置设置为容器可滚动高度
}

/**
 * 向聊天窗口追加一条消息气泡。
 *
 * @param {string} content  消息内容。用户消息会被当作 Markdown 渲染；
 *                          机器人消息直接按原始文本写入（流式阶段逐字追加，结束才整体渲染）。
 * @param {boolean} [isUser=false] true 渲染为 .message.user，false 渲染为 .message.bot。
 * @returns {HTMLDivElement} message-content 节点：调用方（sendMessage）持有它做流式写入。
 *
 * 副作用：
 * - 追加 DOM 节点并滚动到底部；
 * - 可能写入全局 messageHistory（见下方注释）。
 *
 * 历史记录写入条件（`isUser || !content`）看起来反直觉，实为两种互补场景：
 * - 用户消息：内容立即完整，直接入历史；
 * - 机器人消息：stream_start 阶段以空串占位入历史，等 stream_end 再由调用方回填真实内容。
 *   若此处不加 `!content` 判断，流式期间的每个增量都会被记成一条独立历史。
 */
function addMessage(content, isUser = false) {
    // 在控制台记录添加消息的动作和内容，便于调试
    console.log('Adding message:', {
        content: content,
        isUser: isUser
    });

    const messageDiv = document.createElement('div'); // 创建新的消息容器 div
    messageDiv.className = `message ${isUser ? 'user' : 'bot'}`; // 根据消息来源设置CSS类名

    const messageContent = document.createElement('div'); // 创建消息内容显示的 div
    messageContent.className = 'message-content'; // 设置CSS类名
    // 如果是用户消息，使用 formatMessage (Markdown解析) 处理内容；否则直接使用原始内容 (机器人消息的流式内容后续处理)
    messageContent.innerHTML = isUser ? formatMessage(content) : content;

    messageDiv.appendChild(messageContent); // 将消息内容添加到消息容器
    chatMessages.appendChild(messageDiv); // 将消息容器添加到聊天消息显示区域

    // 记录历史消息
    // 用户消息或机器人消息的初始空占位符会被添加到历史记录
    // 机器人消息的完整内容将在 stream_end 事件中更新历史记录
    if (isUser || !content) { 
        messageHistory.push({
            role: isUser ? 'user' : 'assistant', // 'user' 或 'assistant' (机器人)
            content: content // 存储原始文本内容
        });
    }
    
    scrollToBottom(); // 滚动到底部
    return messageContent; // 返回消息内容元素，用于流式更新
}

/**
 * 追加一条"系统消息"（灰色提示条，不是对话内容，不会进入 messageHistory）。
 *
 * 用途：展示 thinking_update / final_response_start / 工具请求提示等阶段性文案，
 * 以及最终的流式错误文案。
 *
 * @param {string} text 提示文本（用 textContent 写入，不做 Markdown 解析，天然防注入）
 * @returns {HTMLDivElement} 已插入的 .message.system 节点
 */
function addSystemMessage(text) {
    const systemDiv = document.createElement('div'); // 创建系统消息容器
    systemDiv.className = 'message system'; // 设置CSS类名
    systemDiv.textContent = text; // 设置文本内容
    chatMessages.appendChild(systemDiv); // 添加到聊天窗口
    scrollToBottom(); // 滚动到底部
    return systemDiv; // 返回系统消息元素
}


/**
 * 追加"AI 思考中..."动画提示条。
 *
 * @returns {HTMLDivElement} .thinking 节点；调用方（sendMessage）需在首个事件到达或请求失败时
 *                           自行 `remove()`，避免与流式内容同时停留在页面上。
 */
function addThinkingIndicator() {
    const thinkingDiv = document.createElement('div'); // 创建提示容器
    thinkingDiv.className = 'thinking'; // 设置CSS类名
    thinkingDiv.innerHTML = 'AI思考中<span class="dots">...</span>'; // 设置提示内容和动画点
    chatMessages.appendChild(thinkingDiv); // 添加到聊天窗口
    scrollToBottom(); // 滚动到底部
    return thinkingDiv; // 返回提示元素，以便后续移除
}

/**
 * 追加一张"工具调用卡片"（标题可点击折叠/展开）。
 *
 * @param {Object} toolCall 工具调用数据，来自后端 tool_call_result 事件的 data：
 * @param {string} toolCall.name   工具名
 * @param {Object|string} [toolCall.args] 工具参数（可能是对象，也可能是 JSON 字符串，调用方已尝试解析）
 * @param {string} [toolCall.result] 成功时的格式化结果文本
 * @param {string} [toolCall.error]  失败时的错误文案（存在即视为失败）
 * @returns {HTMLDivElement} 已插入的 .message.tool-call 节点
 *
 * 渲染结构（与 styles.css 对应）：
 *   .message.tool-call
 *     ├─ .tool-call-header.collapsible[.collapsed]   ← 点击切换折叠
 *     │    .tool-icon / .status-icon(✅|❌) / .collapse-icon(▶|▼)
 *     └─ .tool-call-content（默认 display:none）
 *          ├─ .tool-call-input  → 参数（formatJSON 高亮）
 *          └─ .tool-call-result → 结果（结构化渲染）或错误（.error 红色）
 *
 * 注意：折叠状态的"双份记录"是历史实现遗留——同时用 `display` 内联样式与
 * `.collapsed` 类表达折叠，二者必须一起切换，否则图标与实际显隐会不同步。
 */
function addToolCallMessage(toolCall) {
    const toolDiv = document.createElement('div'); // 创建工具调用消息的整体容器
    toolDiv.className = 'message tool-call'; // 设置CSS类名

    // 创建可折叠的标题部分
    const toolHeader = document.createElement('div');
    toolHeader.className = 'tool-call-header collapsible'; // 设置CSS类名，collapsible用于标识可折叠

    // 根据工具调用结果添加成功 (✅) 或失败 (❌) 的状态图标
    const statusIcon = toolCall.error ? '❌' : '✅';
    toolHeader.innerHTML = `<span class="tool-icon">🔧</span> <b>工具调用:</b> ${toolCall.name} <span class="status-icon">${statusIcon}</span> <span class="collapse-icon">▶</span>`; // 设置标题内容，包括工具图标、名称、状态图标和折叠指示图标

    // 创建内容容器 (默认隐藏，实现折叠效果)
    const toolContent = document.createElement('div');
    toolContent.className = 'tool-call-content';
    toolContent.style.display = 'none'; // 默认折叠，不显示内容

    // 添加参数信息部分
    const toolInput = document.createElement('div');
    toolInput.className = 'tool-call-input';
    if (toolCall.args) { // 如果有参数
        toolInput.innerHTML = `<b>参数:</b> <pre>${formatJSON(toolCall.args)}</pre>`; // 使用 formatJSON 美化参数显示
    } else { // 如果无参数
        toolInput.innerHTML = `<b>参数:</b> <pre>{}</pre>`;
    }
    toolContent.appendChild(toolInput); // 将参数信息添加到内容容器

    // 添加结果信息部分
    const toolResult = document.createElement('div');
    toolResult.className = 'tool-call-result';

    if (toolCall.error) { // 如果工具调用出错
        toolResult.innerHTML = `<b>错误:</b> <span class="error">${toolCall.error}</span>`; // 显示错误信息
    } else { // 如果工具调用成功
        // 尝试解析并格式化结果
        try {
            let formattedResult = '';
            const result = toolCall.result; // 获取原始结果

            // 结果有两种形态，需分别处理：
            // a) MCP 标准形态 { content: [{type:'text', text:'<json 字符串>'}] }
            //    → 取第一条 text 再 JSON.parse，用结构化视图渲染（更友好）；
            // b) 已经是普通对象/字符串（后端已 formatToolResult 过）
            //    → 直接走 JSON 高亮。
            // 之所以还能看到 a)，是因为 /api/call-tool 原样返回 MCP 结果，
            // 而 tool_call_result 事件里带的是后端的格式化文本或对象。
            // 检查结果中是否有 content 字段且为数组 (特定格式，例如包含文本和其他类型)
            if (result && result.content && Array.isArray(result.content)) {
                // 提取类型为 'text' 的内容项
                const textItems = result.content
                    .filter(item => item.type === 'text')
                    .map(item => item.text);

                if (textItems.length > 0) { // 如果提取到文本内容
                    try {
                        // 尝试将第一个文本项解析为JSON
                        const parsedData = JSON.parse(textItems[0]);
                        formattedResult = formatParsedResult(parsedData); // 使用 formatParsedResult 进行结构化显示
                    } catch (e) {
                        // 如果不是有效的JSON，直接将所有文本项用换行连接显示
                        formattedResult = textItems.join('<br>');
                    }
                } else {
                    // 如果没有 'text' 类型的 content，则将整个 result 对象格式化为JSON显示
                    formattedResult = formatJSON(result);
                }
            } else {
                // 如果结果不是上述特定格式，则将整个 result 对象格式化为JSON显示
                formattedResult = formatJSON(result);
            }

            toolResult.innerHTML = `<b>结果:</b> <div class="formatted-result">${formattedResult}</div>`; // 显示格式化后的结果
        } catch (e) {
            // 如果在格式化过程中发生任何错误，则将原始结果（或空对象）格式化为JSON显示，作为回退
            toolResult.innerHTML = `<b>结果:</b> <pre>${formatJSON(toolCall.result || {})}</pre>`;
        }
    }
    toolContent.appendChild(toolResult); // 将结果信息添加到内容容器

    toolDiv.appendChild(toolHeader); // 将标题添加到工具调用消息容器
    toolDiv.appendChild(toolContent); // 将内容添加到工具调用消息容器
    chatMessages.appendChild(toolDiv); // 将整个工具调用消息添加到聊天窗口

    // 折叠/展开交互：以内容容器的 display 作为唯一"状态源"判断方向，
    // 同时同步 .collapsed 类与箭头图标，保证样式（如 header 背景）与显隐一致。
    // 使用内联 display 而非仅靠类名，是因为 styles.css 中 .tool-call-content 默认可见，
    // 仅切换类名无法覆盖其初始展开状态。
    toolHeader.addEventListener('click', () => {
        toolHeader.classList.toggle('collapsed'); // 切换 'collapsed' 类名
        const icon = toolHeader.querySelector('.collapse-icon'); // 获取折叠指示图标
        if (toolContent.style.display === 'none') { // 如果当前是折叠状态
            toolContent.style.display = 'block'; // 展开内容
            icon.textContent = '▼'; // 更新图标为向下箭头
        } else { // 如果当前是展开状态
            toolContent.style.display = 'none'; // 折叠内容
            icon.textContent = '▶'; // 更新图标为向右箭头
        }
    });

    // 默认添加折叠状态的类名
    toolHeader.classList.add('collapsed');

    scrollToBottom(); // 滚动到底部
    return toolDiv; // 返回工具调用消息元素
}

/**
 * 把任意值序列化成带语法高亮的 HTML 片段（用于 <pre> 内部）。
 *
 * @param {*} obj 待展示的数据（对象/数组/原始值均可）
 * @returns {string} 可直接塞进 innerHTML 的 HTML 字符串
 *
 * 处理顺序很关键，顺序颠倒会破坏输出：
 * 1. 先 JSON.stringify 缩进美化；
 * 2. **先做 HTML 转义**（& < >），否则后续插入的 <span> 里的 "<" 也会被转义；
 * 3. 再用正则给字符串/键名/数字/布尔/null 包裹带类名的 span；
 * 4. 最后把 "\n" 换成 <br>、把两空格换成 &nbsp;，以在 HTML 中保留缩进。
 *
 * 注意：该函数不做递归，遇到 undefined 时 JSON.stringify 返回 undefined，
 * 直接调用 .replace 会抛错，因此调用方都包在 try/catch 或保证入参可序列化。
 */
function formatJSON(obj) {
    // 先将对象转为格式化的JSON字符串 (null, 2 表示使用null作为替换函数，2个空格作为缩进)
    return JSON.stringify(obj, null, 2)
        .replace(/&/g, '&amp;') // HTML转义：& -> &amp;
        .replace(/</g, '&lt;')  // HTML转义：< -> &lt;
        .replace(/>/g, '&gt;')  // HTML转义：> -> &gt;
        // 使用正则表达式匹配JSON中的不同部分 (字符串、数字、布尔值、null、键名) 并添加span标签和对应的CSS类以实现高亮
        .replace(/("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g, function (match) {
            let cls = 'json-number'; // 默认为数字的CSS类
            if (/^"/.test(match)) { // 如果匹配项以双引号开头，则为字符串或键名
                if (/:$/.test(match)) { // 如果以冒号结尾，则为键名
                    cls = 'json-key';
                    match = match.replace(/:$/, ''); // 移除末尾的冒号，因为它不属于键名本身
                } else { // 否则为字符串值
                    cls = 'json-string';
                }
            } else if (/true|false/.test(match)) { // 如果是布尔值
                cls = 'json-boolean';
            } else if (/null/.test(match)) { // 如果是null
                cls = 'json-null';
            }
            return '<span class="' + cls + '">' + match + '</span>'; // 返回带span标签的匹配项
        })
        .replace(/\n/g, '<br>') // 将换行符替换为<br>标签
        .replace(/\s{2}/g, '&nbsp;&nbsp;'); // 将两个空格替换为两个&nbsp;以保留缩进
}

/**
 * 把已解析的工具结果（对象/数组）渲染成"人类可读"的结构化视图。
 *
 * @param {*} data 已 JSON.parse 的数据
 * @returns {string} HTML 字符串
 *
 * 设计取舍：
 * - 数组 → .result-array，每项编号（从 1 开始）便于用户说"第 2 个"；
 * - 对象 → .result-object，逐属性 <strong>key</strong>: value；
 * - 原始值 → 直接 String；
 * - 空数组/空对象单独给 .empty-result 提示，避免出现空白区域。
 * 嵌套对象/数组交给 formatPropertyValue 决定"内联直显"还是"可展开"。
 */
function formatParsedResult(data) {
    // 处理数组类型的数据
    if (Array.isArray(data)) {
        if (data.length === 0) return '<div class="empty-result">[]</div>'; // 空数组的显示

        // 将数组的每个元素映射为一个HTML结构
        return `<div class="result-array">
            ${data.map((item, index) => `
                <div class="result-item">
                    <div class="result-item-header">${index + 1}</div> 
                    <div class="result-item-content">
                        ${typeof item === 'object' && item !== null // 如果数组元素是对象
                ? Object.entries(item).map(([key, value]) => `
                                <div class="result-property">
                                    <strong>${key}:</strong> 
                                    ${formatPropertyValue(value)} 
                                </div>`).join('') // 递归格式化对象的每个属性
                : item} 
                    </div>
                </div>
            `).join('')}
        </div>`;
    }
    // 处理对象类型的数据
    else if (typeof data === 'object' && data !== null) {
        const entries = Object.entries(data); // 获取对象的键值对数组
        if (entries.length === 0) return '<div class="empty-result">{}</div>'; // 空对象的显示

        // 将对象的每个属性映射为一个HTML结构
        return `<div class="result-object">
            ${entries.map(([key, value]) => `
                <div class="result-property">
                    <strong>${key}:</strong> 
                    ${formatPropertyValue(value)} 
                </div>
            `).join('')}
        </div>`;
    }
    // 处理原始值 (字符串、数字、布尔等)
    else {
        return String(data); // 直接转为字符串显示
    }
}

/**
 * 渲染单个属性值；对象/数组按"规模"决定内联直显还是可展开。
 *
 * @param {*} value 属性值
 * @returns {string} HTML 字符串（原始值走 String，必要时由上层再转义）
 *
 * 阈值策略（纯体验优化，不影响语义）：
 * - 数组长度 ≤ 3 且元素全是原始值 → 直接 "[a, b, c]"；
 * - 对象属性数 ≤ 2 且值全是原始值 → 直接 "{k: v}"；
 * - 超出阈值 → 输出摘要 + .preview-content，点击 .expandable-value 切换 .expanded 才显示全文。
 *   摘要写法刻意保持可读（"[数组: N项]" / "{对象: N个属性}"），避免长结果把卡片撑爆。
 * 注意：这里用的是内联 onclick（而非 addEventListener），因为节点是字符串拼接生成的；
 *       CSP 若禁止内联脚本需要改为事件委托。
 */
function formatPropertyValue(value) {
    if (typeof value === 'object' && value !== null) { // 如果值是对象或数组
        if (Array.isArray(value)) { // 如果是数组
            if (value.length === 0) return '[]'; // 空数组
            // 如果数组较短且元素都是简单类型，直接显示内容
            if (value.length <= 3 && value.every(v => typeof v !== 'object')) {
                return `[${value.join(', ')}]`;
            }
            // 否则，显示为可展开的摘要，点击后显示完整JSON
            return `<span class="expandable-value" onclick="this.classList.toggle('expanded')">
                [数组: ${value.length}项] <span class="preview-content">${formatJSON(value)}</span>
            </span>`;
        } else { // 如果是对象
            const keys = Object.keys(value);
            if (keys.length === 0) return '{}'; // 空对象
            // 如果对象属性较少且值都是简单类型，直接显示内容
            if (keys.length <= 2 && keys.every(k => typeof value[k] !== 'object')) {
                return `{${keys.map(k => `${k}: ${value[k]}`).join(', ')}}`;
            }
            // 否则，显示为可展开的摘要，点击后显示完整JSON
            return `<span class="expandable-value" onclick="this.classList.toggle('expanded')">
                {对象: ${keys.length}个属性} <span class="preview-content">${formatJSON(value)}</span>
            </span>`;
        }
    }
    return String(value); // 如果是原始值，直接转为字符串
}

/**
 * Markdown → HTML（依赖 index.html 里从 CDN 引入的全局 `marked`）。
 *
 * @param {string} text 原始 Markdown 文本
 * @returns {string} HTML 字符串
 *
 * 注意事项：
 * - 仅在两个时机调用：用户消息渲染时、stream_end 时对累积文本整体渲染；
 *   流式过程中不解析，避免不完整的 Markdown 结构（```、表格）反复重排；
 * - marked 不做 HTML 净化，若模型输出含恶意 HTML 会被直接插入页面（演示级取舍）。
 */
function formatMessage(text) {
    console.log('Formatting message:', text); // 控制台记录，便于调试
    // 使用 Marked.js 库的 marked.parse() 方法将Markdown解析为HTML
    return marked.parse(text); 
}

// ===== 三、工具列表面板 =====

/**
 * 从 GET /api/tools 拉取工具定义并渲染右侧面板。
 *
 * 数据形态（后端由 MCP tools/list 转换而来）：
 * `{ tools: [{ type:'function', function:{ name, description, parameters } }] }`
 *
 * 渲染规则：
 * - name → .tool-name，description（缺省"无描述"）→ .tool-description；
 * - parameters.properties → .tool-params，逐参数展示 "参数名: 描述"；
 * - 数组型参数若 items 也是对象，额外用 .nested-params 展示 `父.子` 形式的字段说明
 *   （例如 purchase 的 items[].skuId）。
 *
 * 异常处理：
 * - 网络/解析失败 → 控制台记录并在面板显示"加载工具失败"（.loading.error）；
 * - 后端 503（MCP 未连接）时 data.tools 不存在，同样走"没有可用的工具"分支。
 *
 * 副作用：整体重写 #tools-list 的 innerHTML（页面加载时调用一次，无刷新机制）。
 */
async function loadTools() {
    try {
        const response = await fetch('/api/tools'); // 发起GET请求到 /api/tools
        const data = await response.json(); // 解析响应体为JSON

        toolsList.innerHTML = ''; // 清空工具列表区域的现有内容 (例如 "加载中..." 提示)

        // 检查响应数据中是否有工具列表且列表不为空
        if (data.tools && data.tools.length > 0) {
            // 遍历工具列表
            data.tools.forEach(tool => {
                // 从工具定义中提取名称、描述和参数信息
                const tName = tool.function.name;
                const tDescription = tool.function.description || '无描述';
                const tParameters = tool.function.parameters;

                const toolDiv = document.createElement('div'); // 创建单个工具的容器
                toolDiv.className = 'tool-item';

                const toolName = document.createElement('div'); // 工具名称元素
                toolName.className = 'tool-name';
                toolName.textContent = tName;

                const toolDescription = document.createElement('div'); // 工具描述元素
                toolDescription.className = 'tool-description';
                toolDescription.textContent = tDescription;

                toolDiv.appendChild(toolName);
                toolDiv.appendChild(toolDescription);

                // 如果工具定义了参数 (tParameters.properties 存在)
                if (tParameters && tParameters.properties) {
                    const paramsDiv = document.createElement('div'); // 参数信息容器
                    paramsDiv.className = 'tool-params';

                    // 遍历参数属性
                    Object.entries(tParameters.properties).forEach(([paramName, paramInfo]) => {
                        const paramDiv = document.createElement('div'); // 单个参数的容器

                        // 显示基本参数描述
                        if (paramInfo.description) {
                            paramDiv.innerHTML = `<span class="param-name">${paramName}</span>: ${paramInfo.description}`;
                            paramsDiv.appendChild(paramDiv);
                        }

                        // 特殊处理数组类型的参数，如果其items也定义了properties (表示数组元素是对象)
                        if (paramInfo.type === 'array' && paramInfo.items && paramInfo.items.properties) {
                            const nestedParamsDiv = document.createElement('div'); // 嵌套参数容器
                            nestedParamsDiv.className = 'nested-params';

                            // 遍历数组元素对象的属性
                            Object.entries(paramInfo.items.properties).forEach(([nestedName, nestedInfo]) => {
                                const nestedParamDiv = document.createElement('div');
                                nestedParamDiv.className = 'nested-param';
                                nestedParamDiv.innerHTML = `<span class="param-name">${paramName}.${nestedName}</span>: ${nestedInfo.description || nestedName}`; // 显示嵌套参数名和描述
                                nestedParamsDiv.appendChild(nestedParamDiv);
                            });
                            paramsDiv.appendChild(nestedParamsDiv); // 将嵌套参数添加到主参数容器
                        }
                    });
                    toolDiv.appendChild(paramsDiv); // 将参数信息添加到工具项
                }
                toolsList.appendChild(toolDiv); // 将工具项添加到工具列表显示区域
            });
        } else {
            toolsList.innerHTML = '<div class="loading">没有可用的工具</div>'; // 如果没有工具，显示提示
        }
    } catch (error) {
        console.error('加载工具失败:', error); // 控制台记录错误
        toolsList.innerHTML = '<div class="loading error">加载工具失败</div>'; // 显示加载失败提示
    }
}


// ===== 四、发送消息与流式响应处理 =====

/**
 * 发送一条用户消息，并消费 /api/chat_sse 的 NDJSON 流式响应。
 *
 * @param {string} message 已 trim 的用户输入（由 handleSend 保证非空）
 * @returns {Promise<void>} 流处理结束后 resolve；错误在内部捕获，不向外抛。
 *
 * 执行流程：
 * 1. 立即上屏用户消息并清空输入框（先反馈，再发网络请求）；
 * 2. 显示 .thinking 等待动画；
 * 3. POST /api/chat_sse，body = { message, history: messageHistory.slice(0, -1) }；
 *    —— 注意 slice(0, -1)：addMessage 已把当前这条用户消息 push 进历史，
 *       这里必须剔除它，否则后端会收到"历史里有一条 + message 参数里又一条"的重复用户消息；
 * 4. 非 2xx：解析错误体（可能不是 JSON，故 .catch 兜底），提示后返回；
 * 5. 2xx：拿到 ReadableStream reader，按行切分并逐行 JSON.parse → handleStreamEvent；
 * 6. 任何异常：移除等待动画并追加错误气泡。
 *
 * 局部状态（相对于一次请求的"流式上下文"）：
 * - thinkingIndicator：等待动画节点，首个 stream_start 时移除；
 * - currentBotMessageContentDiv：当前流式写入的 .message-content 节点；
 *   后续所有 text_delta 都写到它里面，stream_end 时整体重渲染并置空；
 * - accumulatedRawText：原始 Markdown 累积缓冲，避免"增量文本 + 增量解析"导致结构错乱。
 *
 * 关于半行缓冲：fetch 的 chunk 与行边界无关，可能出现 `{"type":"text_de` 这种截断，
 * 因此必须把最后一段留在 buffer，等下一个 chunk 拼接完整后再解析；
 * 流结束时（done）再把 buffer 里剩下的最后一行补处理一次。
 *
 * 内部函数 handleStreamEvent 定义在函数体内（提升可见），
 * 以便直接闭包读取/修改上面三个局部状态。
 */
async function sendMessage(message) {
    let thinkingIndicator = null; // "AI思考中"提示元素的引用
    let currentBotMessageContentDiv = null; // 当前机器人消息内容div的引用，用于流式更新
    let accumulatedRawText = ""; // 用于累积机器人回复的原始文本 (在Markdown解析前)

    try {
        // 1. 显示用户发送的消息
        addMessage(message, true);
        userInput.value = ''; // 发送后清空输入框

        // 2. 显示"AI思考中"指示器
        thinkingIndicator = addThinkingIndicator();

        // 3. 发送请求到后端 /api/chat_sse
        const response = await fetch('/api/chat_sse', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                message, // 当前用户消息
                // 发送除当前用户消息外的历史记录作为上下文：
                // addMessage(message, true) 已把它 push 到 messageHistory 末尾，
                // 若不剔除，后端会同时从 history 与 message 各收到一次，模型看到重复提问。
                history: messageHistory.slice(0, -1)
            })
        });

        // 检查HTTP响应状态
        if (!response.ok) {
            // 尝试解析错误响应体，如果失败则使用状态文本
            const errorData = await response.json().catch(() => ({ error: `HTTP error! status: ${response.status}` }));
            addMessage(`请求出错: ${errorData.error || response.statusText || '未知错误'}`); // 显示错误消息
            if (thinkingIndicator) thinkingIndicator.remove(); // 移除思考中提示
            return; // 提前退出
        }
        
        // 4. 处理流式响应（NDJSON：一行一个事件）
        const reader = response.body.getReader(); // 获取响应体的 ReadableStream 读取器
        const decoder = new TextDecoder(); // 用于将 Uint8Array 解码为字符串
        let buffer = ''; // 用于暂存未完整接收的行数据（半行缓冲）

        // 循环读取流数据
        while (true) {
            const { done, value } = await reader.read(); // 读取一块数据
            if (done) { // 如果流结束
                // 正常情况下列表最后一行不带 "\n"，会被上面的 split/pop 留在 buffer 中；
                // 这里做最后一次"冲刷"，否则最后一条事件（通常是 stream_end）会丢失。
                // 注意：此处未做 try/catch，若残留内容不是合法 JSON 会进入外层 catch。
                if (buffer.trim()) { // 处理缓冲区中可能剩余的最后一行数据
                    handleStreamEvent(JSON.parse(buffer.trim()));
                }
                break; // 退出循环
            }

            buffer += decoder.decode(value, { stream: true }); // 解码数据块并追加到缓冲区
            const lines = buffer.split('\n'); // 按换行符分割数据，每行是一个独立的 JSON 事件
            buffer = lines.pop(); // 最后一行可能不完整，放回缓冲区等待下次读取

            // 处理每一行完整的事件数据
            for (const line of lines) {
                if (line.trim() === '') continue; // 跳过空行（后端每个事件都以 \n 结尾，会切出空串）
                try {
                    const eventData = JSON.parse(line.trim()); // 解析JSON格式的事件数据
                    handleStreamEvent(eventData); // 调用事件处理函数
                } catch (e) {
                    // 单行解析失败只记录并跳过：一条脏数据不应中断整条回复的渲染
                    console.error('Error parsing stream line:', e, 'Line:', line); // 解析失败则记录错误
                }
            }
        }

    } catch (error) { // 捕获fetch或流处理过程中的其他错误
        console.error('发送消息出错:', error);
        if (thinkingIndicator) thinkingIndicator.remove(); // 移除思考中提示
        addMessage(`发送消息出错: ${error.message}`); // 显示错误消息
    }

    // 事件分发：switch 的 case 顺序即后端事件顺序的"镜像"，
    // 但实现上不依赖顺序（除 stream_start 必须先于 text_delta、stream_end 最后）；
    // 若 stream_start 缺失，text_delta 会被判空跳过，不会报错。
    function handleStreamEvent(eventData) {
        switch (eventData.type) {
            case 'stream_start': // AI开始回复流
                if (thinkingIndicator) thinkingIndicator.remove(); // 移除"思考中"提示
                // 添加一个空的机器人消息div，用于后续填充流式内容
                // （content 为空串 ⇒ addMessage 会插入一条 content:"" 的 assistant 历史占位）
                currentBotMessageContentDiv = addMessage("", false);
                if (currentBotMessageContentDiv) {
                    // 初始化一个取消标志，用于在stream_end时停止打字机效果
                    // 该属性挂在 DOM 节点上（非标准字段），只在本次请求范围内有效。
                    currentBotMessageContentDiv._typingCancelled = false; 
                }
                break;
            case 'text_delta': // 收到文本增量
                if (currentBotMessageContentDiv && eventData.content) {
                    accumulatedRawText += eventData.content; // 累积原始文本
                    // 调用打字机效果函数，将增量文本逐字添加到消息div
                    // ⚠️ 这里是"原始文本逐字追加"，不做 Markdown 解析：
                    //    只有 stream_end 才会用 accumulatedRawText 整体重渲染一次。
                    typeCharacterByCharacter(currentBotMessageContentDiv, eventData.content);
                    scrollToBottom(); // 确保新内容可见
                }
                break;
            case 'tool_call_request': // AI请求调用工具
                addSystemMessage(`AI 正在尝试使用工具: ${eventData.data.name}`); // 显示系统提示
                break;
            case 'tool_call_result': // 工具调用完成，收到结果
                let args = eventData.data.args;
                // 工具参数可能是字符串形式的JSON，尝试解析
                if (typeof args === 'string') {
                    try {
                        args = JSON.parse(args || '{}'); // 如果为空字符串则解析为{}
                    } catch (e) {
                        // 解析失败也继续渲染：把原始字符串交给 formatJSON 展示，避免整张卡片缺失
                        console.warn("Could not parse tool args string for display:", args);
                    }
                }
                // 调用 addToolCallMessage 显示工具调用的详细信息
                // 展开 data 并覆盖 args，保证 addToolCallMessage 拿到的参数已尽力解析
                addToolCallMessage({ ...eventData.data, args: args });
                break;
            case 'thinking_update': // AI思考状态更新 (例如中间思考过程的文本)
            case 'final_response_start': // 最终回复开始 (目前和thinking_update处理方式相同)
                addSystemMessage(eventData.content); // 显示系统消息
                break;
            case 'stream_end': // AI回复流结束
                if (currentBotMessageContentDiv) {
                    // 设置取消标志为true，通知所有进行中的打字机效果停止。
                    // 必须"先置标志再改 innerHTML"：打字机队列是异步的，
                    // 若先渲染，仍在队列里的字符会继续追加到已渲染的 HTML 之后，造成内容重复。
                    currentBotMessageContentDiv._typingCancelled = true;

                    // 使用Marked.js将累积的完整原始文本解析为HTML，并更新机器人消息div的内容
                    // 这是"一次性权威渲染"：覆盖掉打字机逐字拼接的原始文本，保证 Markdown 结构完整
                    currentBotMessageContentDiv.innerHTML = formatMessage(accumulatedRawText);
                    
                    // 更新消息历史记录中对应的机器人消息条目 (之前是空占位符)
                    // 用 "role==='assistant' && content===''" 定位本次占位，
                    // 而不是直接用最后一条：工具卡片/系统消息不写历史，但错误气泡会，
                    // 因此靠内容为空串做二次确认更稳妥。
                    if (messageHistory.length > 0) {
                        const lastMsg = messageHistory[messageHistory.length - 1];
                        // 确保更新的是最后一条由stream_start创建的助手消息
                        if (lastMsg.role === 'assistant' && lastMsg.content === "") {
                            lastMsg.content = accumulatedRawText; // 用完整的原始文本更新
                        }
                    }
                }
                accumulatedRawText = ""; // 重置累积文本，为下一条消息做准备
                currentBotMessageContentDiv = null; // 重置当前机器人消息div的引用
                break;
            case 'error': // 收到服务器错误事件
                // 注意：错误以机器人气泡展示（会进历史），而不是系统消息
                addMessage(`服务器错误: ${eventData.message}`); // 显示错误消息
                if (thinkingIndicator) thinkingIndicator.remove(); // 移除思考中提示
                break;
            default: // 未知类型的事件
                // 向前兼容：后端新增事件类型时前端不崩，仅告警
                console.warn('Unknown stream event type:', eventData.type);
        }
    }
}


// ===== 五、打字机效果 =====
// 打字机效果的Promise队列，确保字符按顺序、逐个显示。
// 为什么用 Promise 链而不是直接循环：text_delta 会在毫秒级连续到达，
// 若每个增量都各自 setTimeout 并立即写入，字符会出现乱序/交织；
// 串成一条链后，后一个任务必须等前一个任务全部打完才开始，顺序天然正确。
let typingQueue = Promise.resolve();

/**
 * 把一段文本以"逐字"方式写入指定元素（纯展示效果）。
 *
 * @param {HTMLElement} element 目标元素（通常是 .message-content）
 * @param {string} textChunk 本次要显示的文本片段
 * @param {number} [speed=10] 每字符延迟（毫秒）
 * @returns {void} 立即返回，实际写入在 typingQueue 上异步串行执行
 *
 * 取消机制：任务开始时与每个字符前都检查 `element._typingCancelled`，
 * 由 stream_end 置位。这样既能跳过还没开始的任务，也能中断正在打的长文本块。
 * （否则 2000 字的长回复会在流结束后继续"打字"数十秒。）
 *
 * 副作用：
 * - 直接 `innerHTML +=`，因此写入的是**未转义的原始文本**；
 *   LLM 若输出 HTML 标签会被浏览器解析，仅适合演示环境；
 * - 每字符调用一次 scrollToBottom，长文本时会有较多布局计算。
 */
function typeCharacterByCharacter(element, textChunk, speed = 10) {
    const elementForThisTask = element; // 捕获当前任务对应的元素实例，避免闭包问题

    // 将新的打字任务添加到Promise队列末尾
    typingQueue = typingQueue.then(async () => {
        // 关键检查：如果此元素的打字任务已被取消 (例如stream_end已发生)，则中止
        if (elementForThisTask._typingCancelled) {
            return;
        }

        // 逐个字符追加到元素
        for (let i = 0; i < textChunk.length; i++) {
            // 在循环内部再次检查取消标志，以便在处理长文本块中途也能中止
            if (elementForThisTask._typingCancelled) {
                return;
            }
            elementForThisTask.innerHTML += textChunk.charAt(i); // 追加原始字符 (未Markdown解析)
            scrollToBottom(); // 滚动到底部
            await new Promise(resolve => setTimeout(resolve, speed)); // 等待指定时间，模拟打字延迟
        }
    }).catch(err => {
        // 捕获队列中单个任务的错误，防止整个Promise链断裂
        console.error("Error in typing animation promise chain:", err);
    });
}


// ===== 六、事件绑定与初始化 =====

/**
 * 发送按钮 / Enter 键的统一入口。
 *
 * 职责边界：只做"取值 + 非空校验 + 调用 sendMessage"，
 * 清空输入框由 sendMessage 在消息上屏后完成（见其内部注释），
 * 这样即使请求立刻失败，用户也能看到自己刚发的内容。
 * 注意：当前未做"请求进行中"的并发保护，连点会并发多条流。
 */
function handleSend() {
    const message = userInput.value.trim(); // 获取用户输入的文本并去除首尾空格
    if (message) { // 如果消息不为空
        // userInput.value = ''; // 清空输入框的操作移至 sendMessage 内部，在用户消息添加到UI后执行
        sendMessage(message); // 调用 sendMessage 发送消息
    }
}

// 绑定事件监听器（脚本在 index.html 中位于 body 末尾，元素已就绪，无需 DOMContentLoaded）
sendButton.addEventListener('click', handleSend); // 发送按钮的点击事件

userInput.addEventListener('keydown', (e) => { // 用户输入框的键盘按下事件
    // Enter 发送 / Shift+Enter 换行：这是聊天输入框的通用交互约定
    if (e.key === 'Enter' && !e.shiftKey) { // 如果按下的是Enter键且没有同时按Shift键
        e.preventDefault(); // 阻止Enter键的默认行为 (例如换行)
        handleSend(); // 调用发送处理函数
    }
});

// 页面加载完成后，自动加载可用工具列表
// （无重试机制：若此时 MCP 尚未连上，面板会停在"没有可用的工具"，需刷新页面）
loadTools();