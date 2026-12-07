# 打印中心（fnprint）— 飞牛 fnOS 应用

局域网打印机接入 + 远程文件打印。装在 NAS 上，手机、电脑、平板在任何网络下都能把文件丢给家里的打印机。

> 当前版本 **0.2.1**。本项目是原生（非 Docker）fnOS 应用，复用宿主机 CUPS。
> 未上架应用市场：见文末「上架状态」，有两项需要开发者账号与二次开发才能满足的硬性条件。

## 能力概览

- **打印效果预览**：用打印机的真实 PPD 跑 CUPS 的 `pdftopdf`，所见即所出（纸型、每张页数、单双面、方向、缩放全部体现），支持翻页、跳页、全屏、滚轮缩放、拖动平移。
- **从 NAS 打开文件**：浏览用户在系统里授权的目录，直接挑选 NAS 上的文件打印，不必先下载再上传。
- **参数随打印机走**：不支持的选项自动隐藏（那台只有单面的机器不会给你一个双面下拉），面板可一键折叠。

| 能力 | 说明 |
| --- | --- |
| 打印机接入 | 扫描局域网（DNS-SD / mDNS）自动发现，列表里逐台「添加」；也可手填设备地址 |
| 驱动管理 | 按厂商/型号推荐并按需联网安装驱动包（走 apt），也可用内置通用驱动；已接入打印机可原地换驱动 |
| 文件来源 | 本地上传（拖放 / 「浏览本地文件」）、从 NAS 打开（系统授权目录）、公网或内网 URL 拉取、Samba/FTP 共享目录投递 |
| 文件类型 | PDF、PostScript、Word/Excel/PPT（含 doc/docx/xls/xlsx/ppt/pptx/odt/ods/odp/rtf/wps/et/dps）、HTML、纯文本/CSV/Markdown、图片（jpg/png/gif/bmp/webp/tif/heic） |
| 打印参数 | 纸张、单双面、份数、每张页数、方向、缩放、色彩、质量、页码范围、进纸盒、纸张类型、出纸口、作业名、封面页 |
| 队列 | 实时进度、取消、暂停、恢复、失败重打、历史记录（最近 500 条） |
| 预览 | 打印效果 / 原样切换、翻页与页码跳转、全屏、滚轮缩放（鼠标锚点）、拖动平移、双击还原 |
| 访问方式 | ① 飞牛统一网关（局域网 / fnConnect 远程）② 可选的令牌直连端口（局域网 / 公网反代） |

## 访问路径

### 一、统一网关（默认，推荐）

应用中心点开「打印中心」即可，或者直接访问：

```
http://<NAS-IP>/app/fnprint/
```

走飞牛系统登录态，经 `fnConnect` 在外网同样可用。网关会把 `X-Trim-Userid` / `X-Trim-Isadmin` / `X-Trim-Username` 转发给应用，应用自己再做一层业务鉴权（非管理员不能改打印机、改配置）。

### 二、令牌直连端口（可选）

用途：手机浏览器书签、脚本、iOS 快捷指令、打印机直连抓取等不走网关的场景。

在「设置 → 直连访问」启用后：

```
http://<NAS-IP>:8099/?token=<访问令牌>
```

- 首次打开会把令牌写进 Cookie（`fnprint_token`，HttpOnly，30 天），之后免输入。
- 令牌 32 位 hex，可在设置页重置；「显示完整令牌」仅管理员可用。
- 勾掉「允许局域网/公网访问」后只监听 `127.0.0.1`，适合前置 Nginx/Caddy 反代。
- 公网暴露请自行配 HTTPS 反代，并保持 `allowLan` 打开。

## 驱动是怎么装的（重要）

「扫描 → 添加 → 自动装驱动」这条路走的是 **apt 正式安装**，不是把文件拷进 CUPS 目录。原因值得记下来，因为另一条路看起来能通，实际必坏：

| 手工拷贝二进制 | apt 安装 |
| --- | --- |
| filter 依赖同包内的 `.so`（如 `libescpr.so.1`）和 CUPS 的 `libcupsimage.so.2`，单拷二进制 → `error while loading shared libraries` | dpkg 自动处理依赖 |
| 手工把 PPD 放到任意目录 → `lpinfo -m` 看不到，或 CUPS 报「filter 不可用」 | 包内 `ppd-updater` 触发 CUPS 生成 PPD，`lpinfo -m` 立刻可见 |
| `*cupsFilter` 写绝对路径 → `execv failed: Permission denied` / `Unable to start filter` | `*cupsFilter` 引用裸名，CUPS 从 `FilterPath` 正常启动 |

`/etc/cups/cups-files.conf` 里给 `FilterPath` 追加自定义目录会让 cupsd 直接启动失败，所以也没有「把 filter 放在应用目录、再告诉 CUPS 去哪找」这条路。

安装链路：

```
选驱动（厂商驱动 / 内置通用驱动）
        ↓
POST /api/drivers/install { id }
        ↓
sudo -n /usr/local/lib/fnprint/fnprint-driver-helper apt-install printer-driver-xxx
        ↓
apt-get -o DPkg::Lock::Timeout=240 install -y --no-install-recommends
        ↓
包内 ppd-updater 触发 CUPS 重新生成 PPD（等 1.2 秒）
        ↓
lpinfo -m 里按 drvFiles / driverName / 包名 过滤出新 PPD
        ↓
写 data/drivers/installed.json 登记 → 界面可直接选用
```

### 型号覆盖判定

驱动清单里每个厂商驱动都带 `models` 数组。匹配时厂商命中只算「可能相关」，**型号不在 `models` 里就标注「不覆盖此型号」并排到通用驱动之后**。

实例：`printer-driver-brlaser` 覆盖 HL-2270DW / HL-2220 / HL-2030 / HL-2140，但没有 HL-2250DN。用 brlaser 的 2270DW PPD 驱动 2250DN 会打出乱码或空白，比用通用 PCL 更糟 —— 所以界面显示「未找到覆盖此型号的厂商驱动，建议先用通用驱动」，把 brlaser 折叠到下方并标注原因。

