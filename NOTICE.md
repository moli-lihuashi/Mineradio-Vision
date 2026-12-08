# NOTICE

Mineradio Local 使用了以下第三方项目。各项目版权归其原作者所有。

## 本项目版权

Copyright (C) 2026 moli-lihuashi

本项目整体以 GPL-3.0 发布，`LICENSE` 为 GPL-3.0 标准全文（原样引用，未做改写）。

原始 Mineradio 项目由 XxHuberrr 开发（见 README「致谢」）；本仓库是它的修改版。

## 第三方库

- Electron（MIT）
- Three.js（MIT）
- GSAP（Standard "No Charge" License）
- music-tempo（MIT）
- music-metadata（MIT）
- mpg123-decoder（MIT）

## 移植的可视化与模组

以下内容移植自 [Folia](https://github.com/chthollyphile/folia-major)（作者 chthollyphile 等，AGPL-3.0）。
移植部分保留原项目的版权与许可证声明；本项目整体以 GPL-3.0 发布，源码随仓库完整提供。

- **隐喻（metaphor）歌词样式**：移植自 Folia 0.8.x 的 `src/components/visualizer/metaphor/`。
  代码位于 `public/js/modules/12-folia/0m-folia-*.js`，文件头记录了来源路径与逐项差异
  （渲染公式未改，差异仅在宿主能力：不用 MRT、不另起 rAF、不做 beatFx 拍对齐）。
- **歌词样式模组**：`public/folia-mods/` 下的 hanabi、machi、huajian、miside-drop、nebbia、
  visualizer52hz 等，各自在 `mod.json` 标注原作者与来源，部分附带 `LICENSE`。

## 第三方服务

本应用**不接入任何在线音乐服务**，没有账号体系，也不与任何音乐平台通信。

界面字体来自 Google Fonts，天气数据来自 Open-Meteo；两者均与你的音乐内容无关，详见 [PRIVACY.md](./PRIVACY.md)。

## 原创设计

Mineradio 名称、MR Logo、界面视觉设计、启动动画方向、粒子视觉体验和电影镜头系统的产品表达属于作者原创设计。

emily 作为 Mineradio 早期视觉底层想法与 `emily` 视觉预设改进方向的共创者和灵感来源之一，特此致谢。

感谢小天才e宝、应春日、锋将军、軌跡、林中、骊、风痕、花椰菜🥦在早期体验、测试反馈和发布准备中的帮助。
