import https from 'https';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import moment from 'moment';
import 'moment/locale/zh-cn.js';
import dotenv from 'dotenv';

dotenv.config();

moment.locale('zh-cn');
const BJ_OFFSET = 8;

const CONFIG = {
    // 单次超时支持通过环境变量覆盖；单节点快失败后由 Workflow 切换全新节点/IP 重试
    timeout: parseInt(process.env.SIGN_TIMEOUT_MS || '12000', 10),
    retries: parseInt(process.env.SIGN_RETRIES || '3', 10),
    retryDelays: [1500, 3000, 5000, 8000],
    headers: {
        "Accept": "application/json, text/plain, */*",
        "Accept-Encoding": "gzip, deflate, br",
        "Accept-Language": "zh-CN,zh-Hans;q=0.9",
        "Content-Type": "application/json",
        "Host": "cn-cbu-gateway.ninebot.com",
        "Origin": "https://h5-bj.ninebot.com",
        "Referer": "https://h5-bj.ninebot.com/",
        "from_platform_1": "1",
        "language": "zh",
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 15_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Segway v6 C 609033420",
    }
};

class NineBot {
    constructor(deviceId, authorization, name) {
        this.msg = [];
        this.name = name;
        this.deviceId = deviceId;
        this.headers = {
            ...CONFIG.headers,
            "Authorization": authorization ? authorization.trim() : "",
        };
        this.endpoints = {
            sign: "https://cn-cbu-gateway.ninebot.com/portal/api/user-sign/v2/sign",
            status: "https://cn-cbu-gateway.ninebot.com/portal/api/user-sign/v2/status"
        };
    }

    log(name, value) {
        this.msg.push({ name, value });
        console.log(`[${this.name}] ${name}: ${value}`);
    }

    async makeRequest(method, url, data = null, retries = CONFIG.retries) {
        for (let i = 0; i < retries; i++) {
            try {
                // 每次尝试使用全新 IPv4 短连接，避免复用异常半开连接触发 read ECONNRESET
                const response = await axios({
                    method,
                    url,
                    data,
                    headers: this.headers,
                    timeout: CONFIG.timeout,
                    httpsAgent: new https.Agent({ keepAlive: false, family: 4 })
                });
                return response.data;
            } catch (error) {
                const status = error.response?.status;
                if (status === 401 || status === 403) {
                    throw error;
                }
                const isLastAttempt = i === retries - 1;
                if (isLastAttempt) {
                    throw error;
                }
                const waitTime = CONFIG.retryDelays[i] || (i + 1) * 3000;
                console.log(`[${this.name}] 请求失败 (尝试 ${i + 1}/${retries})，${waitTime}ms 后重试... 错误: ${error.message}`);
                await new Promise(resolve => setTimeout(resolve, waitTime));
            }
        }
    }