### 驱动清单来源

内置清单覆盖 Brother / HP / Epson / Samsung / Canon 等常见厂商，随包分发，离线可用。设置页可填外部清单 URL，拉取后**按 `id` 与内置清单合并**（外部只写增量即可），失败自动回退内置并提示。

### 权限模型

| 组件 | 运行身份 | 说明 |
| --- | --- | --- |
| 生命周期脚本（`cmd/*`） | root | `config/privilege` 的 `run-as: root`；只有 root 才能写 `/usr/local/lib` 与 `/etc/sudoers.d` |
| 常驻 HTTP 服务 | `fnprint` | `cmd/main` 用 `runuser -u fnprint` 降权启动，不把 HTTP 服务跑在 root 下 |
| `fnprint-driver-helper` | root（经 sudo 调用） | 唯一特权入口，装到 `/usr/local/lib/fnprint/`，权限 `root:root 0755` |

helper 的安全边界（都是硬校验，不是靠调用方自觉）：

- 只接受 `printer-driver-[a-z0-9-]*` 形式的包名，不是任意 root 执行入口。
- `install-filter` 的源文件必须 `readlink -f` 后落在 `/vol1/@appdata/fnprint/` 内，且 magic 为 ELF。
- 目标名强制 `fnp-` 前缀，永不覆盖 CUPS 自带 filter。
- sudoers 只授权 helper 的绝对路径：`fnprint ALL=(root) NOPASSWD: /usr/local/lib/fnprint/fnprint-driver-helper`。

### 一个时序坑（已修）

`install_init` 在 `app.tgz` **解包之前**执行，那时 `${TRIM_APPDEST}/server/helper/` 还不存在。把 helper 部署写在 `install_init` 里的结果是「未找到驱动助手源文件」，但 sudoers 照样写入成功 —— 留下一条指向不存在文件的授权，联网装驱动静默失效。现在部署与授权都在 `install_callback`，且**只有 helper 真的装成功了才写 sudoers**。

同理，系统重建 `@appdata/fnprint` 时属主是 `root`，常驻服务以 `fnprint` 运行会写不进 `config.json`（`EACCES: ... config.json.XXXXXX.tmp`，表现为应用一直 `starting`）。`install_callback` 里统一 `chown -R fnprint:fnprint` 纠正一次。



界面选项 → IPP 属性 → CUPS。关键设计：**先读打印机能力集，不支持的项直接丢弃并在作业上标注原因**，而不是静默忽略或报错。

```
applied: {paper: 'iso_a4_210x297mm', copies: 2, numberUp: 2, ...}
dropped: ['打印机不支持双面打印', '打印机不支持 彩色 模式']
```

能力集来自 `Get-Printer-Attributes`，字段包括 `media / mediaSource / mediaType / sides / numberUp / copies / orientation / colorMode / quality / resolution / outputBin / finishings / documentFormats / markerLevels`。

## 从 NAS 打开文件（授权模型）

应用**不会**自己去改文件权限。正确做法写在 `manifest` 里：

```ini
disable_authorization_path = false
```

装好之后，用户在「飞牛应用中心 → 打印中心 → 设置 → 授权目录」里把文件夹加进来，系统做两件事：

1. 给应用运行用户授予该目录的 ACL（fnOS 是 `trimacl` 的 Windows ACL 模型，不是 POSIX ACL）；
2. 把结果写进环境变量 `TRIM_DATA_ACCESSIBLE_PATHS`（冒号分隔）。

应用只读这个变量决定「能看哪里」，越界路径一律拒绝：

```js
export function inScope(target) {
  const real = path.resolve(target);
  for (const root of authorizedPaths()) {
    if (real === root) return true;
    if (real.startsWith(`${root}${path.sep}`)) return true;
  }
  return false;
}
```

`cmd/main` 必须把它透传给降权后的服务进程，否则服务看不到授权结果：

```bash
TRIM_DATA_ACCESSIBLE_PATHS="${TRIM_DATA_ACCESSIBLE_PATHS:-}" \
```

### 为什么不用 trimacl 自己授权

我试过，走不通而且方向错：

| 做法 | 结果 |
| --- | --- |
| `setfacl -m u:fnprint:rx /vol1/1000/downloads` | 返回 0，`getfacl` 显示有 ACE，`sudo -u fnprint ls` 仍然 Permission denied —— `/vol1` 是挂载了 `trimacl` 选项的 btrfs，POSIX ACL 被静默忽略 |
| `/usr/trim/bin/trimacl -m "a:u:950:rx:sfd" <path>` | **能用**，但等于应用私自绕过系统授权，用户在界面上看不到、也管不了，卸载后 ACE 还留着 |
| 让用户把 `/vol1` 整卷授权 | 等于把 NAS 上所有人的文件对打印服务开放，helper 里我加了硬拒绝 |

结论：授权是系统的事，应用只消费 `TRIM_DATA_ACCESSIBLE_PATHS`。

### 只能导入可打印格式

`POST /api/browse/import` 会先过 `kindOf()`，`unknown` 直接跳过。这条是踩坑补的——早期版本把用户选的 3.2 GB `.rar` 复制进了暂存区，纯属浪费磁盘。

## 文件是怎么变成可打印流的

所有输入统一转成 PDF 再提交（`document-format: application/pdf`）：

```
PDF        → 原样入队
PostScript → Ghostscript
图片       → Pillow 按纸型等比缩放居中，一图一页
纯文本/CSV → HTML(<pre>) → LibreOffice（UTF-8 / GB18030 兜底）
Office/HTML→ LibreOffice headless
                ↓
        按 paper/grayscale/orientation 做 Ghostscript 纸型适配
                ↓
        多文件用 gs pdfwrite 合并
                ↓
        CUPS Print-Job
```

两个已在实现里绕开的坑：

