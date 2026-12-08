# Mineradio Local

**Windows 桌面沉浸式本地音乐播放器** —— 只播放你自己导入的音乐，把歌词舞台和一整套实时视觉特效装进同一个窗口。

![platform](https://img.shields.io/badge/platform-Windows%2010%2F11-0078D6?style=flat-square)
![electron](https://img.shields.io/badge/Electron-44-47848F?style=flat-square)
![license](https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square)
![source](https://img.shields.io/badge/source-local%20only-2ea043?style=flat-square)

![Mineradio Local 首页](./docs/media/home-local.png)

## 项目状态：无限期暂停更新

> [!IMPORTANT]
> 由于不可抗力因素，本项目已**无限期暂停更新**。
>
> 当前版本是最后一个版本，不会再有任何新功能、修复或更新推送。
> 历史版本的安装包已全部下架，不再提供下载。

## 这是什么

一个完全离线的本地音乐播放器：导入你硬盘里的歌曲，封面、歌词、粒子和镜头会跟着音乐一起醒来。

它不联网取歌、不需要账号、没有登录流程 —— 音乐来源只有一个：**你自己的本地文件**。

## 功能

| 方向 | 做到了什么 |
| --- | --- |
| **本地曲库** | 导入 MP3 / FLAC / WAV / M4A / OGG / AAC / OPUS，自动读取内嵌标签、封面与歌词（含 GB18030 等编码），重启后保留 |
| **歌词舞台** | 多套可视化歌词样式，每套独立镜头与入场编排；逐行 / 逐字、双语、自定义配色与字体 |
| **视觉系统** | LiquidGlass 液态玻璃、Sonic Topography 音域地形、红心粒子、雪窗与鸟群收藏演出、天气雨滴 |
| **播放质感** | 原生 C++ BPM 分析、WASAPI 旁路输出、cuefield 自动混音、Gapless 无缝交接、四组曲线过渡 |
| **本机歌单** | 新建 / 重命名 / 导出 / 导入，数据只存在本机 |
| **桌面共生** | 壁纸模式把歌词与粒子投到桌面层，与 Wallpaper Engine 等动态壁纸共存，不替换、不接管壁纸 |
| **工程与安全** | 200+ 前端模块、三层懒加载、Host 白名单 + token 门禁、崩溃诊断与风暴退避 |

## 界面

![Mineradio Local 歌词舞台](./docs/media/stage-local.png)

## 音乐来源

**只有本地文件。** 应用内没有任何在线曲库、歌单、歌词或账号接口。

- 首页「导入音乐」支持单曲、多选与文件夹批量导入
- 也可以把文件或文件夹直接拖进窗口
- 歌词优先读内嵌歌词；没有内嵌歌词时可在「自定义歌词」里粘贴 LRC 或纯文本
- 封面优先读内嵌封面；也可以在导入面板里给当前歌曲换一张

## 它会联网吗

只有两处，且都与你的音乐内容无关：

1. **天气**：首页天气卡片按城市名或坐标向 Open-Meteo 取当地天气。
2. **字体**：界面字体来自 Google Fonts，离线时自动回落系统字体。

详见 [PRIVACY.md](./PRIVACY.md)。

## 从源码运行

```bash
npm install
npm start
```

桌面版由 Electron 主进程启动本地服务（`server.js`）并加载界面，token 由主进程自动生成并拼在导航地址上。

### 只想用浏览器看（网页模式）

```bash
node server.js
```

启动日志会打印可以直接打开的完整地址（带 `?token=`）。裸开 `http://localhost:3000` 会返回 403，这是设计行为：首页响应里带明文 token，必须先过门禁。

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `PORT` | `3000` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址，建议只留环回 |
| `MINERADIO_API_TOKEN` | 每次启动随机 | 固定 API token |

## 构建 Windows 安装包

```bash
npm run build:win
```

产物在 `dist/`，为 NSIS 安装包。国内网络拉 Electron 依赖较慢时可用镜像：

```powershell
$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
$env:ELECTRON_BUILDER_BINARIES_MIRROR='https://npmmirror.com/mirrors/electron-builder-binaries/'
npm run build:win
```

> 安装包未做代码签名，Windows SmartScreen 可能提示「未知发布者」：点「更多信息 → 仍要运行」即可。

## 关于旧版本

本版本**不会**推送给任何已安装旧版的用户：

- 应用内更新已彻底移除，不会再检查或下载任何更新
- 历史版本的安装包已从 Release 页面全部下架
- 本版本使用独立的安装标识，不会覆盖或升级旧版安装

如果你曾经装过旧版，请先卸载旧版再安装本版本。

## 数据与隐私

本地曲库索引、歌单、播放记录、封面 / 歌词 / 节拍缓存全部只写本机用户数据目录，**仓库内不含任何账号凭据、用户标识或音乐文件**。详见 [PRIVACY.md](./PRIVACY.md)。

## 免责声明

本项目仅供学习、交流和技术研究。它不提供任何在线音乐服务，也不包含绕过付费、绕过会员、破解音质或重新分发音乐内容的能力；所有音乐内容均由使用者自行提供。

使用本项目产生的一切后果由使用者自行承担。

## 致谢

感谢 [XxHuberrr](https://github.com/XxHuberrr) 开源的 Mineradio 项目，为本项目打下了基础。

也感谢 [Folia](https://github.com/chthollyphile/folia-major) 可视化、morphicons、claude-pet、petdex 等开源作者的分享 —— 他们的工作让这个播放器能做到现在这样。

以及所有在早期体验、测试反馈和发布准备中提供帮助的朋友。

## 许可证

GPL-3.0，详见 [LICENSE](./LICENSE) 与 [NOTICE.md](./NOTICE.md)。