    async run(checkOnly = false) {
        try {
            const timestamp = moment().utcOffset(BJ_OFFSET).valueOf();

            // 1. 验证状态
            let statusRes;
            try {
                statusRes = await this.makeRequest("get", `${this.endpoints.status}?t=${timestamp}`);
            } catch (e) {
                const status = e.response?.status;
                const errDetail = e.response ? `HTTP ${status} (${e.response.statusText || 'Error'})` : e.message;
                this.log("验证失败", errDetail);
                return {
                    status: "error",
                    retryable: status !== 401 && status !== 403,
                    summary: `网络/接口失败: ${errDetail}`,
                    logs: this.msg,
                    consecutiveDays: 0
                };
            }

            if (statusRes.code !== 0) {
                const msg = statusRes.msg || `Code ${statusRes.code}`;
                this.log("验证失败", msg);
                const isTokenError = statusRes.code === 401 || statusRes.code === 10001 || /token|登录|认证|auth/i.test(msg);
                const summary = isTokenError ? `Token失效，需重新抓包: ${msg}` : `接口返回异常: ${msg}`;
                return { status: "error", retryable: !isTokenError, summary, logs: this.msg, consecutiveDays: 0 };
            }

            const data = statusRes.data || {};
            const consecutiveDays = data.consecutiveDays || 0;
            // 兼容各种返回类型 (数值 1, 字符串 "1", 布尔 true, isSign 等)
            const completed = data.currentSignStatus == 1 || data.currentSignStatus === true || data.isSign == 1 || data.isSign === true;

            this.log("连续签到", `${consecutiveDays}天`);

            if (completed) {
                this.log("状态", "今日已签到");
                return { status: "skipped", summary: "今日已签", logs: this.msg, consecutiveDays };
            }

            if (checkOnly) {
                this.log("状态", "尚未签到");
                return { status: "waiting", summary: "等待签到", logs: this.msg, consecutiveDays };
            }

            this.log("动作", "执行签到中...");
            const signRes = await this.makeRequest("post", this.endpoints.sign, { deviceId: this.deviceId.trim() });

            const isAlreadySigned = signRes.code === 10002 || signRes.code === 2 || /已签到|已签|重复/i.test(signRes.msg || '');

            if (signRes.code === 0) {
                this.log("结果", "签到成功 🎉");
                return { status: "success", summary: "签到成功", logs: this.msg, consecutiveDays: consecutiveDays + 1 };
            } else if (isAlreadySigned) {
                this.log("结果", "今日已签到 (接口确认)");
                return { status: "skipped", summary: "今日已签", logs: this.msg, consecutiveDays };
            } else {
                const msg = signRes.msg || "签到失败";
                const isTokenError = signRes.code === 401 || signRes.code === 10001 || /token|登录|认证|auth/i.test(msg);
                this.log("结果", `失败: ${msg}`);
                return { status: "error", retryable: !isTokenError, summary: msg, logs: this.msg, consecutiveDays };
            }
        } catch (error) {
            const status = error.response?.status;
            const errInfo = error.response?.data?.msg || error.message;
            this.log("系统异常", errInfo);
            return {
                status: "error",
                retryable: status !== 401 && status !== 403,
                summary: `异常: ${errInfo}`,
                logs: this.msg,
                consecutiveDays: 0
            };
        }
    }
}

async function getPoetry() {
    try {
        const res = await axios.get("https://v1.jinrishici.com/all.json", { timeout: 2000 });
        if (res.data && res.data.content) {
            return {
                content: res.data.content,
                author: res.data.author,
                origin: res.data.origin
            };
        }
    } catch (e) {
        console.error("诗词获取超时或跳过", e.message);
    }
    return { content: "生活原本沉闷，但跑起来就有风。", author: "九号", origin: "致骑士" };
}

async function sendBark(title, body, group = "Ninebot") {
    const key = process.env.BARK_KEY ? process.env.BARK_KEY.trim() : "";
    if (!key) {
        console.log("未配置 BARK_KEY，跳过 Bark 推送。");
        return;
    }

    const baseUrl = process.env.BARK_URL || 'https://api.day.app';
    const encodedTitle = encodeURIComponent(title);
    const encodedBody = encodeURIComponent(body);
    const encodedGroup = encodeURIComponent(process.env.BARK_GROUP || group);

    const url = `${baseUrl.replace(/\/+$/, '')}/${key}/${encodedTitle}/${encodedBody}?group=${encodedGroup}&icon=https://cdn-icons-png.flaticon.com/512/15220/15220391.png`;

    for (let i = 0; i < 2; i++) {
        try {
            await axios.get(url, {
                timeout: 10000,
                httpsAgent: new https.Agent({ keepAlive: false })
            });
            console.log("Bark 推送成功 ✅");
            return;
        } catch (e) {
            if (i === 1) {
                console.error("Bark 推送失败 ❌:", e.message);
            } else {
                console.log(`Bark 推送重试中... 错误: ${e.message}`);
                await new Promise(resolve => setTimeout(resolve, 1500));
            }
        }
    }
}