1. **HTML/文本经 LibreOffice 会多出一张空白首页** —— 对 `.html/.htm/.xhtml` 显式指定 `--infilter=HTML (StarWriter)`，并额外用 `pdftotext -f 1` + `gs -dFirstPage=2` 兜底裁页。
2. **`lpadmin -m everywhere` 对老机型会静默失败** —— 命令返回 0，但 PPD 生成失败、队列退化成 `Local Raw Printer`（能力集为空、界面无法选纸型）。因此每次 `lpadmin` 后校验 PPD 文件大小，失败就按候选链降级：`everywhere → generpcl → generic → pwgrast → raw`。

## 打印效果预览是怎么做的

普通缩略图只是把文件渲染出来，看不到实际排布。这里用的是 CUPS 自己的过滤器：

```bash
PPD=/vol1/@appdata/fnprint/ppd/BRIPP.ppd \
  /usr/lib/cups/filter/pdftopdf 1 fnprint preview 1 \
  "media=iso_a4_210x297mm number-up=2 orientation-requested=3" in.pdf > out.pdf
```

要点（每条都是踩过的坑）：

- **PPD 必须用环境变量传**。当位置参数传会报 `Syntax Error: Document stream is empty`。
- **必须用打印机的真 PPD**。自制的极简 PPD 能跑，但 media 名不在 `media.defs` 里时会静默退化成 letter。
- **PPD 从 `/etc/cups/ppd/<name>.ppd` 拿**，那个文件是 `root:lp 0640`，应用读不到。helper 的 `export-ppd <printer>` 把它复制到 `${TRIM_PKGVAR}/ppd/` 并 chown 给应用用户（比 `usermod -aG lp` 可靠——加组要重启进程才生效，而重装/升级会重置进程）。
- **拼版会改变总页数**：6 页文档 2-up 之后只有 3 张。所以响应头必须回 `X-Fnprint-Pages`，前端翻页器用真实张数；缓存文件名也要带页码，否则第 2 页会命中第 1 页的图。

前端拿到的是「这一张纸长什么样」，与真正送进打印机的那份 PDF 是同一个过滤器算出来的。

### 查看器交互

预览弹窗不是简单的 `<img>`，它是一个小型的图层查看器（`app.js` 里的 `bindViewer` / `zoomAt` / `clampPan`）：

| 操作 | 方式 | 快捷键 |
| --- | --- | --- |
| 缩放 | 滚轮（以鼠标位置为锚点）、`+ −` 按钮 | `+` / `-` |
| 平移 | 按住左键拖动 | — |
| 还原 100% | 点百分比数字、适应窗口按钮、双击画面 | `0` |
| 全屏切换 | 工具栏最后一个按钮 | `F` |
| 翻页 | `‹ ›` 按钮、方向键 | `←` / `→` |
| 跳页 | 页码输入框回车 | — |

实现上有三个坑：

- **缩放必须围绕鼠标位置**。直接改 `scale()` 会让内容从中心往外跑，放大三次就找不到刚才看的地方。做法是把鼠标相对舞台中心的偏移一起乘进平移量：`x' = cx - (cx - x) * ratio`。
- **舞台高度会塌陷**。图片是 `position:absolute`，`.body` 里没有流内子元素，`flex:1` 算出来只有 36px 高——于是"图比舞台大"永远不成立，`clampPan()` 把平移量全归零，拖动看起来完全没反应。给 `.body` 补了 `min-height: min(68vh, 720px)` 才正常。
- **拖动要监听 `window` 而不是容器**。挂在 `.body` 上时 `pointerleave` 会在拖动中途触发，`endDrag` 把状态清掉，实际只能挪几个像素。改成 `window` + 记录 `pointerId`，并用 `e.detail > 1` 让双击的第二下不启动拖动。

## 目录结构

```
fnprint/
├── manifest                 # 应用元信息
├── config/
│   ├── privilege            # 运行用户 fnprint，加入 lpadmin / www-data
│   └── resource             # data-share：fnprint/inbox、fnprint/archive
├── ICON.PNG / ICON_256.PNG
├── app/
│   ├── ui/
│   │   ├── config           # 桌面入口 + 网关路由（gatewayPrefix/gatewaySocket）
│   │   └── images/          # 64/256 图标
│   └── server/
│       ├── server.mjs       # HTTP 服务、路由、鉴权、作业编排
│       ├── helper/
│       │   └── fnprint-driver-helper   # 唯一特权入口（root 执行，装到 /usr/local/lib/fnprint/）
│       ├── data/
│       │   └── drivers.json            # 内置驱动清单（厂商驱动 + 通用驱动）
│       ├── lib/
│       │   ├── ipp.mjs      # 零依赖 IPP 编解码（含 1setOf 多值）
│       │   ├── cups.mjs     # CUPS 门面：打印机/作业/发现/驱动枚举
│       │   ├── drivers.mjs  # 驱动清单/推荐/apt 安装/登记
│       │   ├── convert.mjs  # 任意格式 → PDF
│       │   ├── multipart.mjs# 流式 multipart 解析
│       │   └── store.mjs    # 配置/作业/文件持久化
│       └── public/          # 零依赖前端（原生 JS）
└── cmd/                     # 生命周期脚本 9 个
    ├── main                 # start / stop / status / restart
    ├── install_init / install_callback
    ├── config_init / config_callback
    ├── upgrade_init / upgrade_callback
    └── uninstall_init / uninstall_callback
```

## 数据与路径

| 用途 | 路径 |
| --- | --- |
| 应用代码 | `/vol1/@appcenter/fnprint`（`${TRIM_APPDEST}`） |
| 配置 / 作业历史 / 上传缓存 | `/vol1/@appdata/fnprint/data`（`${TRIM_PKGVAR}/data`） |
| 已装驱动登记 | `/vol1/@appdata/fnprint/data/drivers/installed.json` |
| 服务日志 | `/vol1/@appdata/fnprint/fnprint.log` |
| Unix Socket | `/vol1/@appcenter/fnprint/app.sock`（`fnprint:www-data`，660） |
| 投递共享目录 | `/vol1/@appshare/fnprint/inbox` |
| 归档共享目录 | `/vol1/@appshare/fnprint/archive` |
| 驱动助手（root） | `/usr/local/lib/fnprint/fnprint-driver-helper` |
| sudoers 白名单 | `/etc/sudoers.d/fnprint-driver` |

