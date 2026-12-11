import https from 'https';
import { NextResponse } from 'next/server';
import axios from 'axios';
import moment from 'moment';
import 'moment/locale/zh-cn';

// 设置中文时间
// 设置中文时间，并强制 UTC+8
moment.locale('zh-cn');
const BJ_OFFSET = 8;

// === Vercel Serverless 配置 (核心优化：防止 10s 超时被强杀) ===
export const maxDuration = 60; // 允许执行最长 60 秒
export const dynamic = 'force-dynamic';

// === 核心配置 (完全还原稳定版 Headers，切勿删除任何字段) ===
const CONFIG = {
    timeout: 10000,
    headers: {
        "Accept": "application/json, text/plain, */*",
        "Accept-Encoding": "gzip, deflate, br",
        "Accept-Language": "zh-CN,zh-Hans;q=0.9",
        "Content-Type": "application/json",
        "Host": "cn-cbu-gateway.ninebot.com",
        "Origin": "https://h5-bj.ninebot.com",
        "Referer": "https://h5-bj.ninebot.com/",
        "from_platform_1": "1", // 关键字段，缺少可能导致 401
        "language": "zh",
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 15_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Segway v6 C 609033420",
    }
};

class NineBot {
    constructor(deviceId, authorization, name) {
        this.msg = [];
        this.name = name;
        this.deviceId = deviceId;
        // 核心：严格合并 Headers，保留 trim 防止回车符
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

    async makeRequest(method, url, data = null, retries = 3) {
        for (let i = 0; i < retries; i++) {
            try {
                const response = await axios({
                    method,
                    url,
                    data,
                    headers: this.headers, // 必须使用包含完整字段的 headers
                    timeout: CONFIG.timeout,
                    httpsAgent: new https.Agent({ keepAlive: false })
                });
                return response.data;
            } catch (error) {
                const status = error.response?.status;
                // 若明确是 401/403 等鉴权问题，重试无意义，直接抛出
                if (status === 401 || status === 403) {
                    throw error;
                }

                const isLastAttempt = i === retries - 1;
                if (isLastAttempt) {
                    throw error;
                }
                const waitTime = (i + 1) * 1500; // 阶梯退避重试 (1.5s, 3s)
                console.log(`[${this.name}] 请求失败 (尝试 ${i + 1}/${retries})，${waitTime}ms 后重试... 错误: ${error.message}`);
                
                await new Promise(resolve => setTimeout(resolve, waitTime));
            }
        }
    }

    // checkOnly=true 时只查不签
    async run(checkOnly = false) {
        try {
            const timestamp = moment().utcOffset(BJ_OFFSET).valueOf();

            // --- 1. 验证状态 ---
            let statusRes;
            try {
                statusRes = await this.makeRequest("get", `${this.endpoints.status}?t=${timestamp}`);
            } catch (e) {
                const errDetail = e.response ? `HTTP ${e.response.status} (${e.response.statusText || 'Error'})` : e.message;
                this.log("验证失败", errDetail);
                return { status: "error", summary: `网络/接口失败: ${errDetail}`, logs: this.msg, consecutiveDays: 0 };
            }

            if (statusRes.code !== 0) {
                const msg = statusRes.msg || `Code ${statusRes.code}`;
                this.log("验证失败", msg);
                const isTokenError = statusRes.code === 401 || statusRes.code === 10001 || /token|登录|认证|auth/i.test(msg);
                const summary = isTokenError ? `Token失效，需重新抓包: ${msg}` : `接口返回异常: ${msg}`;
                return { status: "error", summary, logs: this.msg, consecutiveDays: 0 };
            }

            const data = statusRes.data || {};
            const consecutiveDays = data.consecutiveDays || 0;
            // 兼容各种返回类型 (数值 1, 字符串 "1", 布尔 true, isSign 等)
            const completed = data.currentSignStatus == 1 || data.currentSignStatus === true || data.isSign == 1 || data.isSign === true;

            this.log("连续签到", `${consecutiveDays}天`);

            // --- 2. 判断是否已签 ---
            if (completed) {
                this.log("状态", "今日已签到");
                return { status: "skipped", summary: "今日已签", logs: this.msg, consecutiveDays: consecutiveDays };
            }

            // --- 仅检测模式 ---
            if (checkOnly) {
                 this.log("状态", "尚未签到");
                 return { status: "waiting", summary: "等待签到", logs: this.msg, consecutiveDays: consecutiveDays };
            }

            // --- 3. 执行签到 ---
            this.log("动作", "执行签到中...");
            const signRes = await this.makeRequest("post", this.endpoints.sign, { deviceId: this.deviceId.trim() });

            const isAlreadySigned = signRes.code === 10002 || signRes.code === 2 || /已签到|已签|重复/i.test(signRes.msg || '');

            if (signRes.code === 0) {
                this.log("结果", "签到成功 🎉");
                return { status: "success", summary: "签到成功", logs: this.msg, consecutiveDays: consecutiveDays + 1 };
            } else if (isAlreadySigned) {
                this.log("结果", "今日已签到 (接口确认)");
                return { status: "skipped", summary: "今日已签", logs: this.msg, consecutiveDays: consecutiveDays };
            } else {
                this.log("结果", `失败: ${signRes.msg}`);
                return { status: "error", summary: signRes.msg || "签到失败", logs: this.msg, consecutiveDays: consecutiveDays };
            }

        } catch (error) {
            const errInfo = error.response?.data?.msg || error.message;
            this.log("系统异常", errInfo);
            return { status: "error", summary: `异常: ${errInfo}`, logs: this.msg, consecutiveDays: 0 };
        }
    }
}

// === Bark 推送 (极简排版) ===
async function sendBark(title, body, group = "Ninebot") {
    const key = process.env.BARK_KEY ? process.env.BARK_KEY.trim() : "";
    if (!key) return;

    try {
        const baseUrl = (process.env.BARK_URL || 'https://api.day.app').replace(/\/+$/, '');
        // Bark URL 编码处理
        const encodedTitle = encodeURIComponent(title);
        const encodedBody = encodeURIComponent(body);
        const encodedGroup = encodeURIComponent(process.env.BARK_GROUP || group);

        // icon: 使用九号相关的图标或者通用的滑板车图标
        const url = `${baseUrl}/${key}/${encodedTitle}/${encodedBody}?group=${encodedGroup}&icon=https://cdn-icons-png.flaticon.com/512/15220/15220391.png`;

        await axios.get(url, {
            timeout: 5000,
            httpsAgent: new https.Agent({ keepAlive: false })
        });
        console.log("Bark 推送成功 ✅");
    } catch (e) {
        console.error("Bark 推送失败 ❌:", e.message);
    }
}

async function handleSign(req) {
    const url = new URL(req.url);
    const action = url.searchParams.get('action') || 'sign'; // 'check', 'sign', 'bark'

    let accounts = [];

    // 严格的账号解析逻辑
    if (process.env.NINEBOT_ACCOUNTS) {
        try { accounts = JSON.parse(process.env.NINEBOT_ACCOUNTS); } catch (e) { console.error("JSON解析失败", e); }
    } else if (process.env.NINEBOT_DEVICE_ID) {
        accounts.push({
            name: process.env.NINEBOT_NAME || "默认账号",
            deviceId: (process.env.NINEBOT_DEVICE_ID || "").trim(),
            authorization: (process.env.NINEBOT_AUTHORIZATION || "").trim()
        });
    }

    if (!accounts.length) {
        return NextResponse.json({ error: "未配置环境变量" }, { status: 500 });
    }

    const results = await Promise.all(accounts.map(async (acc) => {
        // 双重保险：在这里也做一次 trim
        const safeAuth = acc.authorization ? acc.authorization.trim() : "";
        const safeId = acc.deviceId ? acc.deviceId.trim() : "";

        const bot = new NineBot(safeId, safeAuth, acc.name);

        // 逻辑：如果是 'sign' 动作，checkOnly=false (执行签到)
        // 逻辑：如果是 'check' 或 'bark' 动作，checkOnly=true (只查不签，除非你想点推送时也强制签到，可自行修改)
        const checkOnly = action !== 'sign';

        const res = await bot.run(checkOnly);
        return { name: acc.name, ...res };
    }));

    // === 推送逻辑 ===
    // 只有在 action='bark' (手动点击推送) 或 action='sign' (定时任务执行) 时才推送
    if (action === 'bark' || action === 'sign') {
        const dateStr = moment().utcOffset(BJ_OFFSET).format('MM-DD dddd');
        const hasError = results.some(r => r.status === 'error');
        const title = hasError
            ? `🚨 九号签到失败 • ${dateStr}`
            : `🛵 九号签到 • ${dateStr}`;

        const lines = results.map((r) => {
            switch (r.status) {
                case 'success':
                    return `${r.name} ✅ 签到成功 · 连签 ${r.consecutiveDays} 天`;
                case 'skipped':
                    return `${r.name} ☕️ 今日已签 · 连签 ${r.consecutiveDays} 天`;
                case 'waiting':
                    return `${r.name} ⏳ 等待签到 · 连签 ${r.consecutiveDays} 天`;
                case 'error':
                    return `${r.name} ❌ ${r.summary}`;
                default:
                    return `${r.name} ❓ 未知状态`;
            }
        });

        if (hasError) {
            lines.push('请在 24:00 前检查 Token 或手动签到');
        }

        await sendBark(title, lines.join('\n'));
    }

    return NextResponse.json({
        timestamp: moment().utcOffset(BJ_OFFSET).format('YYYY-MM-DD HH:mm:ss'),
        action,
        results
    });
}

export async function GET(req) { return await handleSign(req); }
export async function POST(req) { return await handleSign(req); }
