<p align="center"><img src="build/icon.png" width="96" alt="小剪图标"></p>
<h1 align="center">小剪</h1>
<p align="center">打几个字，视频就剪好了。Mac 上的 AI 剪辑软件，免费、开源。</p>
<p align="center"><a href="https://github.com/Ksssvd/xiaojian/releases/latest">下载 Mac 版</a> · <a href="https://ksssvd.github.io/xiaojian/">看介绍和演示</a> · <a href="docs/安装说明.md">安装和使用说明</a> · <a href="https://github.com/Ksssvd/xiaojian/issues">提问题</a></p>

![小剪剪完一条口播：左边列出剪掉了什么，右边是 22 秒的成片](site/assets/ui-04.webp)

## 能做什么

**剪口播。** 把视频拖进来，写一句想怎么剪，比如“剪掉废话、口误和长停顿，加重点词字幕”。小剪会：

- 去掉语气词、说错重来的句子和长停顿，按整词切，不切掉半个字。偶尔会漏掉一两处，导出前自己看一遍
- 你说过“别删”的那句会一直留着，直到你说可以删
- 加字幕（四种样式，重点词可以变色）、动画卡片，调色
- 把删掉的字划着线留在「文字稿」里，点一下就恢复；改完重新出片不花模型的钱
- 导出 MP4 和 SRT 字幕，SRT 可以拖进剪映等软件接着用

**没有素材，也能做动画讲解视频。** 写一句想讲什么，小剪写稿、分镜、配音、配乐，做成动画。有四种风格、20 套镜头模板；哪个镜头不满意，只重做那一个。

## 安装

只支持 Apple M 系列芯片的 Mac，安装包约 144 MB。

1. [下载安装包](https://github.com/Ksssvd/xiaojian/releases/latest)，把小剪拖进「应用程序」，双击打开。安装包有苹果签名，并通过了苹果公证。
2. 到[阿里百炼](https://bailian.console.aliyun.com/)申请一个 API Key，填进小剪的「设置」。

## 费用和隐私

小剪免费，没有会员。AI 用的是你自己的阿里百炼 Key，费用由阿里直接收。实测约：

| 做什么 | 花多少 |
|---|---|
| 剪一条 3 分钟的口播 | 约 1 毛钱（转文字约 6 分，AI 剪辑约 3 分） |
| 剪一条 10 分钟的口播 | 约 3 毛钱 |
| 做一条 30 秒动画 | 1 到 2 分钱 |

同一条口播再剪，不用重新付转文字的钱。

- **留在你的 Mac 上：** 原视频、成片、Key。
- **会发给阿里百炼：** 视频里的声音（用来转文字）、文字稿（用来决定怎么剪），以及你写的要求和动画稿。

## 从源码运行

需要 Apple M 系列芯片的 Mac 和较新的 Node.js（开发时用的是 26）。安装依赖时会自动下载 FFmpeg 并核对校验码。

```bash
npm install
node node_modules/electron/install.js   # 新版 npm 可能会拦住 Electron 的下载，补一次
npm run desktop   # 打开小剪
npm test          # 自动测试，不联网、不花钱
npm run dist      # 打一个自己用的安装包（没有苹果签名）
```

国内网络下载慢，可以先设置镜像：

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
```

| 目录 | 内容 |
|---|---|
| `desktop/` | Mac 应用外壳，动画逐帧渲染 |
| `server/` | 转写、AI 剪辑、切点保护、字幕、导出；`server/explainer/` 是动画讲解视频 |
| `web/` | 界面，动画模板和主题 |
| `eval/` | 给剪辑模型打分的考题和评分工具 |
| `test/` | 自动测试 |
| `site/` | 介绍网站，改文案后跑 `scripts/build-site-fonts.sh` |

想让别人不安装就试用，可以跑 `./share-demo.sh` 开一个临时网页链接（需要先装好 cpolar）。对方看不到你的 Key、设置和平时的素材，但会用掉你的百炼额度。演示窗口里的内容，拿到链接的人都能看到；你想放样片，也在那个窗口里上传。

## 开源协议

Copyright (C) 2026 Ksssvd

小剪按 [AGPL-3.0](LICENSE) 开源：可以免费用、改，也可以商用。把原版或改版发给别人，或者改过后做成网站给人用，都要保留版权声明，并按同样的协议向对方提供源代码。改过的版本，请把界面里的「源代码」链接换成你自己的。

0.4.0 按 GPL-3.0 发布，从 0.4.3 起改为 AGPL-3.0。

安装包里的 FFmpeg 是独立程序，按 GPLv3 分发，许可证和源代码地址见 [licenses/](licenses/第三方组件说明.txt)。