- 上传缓存 7 天自动清理，上限 400 个；作业历史上限 500 条。
- 卸载不删 `@appdata`（保留配置）；重装后配置延续。
- 卸载会清掉驱动助手、sudoers 白名单和历史遗留的 `fnp-*` filter，但**不卸载** `printer-driver-*` 包 —— 那些包可能被系统里别的打印机共用，卸载会连带打坏别人的队列。卸载日志里会列出仍留在系统中的包名。

## 共享目录投递

把文件放进 `inbox` 共享目录（Samba / 文件管理器 / 手机 App 均可），应用按轮询间隔自动提交打印，完成后移入 `archive` 并加时间戳前缀。

- `打印后不移动原文件` 勾选则原地保留。
- 跳过 `.` 开头的隐藏文件和 `.tmp/.part/.crdownload/.download` 临时文件。
- 打印机暂时不可用时**不登记已处理**，等打印机恢复后会重试（不会永久漏打）。
- 定时轮询与手动「立即扫描」之间有互斥闩锁，不会重复提交。

## 构建与安装

```bash
cd /vol1/fnprint-src
fnpack build -d fnprint --nosign          # 产物 fnprint.fpk
/usr/trim/bin/appcenter-cli install-fpk /vol1/fnprint-src/fnprint.fpk -v 1
```

安装后无需手动启动（`install_callback` 会自动 `main start`）。

```bash
/usr/trim/bin/appcenter-cli start   fnprint
/usr/trim/bin/appcenter-cli stop    fnprint
/usr/trim/bin/appcenter-cli uninstall fnprint
```

> **升级注意**：`appcenter-cli install-fpk` 对已安装的同一版本只回 `Application [fnprint] is installed.`，不会替换代码。升级要 `uninstall` 再 `install-fpk`，或直接把源码 `cp -f` 到 `/vol1/@appcenter/fnprint/` 后 `restart`。
>
> **签名注意**：`fnpack build` 必须带 `--nosign`。自建 openssl 证书会报 `Packing failed. Invalid certificate.`，fnpack 只认 `fnpack cert import` 导入的证书。

## 调试

网关会先校验登录态，未登录访问 `/app/fnprint/` 一律返回 `invalid token`（13 字节）——这是预期的门禁行为，不是应用故障。要绕开网关直接验证应用，走 Unix Socket 伪造网关头：

```bash
curl --unix-socket /vol1/@appcenter/fnprint/app.sock \
     -H 'x-trim-userid: 1' -H 'x-trim-isadmin: true' \
     http://localhost/app/fnprint/api/state
```

直连模式下则用令牌：

```bash
TOKEN=$(python3 -c "import json;print(json.load(open('/vol1/@appdata/fnprint/data/config.json'))['direct']['token'])")
curl "http://127.0.0.1:8099/api/state?token=$TOKEN"
```

健康检查：`GET /healthz` → `{"ok":true,"version":"0.1.0"}`

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | 汇总状态（打印机、配置、计数、CUPS 健康） |
| GET | `/api/printers` | 打印机列表（含能力集） |
| POST | `/api/printers` | 接入打印机 `{name, deviceUri, model, info, location, setDefault, shared}`；`model` 可为 `auto` / `everywhere` / `drv:///xxx.drv/yyy.ppd` |
| GET | `/api/printers/:name` | 单机详情 + PPD 选项 |
| DELETE | `/api/printers/:name` | 移除 |
| POST | `/api/printers/:name/default` | 设为默认 |
| POST | `/api/printers/:name/control` | `{action: pause\|resume\|accept\|reject}` |
| GET | `/api/discover?force=1` | 局域网扫描（15 秒缓存） |
| GET | `/api/drivers` | 驱动总览：lpinfo 可用驱动 + 清单 + 已装 + 健康 |
| GET | `/api/drivers/health` | 驱动安装环境自检 |
| GET | `/api/drivers/manifest` | 当前生效的驱动清单 |
| POST | `/api/drivers/suggest` | `{makeModel, pdl, formats}` 推荐驱动（含型号覆盖判定） |
| POST | `/api/drivers/install` | `{id}` 联网安装驱动包（管理员） |
| DELETE | `/api/drivers/:id` | 卸载驱动包（管理员） |
| POST | `/api/upload` | multipart 上传，字段名 `files` |
| POST | `/api/fetch` | `{url}` 拉取远端文件（仅 http/https，60 秒超时） |
| DELETE | `/api/files/:id` | 删除待打印文件 |
| GET | `/api/files/:id/preview` | 首页预览 PNG（`?full=1` 为高清版） |
| POST | `/api/print` | `{printer, fileIds, options}` 提交打印 |
| GET | `/api/jobs` | 队列 + 历史（含外部来源作业） |
| DELETE | `/api/jobs/:id` | 取消 |
| POST | `/api/jobs/:id/cancel` | 取消（显式路径） |
| POST | `/api/jobs/:id/action` | `{action: reprint\|hold\|release\|retry}` |
| GET | `/api/config` | 配置（`?reveal=1` 管理员可读完整令牌） |
| PUT | `/api/config` | 修改配置（管理员） |
| POST | `/api/token/reset` | 重置直连令牌（管理员） |
| POST | `/api/direct` | `{enabled, port, allowLan}` 启停直连端口 |
| POST | `/api/inbox` | `{enabled, dir, printer, pollSeconds, keepOriginal}` |
| POST | `/api/inbox/scan` | 立即扫描共享目录 |
| GET | `/api/logs?lines=150` | 服务日志 |
| POST | `/api/login` | 直连模式令牌登录（写 Cookie） |
| GET | `/healthz` | 健康检查 |

### 作业取消报 `CUPS HTTP 401`（0.2.2 修复）