async function main() {
    let accounts = [];

    if (process.env.NINEBOT_ACCOUNTS) {
        try {
            accounts = JSON.parse(process.env.NINEBOT_ACCOUNTS);
        } catch (e) {
            console.error("NINEBOT_ACCOUNTS JSON解析失败:", e.message);
        }
    } else if (process.env.NINEBOT_DEVICE_ID) {
        accounts.push({
            name: process.env.NINEBOT_NAME || "默认账号",
            deviceId: (process.env.NINEBOT_DEVICE_ID || "").trim(),
            authorization: (process.env.NINEBOT_AUTHORIZATION || "").trim()
        });
    }

    if (!accounts.length) {
        console.error("❌ 未检测到有效的账号配置，请配置环境变量 NINEBOT_ACCOUNTS 或 NINEBOT_DEVICE_ID / NINEBOT_AUTHORIZATION");
        process.exit(1);
    }

    console.log(`\n========================================`);
    console.log(`九号自动签到任务开始 [${moment().utcOffset(BJ_OFFSET).format('YYYY-MM-DD HH:mm:ss')}]`);
    console.log(`检测到 ${accounts.length} 个账号`);
    console.log(`========================================\n`);

    const results = [];
    for (const acc of accounts) {
        const safeAuth = acc.authorization ? acc.authorization.trim() : "";
        const safeId = acc.deviceId ? acc.deviceId.trim() : "";
        const bot = new NineBot(safeId, safeAuth, acc.name);
        const res = await bot.run(false);
        results.push({ name: acc.name, ...res });
    }

    console.log(`\n========================================`);
    console.log(`签到结果汇总:`);
    results.forEach(r => {
        console.log(`  - [${r.name}] 状态: ${r.status} | 摘要: ${r.summary} | 连签: ${r.consecutiveDays}天`);
    });
    console.log(`========================================\n`);

    const nowBj = moment().utcOffset(BJ_OFFSET);
    const bjHour = nowBj.hour();
    const eventName = process.env.GITHUB_EVENT_NAME || '';
    const isManual = eventName === 'workflow_dispatch' || !process.env.GITHUB_ACTIONS;
    // 18:00 及之后属于全天最后一趟保底重试；手动执行时也视为最终判定
    const isFinalAttempt = isManual || bjHour >= 18;

    const forceBark = process.env.FORCE_BARK === 'true';
    const hasFailover = process.env.HAS_FAILOVER === 'true';
    const hasSuccess = results.some(r => r.status === 'success');
    const hasError = results.some(r => r.status === 'error');
    const hasRetryableError = results.some(r => r.status === 'error' && r.retryable !== false);
    const allSkipped = results.every(r => r.status === 'skipped');
    const isAllSuccess = !hasError && results.length > 0 && results.every(r => r.status === 'success' || r.status === 'skipped');
    // 当前节点遇到跨境网络/临时异常且存在后续备用节点时，移交给新节点（全新 IP/线路）重试，不提前误报
    const shouldFailover = hasFailover && hasError && hasRetryableError;

    // 写入当日完成标记与 GitHub Actions 输出，供后续定时轮询跳过重复请求（防止晚高峰偶发超时误报）
    if (isAllSuccess && process.env.SIGN_MARKER_FILE) {
        try {
            const markerPath = process.env.SIGN_MARKER_FILE;
            fs.mkdirSync(path.dirname(markerPath), { recursive: true });
            const summaryLines = [
                `completed_at=${nowBj.format('YYYY-MM-DD HH:mm:ss')} (UTC+8)`,
                ...results.map(r => `- [${r.name}] ${r.summary} | 连签 ${r.consecutiveDays} 天`)
            ];
            fs.writeFileSync(markerPath, summaryLines.join('\n') + '\n', 'utf8');
        } catch (e) {
            console.warn("写入签到完成标记失败（不影响签到结果）:", e.message);
        }
    }

    if (process.env.GITHUB_OUTPUT) {
        try {
            fs.appendFileSync(
                process.env.GITHUB_OUTPUT,
                `all_success=${isAllSuccess}\nneed_failover=${shouldFailover}\n`,
                'utf8'
            );
        } catch (e) {
            console.warn("写入 GITHUB_OUTPUT 失败:", e.message);
        }
    }

    if (shouldFailover) {
        console.warn("\n⚠️ 当前节点遇到网络/接口超时，将自动切换至全新的备用节点（新 IP/线路）重试，暂不触发告警。");
        process.exit(0);
    }

    // 智能推送策略：
    // 1. 如果有新签到成功 (hasSuccess) -> 推送成功通知 🎉
    // 2. 如果有失败异常 (hasError)：
    //    - 最后一趟保底 (isFinalAttempt) 或手动测试 -> 推送终极报警 🚨
    //    - 白天重试窗口 (!isFinalAttempt) -> 静默重试，不打扰用户
    // 3. 如果手动强制推送 (forceBark) -> 强制推送
    // 4. 如果全部是 skipped (今日已签) 且未强制推送 -> 跳过推送，避免每日多次保底轮询时轰炸打扰
    const shouldSendErrorBark = hasError && isFinalAttempt;
    const shouldSendBark = forceBark || hasSuccess || shouldSendErrorBark;

    if (shouldSendBark) {
        const poem = await getPoetry();
        const dateStr = nowBj.format('MM-DD dddd');
        const titleIcon = isAllSuccess ? "🛵" : "🚨";
        const titlePrefix = !isAllSuccess && isFinalAttempt ? "【终极告警】" : "";
        const title = `${titleIcon} ${titlePrefix}九号出行 • ${dateStr}`;

        let body = "";
        if (!isAllSuccess && isFinalAttempt) {
            body += `⚠️ 今日多次重试均未成功，请在 24:00 前尽快检查 Token 或手动签到！\n────────────────\n`;
        }

        results.forEach((r, index) => {
            let statusIcon = "";
            let statusText = "";
            switch (r.status) {
                case 'success': statusIcon = "✅"; statusText = "签到成功"; break;
                case 'skipped': statusIcon = "☕️"; statusText = "今日已签"; break;
                case 'error': statusIcon = "❌"; statusText = "执行失败"; break;
                default: statusIcon = "❓"; statusText = "未知状态";
            }
            body += `\n「 ${r.name} 」 ${statusIcon} - ${statusText}\n`;
            body += `\n${statusText}  |  📅 连签 ${r.consecutiveDays} 天\n`;
            if (r.status === 'error') {
                body += `👉 错误: ${r.summary}\n`;
            }
            if (index < results.length - 1) {
                body += `────────────────\n`;
            }
        });

        body += `\n━━━━━━━━━━━━━━\n\n`;
        body += `❝ ${poem.content} ❞\n`;
        body += `\n                  —— ${poem.author}《${poem.origin}》`;

        await sendBark(title, body);
    } else {
        if (hasError && !isFinalAttempt) {
            console.log(`ℹ️ [北京时间 ${bjHour}点] 部分或全部账号签到失败，但当前处于白天重试窗口（全天 06:17 ~ 18:45 多时段自动重试）。`);
            console.log(`ℹ️ 静默等待下一次保底重试，暂不推送报警打扰。`);
        } else if (allSkipped) {
            console.log("ℹ️ 所有账号今日此前已签到完成，跳过 Bark 推送避免重复打扰。");
        }
    }

    if (hasError) {
        if (isFinalAttempt) {
            console.error("\n❌ [最终保底] 检测到账号签到失败，已触发报警！");
            process.exit(1);
        } else {
            console.warn(`\n⚠️ [非最终尝试] 检测到签到异常，但全天重试尚未结束，以静默状态退出等待后续补签。`);
            process.exit(0);
        }
    } else {
        console.log("\n✅ 全部任务执行完毕！");
        process.exit(0);
    }
}

main().catch(err => {
    console.error("主流程未捕获异常:", err);
    process.exit(1);
});

