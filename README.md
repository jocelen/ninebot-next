# Ninebot Auto Sign (九号出行自动签到助手)

基于 Next.js 14 与 GitHub Actions 的九号出行自动化签到与连签追踪面板。

---

## 核心特性

- **双保险定时签到**：
  - **GitHub Actions（核心主力）**：每天北京时间 `07:00`、`08:00`、`09:00`、`12:00`、`18:00` 自动运行多次保底重试，彻底杜绝单次网络波动导致的漏签。
  - **Vercel Cron（辅助备用）**：每天固定触发签到。
- **智能防骚扰推送**：
  - 仅在「新签到成功」或「签到异常报警」时推送 Bark 通知。
  - 今日已完成签到时自动静默跳过，避免每日多次轮询造成通知打扰。
- **连签日历面板**：
  - 直观展示当月签到记录、连续签到天数与每日诗词。

---

## 环境变量配置说明

### 1. GitHub Actions Secrets（必配，保障每日自动签到）

进入 GitHub 仓库：**Settings** -> **Secrets and variables** -> **Actions** -> **New repository secret**，添加以下变量：

| 变量名 | 说明 | 是否必填 | 示例 |
|---|---|---|---|
| `NINEBOT_DEVICE_ID` | 九号 APP 设备 ID（抓包获取） | 必填（单账号） | `xxxx-xxxx-xxxx` |
| `NINEBOT_AUTHORIZATION` | 九号 APP 请求头 Authorization（抓包获取） | 必填（单账号） | `Bearer xxxxx` 或纯 Token |
| `NINEBOT_NAME` | 账号备注名称 | 选填 | `我的小电驴` |
| `BARK_KEY` | Bark 推送 Key | 选填 | `abcdef123456` |
| `BARK_URL` | 自建 Bark 服务器地址 | 选填（默认官方） | `https://api.day.app` |
| `BARK_GROUP` | Bark 分组名称 | 选填 | `九号签到` |
| `NINEBOT_ACCOUNTS` | 多账号 JSON 配置（多账号时优先读取） | 选填 | `[{"name":"账号1","deviceId":"...","authorization":"..."}]` |

> 💡 **提示**：GitHub Actions 配置好上述 Secrets 后，每天就会按照设定的时间自动打卡并推送通知，无须依赖任何外部服务。

---

### 2. Vercel 环境变量（用于网页端查看与手动签到）

在 Vercel 控制台的项目 **Settings** -> **Environment Variables** 中同样配置上述变量（`NINEBOT_DEVICE_ID`、`NINEBOT_AUTHORIZATION`、`BARK_KEY` 等），供网页端展示状态使用。

---

## 手动测试签到

在本地终端运行：
```bash
# 需确保本地根目录有 .env 文件
npm run sign
```

在 GitHub 页面手动触发：
进入仓库的 **Actions** 标签页 -> 点击左侧 **Ninebot Auto Sign** -> 点击右侧 **Run workflow** 即可立即执行一次测试。