界面点「取消」返回 `{"ok":false,"error":"CUPS HTTP 401"}`。根因不在权限本身，而在**请求没有声明身份**。

CUPS 的 `cupsd.conf` 里，取消作业受这一条约束：

```xml
<Limit Cancel-Job CUPS-Authenticate-Job>
  Require user @OWNER @SYSTEM
  Order deny,allow
</Limit>
```

`@OWNER` 的判定依据是 IPP 请求里的 **`requesting-user-name` 属性**，不是连接凭据（不是 unix socket 的 peer uid）。
请求缺这个属性时，CUPS 无从比对，直接回 `client-error-not-authenticated`（IPP `0x0400`），
`ipp.mjs` 把它映射成 HTTP 401 抛给界面。

用 ipptool 做的对照实验（作业 58，owner 是 root）：

```
root     Cancel-Job（不带 requesting-user-name）→ successful-ok
fnprint  Cancel-Job（不带 requesting-user-name）→ client-error-not-authenticated
fnprint  Cancel-Job（带 requesting-user-name）  → 通过授权，只剩作业状态检查
```

于是有两处需要同时修：

**1. `app/server/lib/cups.mjs`：受 `@OWNER/@SYSTEM` 限制的操作必须带身份。**

```js
const RUN_USER = (() => {
  const override = String(process.env.FNPRINT_CUPS_USER || '').trim();
  if (override) return override;
  try { const u = os.userInfo().username; if (u) return u; } catch {}
  return String(process.env.TRIM_USERNAME || '').trim() || 'fnprint';
})();

const OPERATION_ATTRS = (extra = [], { identify = false } = {}) => [
  ['attributes-charset', 'charset', 'utf-8'],
  ['attributes-natural-language', 'naturalLanguage', 'zh-cn'],
  ...(identify ? [['requesting-user-name', 'nameWithoutLanguage', RUN_USER]] : []),
  ...extra,
];
```

`cancelJob()` / `jobAction()`（Hold/Release/Restart）都传 `{ identify: true }`。

**2. `app/server/server.mjs`：作业归属改用真实进程用户，而不是环境变量。**

原代码是 `user: process.env.TRIM_RUN_USERNAME`。在 `run-as=root` 形态下，服务是这样起来的：

```
root  runuser -u fnprint -- env ... node server.mjs
      └─ fnprint  node server.mjs
```

`TRIM_RUN_USERNAME` 记录的是**启动脚本的执行者**（root），而不是降权后真正跑服务的用户。
实测该变量为 `TRIM_USERNAME=fnprint` 但 `TRIM_RUN_USERNAME=root`、`TRIM_RUN_UID=0`，
结果所有作业都被记到 `root` 名下：

```
Brother_HL-2250DN_series-58  root     60416  Mon Dec 7 17:15:01 2026   ← 修前
FNPCHK-62                    fnprint   3072  Mon Dec 7 17:28:10 2026   ← 修后
```

所以现在把 `user` 参数省掉，交给 `printJob()` 默认用 `os.userInfo().username`。

> 附带结论：`fnprint` 在 `lpadmin` 组里，而 CUPS 的 `SystemGroup` 是 `root lpadmin`，
> 因此 fnprint 本身属于 `@SYSTEM`。只要请求带上身份属性，它不仅能取消自己的作业，
> 也能取消升级前留在队列里的 `root` 名下旧作业。

### 错误信息不再把 IPP 状态码直接抛给界面

0.2.2 之前用户会看到 `client-error-not-possible` 或 `CUPS HTTP 401` 这种字样。现在：

| IPP 状态 | 界面提示 |
| --- | --- |
| `0x0402` | 没有操作权限（需要管理员） |
| `0x0403` | 身份校验未通过（缺少或错误的用户名） |
| `0x0404` + Restart-Job | 只能重新打印已经结束的作业；当前作业仍在队列中，无需重打 |
| `0x0404` / `0x0406` + Cancel-Job | 作业已结束，无需取消 |
| `0x0503` | 打印机暂时不可用 |

并且重复取消改成幂等：作业已处于 `completed / canceled / failed` 时，
`POST /api/jobs/:id/cancel` 直接返回 `{ok:true, already:true, status:"canceled"}`，
用户连点两次不会看到红字。


### 「打印机配置不正确或打印机已不存在」（0.2.3 修复）

CUPS 在作业失败时会写这么一句：

```
E [07/Dec/2026:17:42:23 +0800] [Job 76] 打印机配置不正确或打印机已不存在。
W [07/Dec/2026:17:42:23 +0800] [Job 76] Backend returned status 4 (stop printer)
```

这句话是 ipp 后端返回 status 4 时的通用文案，它会把**任何**设备侧拒绝都伪装成"配置有问题"。
实测这台 Brother HL-2250DN 的真实状态是：

```
printer-state          = stopped
printer-state-reasons  = media-jam
printer-state-message  = JAM REAR
printer-is-accepting-jobs = false
```

也就是**后部卡纸**。`192.168.2.7:631/duerqxesz5090` 这个地址本身完全正常，
它就在设备自报的 `printer-uri-supported` 列表里——去查 IP、驱动、CUPS 配置都是白费功夫。

两层修法：

**1. 把原因码翻译成人话。** `cups.mjs` 加了 `REASON_TEXT` 表与 `describeReasons()`，
`normalizePrinter()` 返回 `reasonText`；新增 `printerBlocker()` 按
`!accepting && stopped` / `!accepting` / `stopped` 给出可操作建议，替代原来两句干巴巴的
「打印机当前不接受新作业」「打印机已暂停，请先恢复」。

**2. 打印前直接问设备本身。** 关键认知：**CUPS 队列状态不代表设备状态**。
`cupsenable` 只清掉 CUPS 自己打的停用标记，硬件还在卡纸的话，ipp 后端照样返回 status 4，
CUPS 再把队列停用并报"配置不正确"。所以 `deviceStatus()` 绕过 CUPS 直接请求设备的
`Get-Printer-Attributes`：

```js
export async function deviceStatus(deviceUri) { … }
// 返回 { uri, state, reasons, reasonText, message, accepting, makeModel, blocked }
```

设备入口与 CUPS 的 device-uri 不一定一致（Brother 同时暴露 `/duerqxesz5090`、
`/ipp/duerqxesz5090`、`/ipp/port1`），所以按 `deviceUri` → 根路径 → `/ipp/port1`
逐个试，第一个答话的就用它。登机口检查接在 `/api/print` 里，`printerBlocker` 之后：

```js
const device = await cups.deviceStatus(printer.deviceUri).catch(() => null);
if (device?.blocked) {
  const why = device.reasonText.length ? device.reasonText.join('、') : '设备自报不可接单';
  return fail(res, 409, `打印机当前无法接收作业：${why}`, {
    detail: device.message ? `设备返回：${device.message}。请先排除该故障，再重试。` : '请先在打印机上排除该故障，再重试。',
    reasons: device.reasons,
    device: { uri: device.uri, state: device.state, accepting: device.accepting },
  });
}
```

查不到设备状态就放行——socket/lpd 设备没有状态接口，不能因此拦住打印。

**3. 顺带修了一个 IPP 协议版本 bug。** `ipp.mjs` 的 `encodeRequest()` 原来把版本写死成 2.0：

```js
head.writeUInt8(2, 0);   // ← 写死
head.writeUInt8(0, 1);
```

CUPS 自己同时兼容 1.1 与 2.0，所以应用原有的打印链路一直没暴露问题；
但这台打印机的嵌入式 IPP 服务只实现了 **1.1**，收到 2.0 直接回 `bad-request(0x0400)`，
连 `status-message` 都不给，排查时极具迷惑性（同一份请求用 `ipptool` 却能通，
因为 ipptool 默认发 1.1）。现在版本可配、默认 1.1：

```js
export function encodeRequest({ operationId, requestId = 1, groups, version = [1, 1] }) {
  head.writeUInt8(version[0], 0);
  head.writeUInt8(version[1], 1);
```

定位这个差异的办法是对着抓包逐字节比：用 python 监听本地端口收下 ipptool 的请求体，
再让 node 生成同参数的请求体，`hexdump` 对齐——差异出现在第 8 字节之后（组标记 `0x01`
之后紧接的属性），靠肉眼看是看不出来的。

**4. 界面上直接亮出来。** 打印机卡片的指示灯改为跟随**设备**状态（`p.device.blocked`），
不再只看 CUPS 队列；故障徽章显示「设备故障」，原因行显示「当前故障：卡纸（JAM REAR）」。

> 顺带说明：`/api/state` 只对**当前默认打印机**做一次设备探测，避免装了很多台时
> 串行探测把接口拖慢（每台最多 5 秒超时）。


### 「配置不正确」的三个真实分支（0.2.4 修完）

用户实测遇到同一句报错，背后是**三个互相独立**的原因。0.2.3 只解决了第一个。

**分支一：设备在报故障（0.2.3 已修）**

`printer-state-reasons = media-jam` / `JAM REAR`。见上一节。

**分支二：设备上的 IPP 入口失效了，但 CUPS 里还留着旧地址**

这是最坑的一个。同一台 Brother HL-2250DN，`printer-uri-supported` 明明列着
`/duerqxesz5090`，但实际请求它返回：

```
status-code = server-error-internal-error (No request sent.)
Bad HTTP version (1.0)
```

而 `/ipp/port1` 和根路径 `/` 都正常，9100 也照旧能收 PCL。设备固件升级、恢复出厂、
换网络之后都可能出现这种"旧入口悄悄坏掉"的情况。CUPS 里留着旧地址，ipp 后端就
永远返回 status 4，用户看到的就是"打印机配置不正确或打印机已不存在"，而且
**重装、重新添加打印机还会再踩一次**。

0.2.4 在添加打印机时就校验：

```js
export async function resolveDeviceUri(deviceUri) {
  const targets = statusTargets(deviceUri);
  if (!targets.length) return { uri: deviceUri, changed: false };
  if (await queryDevice(deviceUri)) return { uri: deviceUri, changed: false };  // 能用就不动
  // 原地址问不动 → 按 socket:9100 → /ipp/port1 → 根路径 顺序找替代
  …
  if (open) return { uri: `socket://${host}:9100`, changed: true, reason: '原 IPP 入口无响应，已改用 9100 端口直连' };
}
```

`upsertPrinter()` 一进来就调它，并把 `deviceUri` 换成可用的那个。
实测：用失效的 `ipp://192.168.2.7:631/duerqxesz5090` 添加，实际落地为
`socket://192.168.2.7:9100`，`note` 里写明原因，作业能正常出纸。

> 校验失败不阻塞添加——用户可能就是要先接入一台暂时离线的打印机。

**分支三：CUPS 的 state-reasons 是粘性的**

一次卡纸之后，即使打印机已经恢复、测试页都打出来了，`media-jam-warning` 仍可能
挂在队列上，直到有作业成功跑完才清除。用户看到"还显示卡纸"，会以为打印机坏了。

两层处理：

```js
// 1. 设备状态优先：设备说自己是好的，就把队列里的历史告警压掉
export function preferDeviceTruth(printer, device) {
  if (!device || device.blocked) return printer;
  const stale = …;  // media-jam / media-empty / cover-open / offline …
  return { ...printer, stateReasons: …, reasonText: …, staleReasons: stale };
}

// 2. 队列被后端停用但设备已恢复 → 自动重新启用
export async function autoRecover(printer) {
  if (printer.state !== 'stopped') return { recovered: false };
  const dev = await deviceStatus(printer.deviceUri).catch(() => null);
  if (!dev || dev.blocked) return { recovered: false, device: dev };   // 设备没好就不拉
  await run('/usr/sbin/cupsenable', [printer.name]);
  await run('/usr/sbin/cupsaccept', [printer.name]);
  return { recovered: true, device: dev };
}
```

`autoRecover()` 挂在两处：

- `GET /api/state`：只对**当前默认打印机**做，避免多台设备串行探测拖慢接口
- `POST /api/print`：对**任意**打印机做，因为用户可能直接往非默认队列提交

两处都要求"设备确实不 blocked"才恢复，否则会把卡纸中的队列反复拉起。

**顺带解决的：socket:// 也能查状态**

修分支二会把队列改成 `socket://ip:9100`，而 socket 没有状态查询能力，
设备故障就又看不到了。所以 `statusTargets()` 对 socket/lpd 地址反推 IPP 入口：

```js
if (m) return [`ipp://${m[2]}/ipp/port1`, `ipp://${m[2]}/`];
```

9100 和 631 通常是同一台设备，CUPS 用 socket 出图是为了可靠（不做协议协商），
查状态走 631 完全没问题。实测 `deviceStatus('socket://192.168.2.7:9100')` 能返回
`{state:'idle', message:'Online', accepting:true, blocked:false}`。


## 界面布局（0.2.5）

提交按钮从打印参数区底部搬到顶栏，紧跟「刷新」右边：

```
🖨 打印中心   打印  打印机  队列  设置        [CUPS 正常·1 台] [刷新] [开始打印]
```

三个配套处理：

| 处理 | 原因 |
|---|---|
| 只在「打印」页显示 | 按钮在顶栏，任何页都点得到；在队列页点它会把打印页残留的文件提交出去，属于误触 |
| 提交成功后自动切到「队列」页 | 按钮不在视线下方了，不跳转的话用户只能等 toast 消失才知道结果 |
| 窄屏（≤720px）顶栏换行、收起品牌名 | 否则按钮会被挤出屏幕。优先保按钮可见可点 |

`syncPrintButton()` 在 `switchTab()` 里调用，按 `currentView` 决定 `hidden`；
按钮的启用/禁用仍由 `updatePrintButton()` 管（有文件 + 有选中打印机 + 不在提交中）。

## 证件模式（0.2.7）

打印身份证、银行卡、护照这类**翻拍/复印件**，默认链路会出三个问题：

| 症状 | 真因 |
|---|---|
| 整张发灰、看起来「特别黑」 | 卡片内是防伪网纹（周期 3~4px、灰度 140~200）。激光半色调把接近白的像素落成稀疏墨点，整片看去就是脏灰 |
| 还有「细网格」 | 同上。全局阈值只压得掉比阈值亮的像素，网纹暗线落在阈值下方，原样保留 |
| 文字发糊 | 有效分辨率常只有 150dpi，600dpi 引擎要 4960px，放大 4 倍必然虚 |

还有两个容易忽略但影响很大的问题：**卡片外的拍摄背景**（桌面/白纸，印出来是实心黑块）、**卡片自身的暗边框**（复印件边缘的投影，成品四周一圈黑框）。

勾选「证件模式」后，图片走这条链：

```
原图
 ↓ 裁切      非白外接框 + 跳过硬投影 + 内缩 4%（切掉卡片暗边框）
 ↓ 光照均匀  大半径模糊估背景亮度，除回去
 ↓ 网纹抑制  局部最大/最小值的差 → 自适应阈值 K，差小的打白（网纹），差大的保留（笔画）
 ↓ 色阶      150~240 线性拉伸，只抬浅色
 ↓ 去墨点    5x5 窗口暗像素密度 < 28% 的孤立点打白
 ↓ 空白区    15x15 窗口几乎无笔画的区域，中间灰全打白
 ↓ 锐化      UnsharpMask(radius=1.2, percent=100)
 ↓ 排版      A4 @ 300dpi，页边距 12mm
```

### 为什么是自适应 K，不是固定阈值

固定阈值（0.2.6 用的 208）只压得掉比 208 亮的像素，而这张真实复印件的网纹暗线落在 140~200，全部漏过。

自适应 K 的做法是看**局部动态范围**：

```python
gmax = MaxFilter(size=19)(a)     # 窗口内最亮
gmin = MinFilter(size=19)(a)     # 窗口内最暗
K = clip((gmax - gmin) * 0.62, 16, 120)
out = where(a > gmax - K, 255, a)  # 离局部最亮不到 K 的打白
```

- 底纹区：最亮接近白、最暗是网纹线，范围小（几十级）→ K 小 → 大量打白
- 文字区：最亮是纸白、最暗是笔画，范围大（一百多级）→ K 大 → 笔画留下

固定 K 要么网纹留残留，要么把照片打成白块。

### 走过的弯路（都验证过，别再试）

| 方案 | 结果 |
|---|---|
| Sauvola 自适应二值化 | 背景干净，但卡片边缘全黑、照片脸部被削平 |
| FFT 陷波（频域去网） | 引入严重振铃伪影，整张出现同心波纹 |
| 中值滤波 5x5 | 网纹去了，细笔画也一起被吃掉 |
| 形态学闭运算 | 同中值，笔画断裂 |
| 只提高 k_ratio 到 0.78~0.90 | 网纹干净但文字开始断裂（「萨家荣」变「莎家某」） |
| 把内嵌图升到 300dpi | 源图只有 155dpi 有效信息，插值不能恢复细节，但能让驱动少做一次粗糙放大 |

最终落在 `k_ratio=0.62, k_cap=120, size=19` —— 文字完整、网纹基本干净、照片层次还在。

### 静态资源缓存（0.2.7 修）

原来 `app.js` 给了 `Cache-Control: public, max-age=300`。升级后 5 分钟内打开界面，浏览器还在用旧 JS——表现出来就是「勾了证件模式，但请求里根本没有这个参数」。改成 `no-cache` + 内容指纹 `ETag`：没变走 304 不重传，变了立刻生效。

### 历史记录预览（0.2.7 新增）

队列页的历史作业多了「预览」按钮。它用**作业当时保存的 `options`** 重算，而不是当前面板上的值——否则看到的是「现在这么打」，不是「当时那么打」。

```
jobs/{id} → options + printer → preview?printer=X&paper=A4&docmode=certificate...
```

## 已知限制

- **不自己改文件权限**。想打印 NAS 上的文件，必须先在应用设置里授权目录；应用不会也不能绕过这一步。
- **同一台机器上的设备队列共用**。删掉队列会连系统其它打印需求一起消失，所以只删自己建的那几台。

- 只处理 PDF 渲染链路，不支持打印机专有的 PCL/PS 直通（`document-format` 固定为 `application/pdf`）。
- 不支持的输入格式会在提交时报 `不支持的文件类型：xxx`，不会静默丢弃。
- 作业状态依赖轮询（首轮 1.5 秒，之后 3 秒），不是推送。
- 服务重启会丢失内存中的跟踪器，启动时用 `reconcileJobs()` 向 CUPS 重新对齐状态。
- 打印机离线时 CUPS 会把作业停在 `processing`，界面显示「打印中」并在黄色行给出 CUPS 的原始原因（如 `打印机暂时不存在或不可用。`）。这是 CUPS 的真实状态，打印机恢复后会自行继续。

## 上架状态

**源码已开源：<https://github.com/wintsa123/fnprint>**，`0.2.1` 可本地安装使用（`--nosign` 包，需在应用中心接受本地应用风险提示）。

对照官方上架要求（`docs/quick-started/publish-application.md`、`docs/faq.md`、`docs/core-concepts/app-signing.md`），当前状态：

| 项目 | 现状 | 是否需要改 |
| --- | --- | --- |
| 架构 | `platform = x86` | ✅ 已改。原来填 `all` 但只在 amd64 验证过；官方要求填 `all` 必须两种架构分别验证 |
| 运行身份 | `run-as = root` + `runuser` 降权 | ⚠️ 本地版保留，商店版应改 `package` |
| 签名 | `--nosign` | ⚠️ 需平台签发证书重签 |
| 端口声明 | 未声明 `service_port` | ⚠️ 可选直连端口是用户自选，不适合静态声明 |

### 关于 `run-as=root`

官方文档 `docs/faq.md` 原文：「配置 `run-as=root`，或 Web 服务、后台监听进程长期以 root 运行的应用不能上架。」同时 `docs/core-concepts/privilege.md` 允许**生命周期脚本**用 Root 模式做特权准备，并要求降权后再对外服务。

本项目实际结构符合后者的精神——`config/privilege` 虽写 `run-as: root`，但常驻服务早已降权：

```bash
# cmd/main:95
setsid runuser -u fnprint -- env ... node "${APP_DIR}/server/server.mjs"
```

实测进程树印证了这一点：

```
3229805  1        root     runuser -u fnprint -- env PATH=... node server.mjs
3229810  3229805  fnprint  node server.mjs          ← 真正对外服务的是这个
```

root 只用于两件事：`install_callback` 把 helper 装到 `/usr/local/lib/fnprint/`、写 `/etc/sudoers.d/fnprint-driver`。但审核看的是 `config/privilege` 这个字段本身，所以**商店版必须改成 `package`**。

### 改成 `package` 的代价（已实测）

我临时把 `run-as` 改成 `package` 装了一遍，结论是**打印功能完全正常，只有「自动装厂商驱动」这一项退化**：

```
[install] 驱动助手部署失败（联网安装驱动将不可用）
→ 服务正常启动，state ok，printers ['BRIPP']，656 个 PPD 仍可用
→ 提交打印：Jmxd0r0kwe071c7 → pages 1 / sheets 1（CUPS 队列正常，打印机本体离线）
→ drivers/health: canInstallDrivers=false
```

原因是 `package` 模式下生命周期脚本即普通用户，既写不了 `/usr/local/lib/`，也写不了 `/etc/sudoers.d/`。这时候能用的驱动是 CUPS 自带的（`generpcl` / `generic` / `pwgrast` / `everywhere`），够覆盖绝大多数 PCL/PostScript 打印机。

针对这个情况，`drivers.mjs` 已加友好的降级路径：

- `installDriver()` 在调用 sudo 前先查 helper 是否存在，不存在就直接抛出可操作的说明（「请在 NAS 上执行 `sudo apt-get install -y printer-driver-xxx`」），不再把 `sudo: a password is required` 原样丢给用户；
- `driverHealth()` 把缺失的 helper 标为 `optional: true`、`ok: true`，并返回 `canInstallDrivers: false`；
- 前端驱动面板顶部显示黄色提示条，厂商驱动按钮变灰显示「需手动安装」，`title` 里带完整命令。

截图对比：root 模式下是五个绿勾；package 模式下前两项变成 `–`（可选跳过），并多出一条黄色说明。

### 上架前要做的三件事

1. **换证书**：在 [开发者中心](https://developer.fnnas.com/console/) 申请账号 → 开发者证书管理 → 上传 CSR → 下载 `.crt` → `fnpack cert import -key ./developer.key -crt ./developer.crt` → `fnpack build`（不带 `--nosign`）。
   - 本仓库已备好一份符合官方 `-subj` 格式的 CSR：见下节。
2. **改运行身份**：`config/privilege` 改 `"run-as": "package"`，并从 `install_callback` / `uninstall_callback` / `upgrade_callback` 里移除 helper 部署与 sudoers 写入（保留 `main start/stop` 与数据目录属主纠正）。
3. **补 `service_port`**（可选）：直连端口是用户在设置页自选的（默认 8099），静态声明会和这个设计冲突。若审核要求，可改成固定 8099 并在 `checkport=true` 时由系统预检。

### 签名材料（不入库）

`.gitignore` 已排除 `certs/`、`*.key`、`*.crt`、`*.pem`。生成 CSR 的过程：

```bash
mkdir -p /vol1/fnprint-signing && cd /vol1/fnprint-signing
openssl req -new -newkey rsa:2048 -nodes \
  -keyout developer.key -out developer.csr \
  -subj "/CN=fnOS Development/O=fnOS/OU=P1"
chmod 600 developer.key
# 只上传 developer.csr，私钥留在本机
```

**私钥绝不能进仓库、不能进 `.fpk` 包。**
