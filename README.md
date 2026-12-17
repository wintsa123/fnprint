# 打印中心（fnprint）— 飞牛 fnOS 应用

局域网打印机接入 + 远程文件打印。装在 NAS 上，手机、电脑、平板在任何网络下都能把文件丢给家里的打印机。

> 当前版本 **0.3.3**。飞牛应用中心管理 Docker 容器，容器运行独立的 CUPS。

## 能力概览

- **打印效果预览**：读取可访问的打印机 PPD，用 CUPS 的 `pdftopdf` 生成预览，支持翻页、跳页、全屏、滚轮缩放、拖动平移。
- **从 NAS 打开文件**：浏览打印中心的共享目录，直接挑选 NAS 上的文件打印，不必先下载再上传。
- **参数随打印机走**：不支持的选项自动隐藏（那台只有单面的机器不会给你一个双面下拉），面板可一键折叠。

| 能力 | 说明 |
| --- | --- |
| 打印机接入 | 扫描局域网（DNS-SD / mDNS）或 USB 直连自动发现，列表里逐台「添加」；也可手填设备地址 |
| 驱动管理 | 按厂商、型号和 USB 设备 ID 推荐驱动。使用容器内置厂商和通用驱动 |
| 文件来源 | 本地上传（拖放 / 「浏览本地文件」）、从 NAS 打开（打印中心共享目录）、公网或内网 URL 拉取、Samba/FTP 共享目录投递 |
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

在「添加打印机」弹窗里选择与设备匹配的驱动。通用驱动和常见厂商驱动在构建镜像时安装，驱动随应用版本更新。

### USB 直连打印机

打印机物理连接到 NAS 后，在「添加打印机」弹窗切到「USB 直连」即可看到设备。USB 设备不通过 DNS-SD 广播，而是由 CUPS 的 `usb` 后端读取 IEEE 1284 设备 ID 枚举（`lpinfo -l -v --include-schemes usb`）。

容器以非 root 用户运行，USB 接入需要同时满足：

- Compose 已将宿主 `/dev/bus/usb` 以 bind mount 映射进容器（不用 `devices:` 的静态节点映射，否则容器启动后热插拔的打印机不会出现），并用 `device_cgroup_rules` 放开 USB 字符设备访问；同时把 `lp` 组（默认 GID 7）加入附加组。
- 宿主 udev 将 USB 打印机设备节点设为 `lp` 组、`0660` 权限。安装/升级时由 `cmd/install_callback` 写入 `/etc/udev/rules.d/99-fnprint-usb.rules` 并重新加载，卸载时清理。
- 容器镜像中的 `/usr/lib/cups/backend/usb` 对应用用户可执行（Dockerfile 中已 `chmod 0755`）。

添加时默认「自动匹配驱动」：先按 1284 设备 ID 和型号在已安装 PPD 里匹配具体型号（brlaser、escpr、foo2zjs、splix、gutenprint、hpcups 等，需要闭源插件的 PPD 会跳过），匹配不到再依次回退通用 PCL、PostScript、PWG Raster 和 raw。也可以在驱动面板里为 USB 打印机手动指定驱动。缺少的驱动包需要在镜像构建阶段加入 Dockerfile。

如果「USB 直连」显示不可用或为空：确认打印机已开机、USB 线为数据线并直连 NAS；执行 `lsusb` 和 `docker exec -e CUPS_SERVER=/run/fnprint/cups.sock fnprint-service lpinfo -l -v --include-schemes usb` 检查系统是否识别到 USB 设备，以及容器内是否可见 `/dev/bus/usb`。从旧版升级后重启一次打印中心，让新的 bind mount 生效；之后插拔打印机直接点「重新扫描」即可。

### 型号覆盖判定

驱动清单里每个厂商驱动都带 `models` 数组。匹配时厂商命中只算「可能相关」，**型号不在 `models` 里就标注「不覆盖此型号」并排到通用驱动之后**。

实例：`printer-driver-brlaser` 覆盖 HL-2270DW / HL-2220 / HL-2030 / HL-2140，但没有 HL-2250DN。用 brlaser 的 2270DW PPD 驱动 2250DN 会打出乱码或空白，比用通用 PCL 更糟 —— 所以界面显示「未找到覆盖此型号的厂商驱动，建议先用通用驱动」，把 brlaser 折叠到下方并标注原因。

### 驱动清单来源

内置清单覆盖 Brother / HP / Epson / Samsung / Canon 等常见厂商，随包分发，离线可用。设置页可填外部清单 URL，拉取后**按 `id` 与内置清单合并**（外部只写增量即可），失败自动回退内置并提示。

### 权限模型

生命周期脚本、Node 和 CUPS 使用飞牛分配的应用 UID/GID。统一网关通过组权限访问 `app.sock`。独立 CUPS 只监听应用私有 Unix Socket，飞牛管理员可在网页内创建和管理打印队列。

## 打印参数

界面选项 → IPP 属性 → CUPS。关键设计：**先读打印机能力集，不支持的项直接丢弃并在作业上标注原因**，而不是静默忽略或报错。

```
applied: {paper: 'iso_a4_210x297mm', copies: 2, numberUp: 2, ...}
dropped: ['打印机不支持双面打印', '打印机不支持 彩色 模式']
```

能力集来自 `Get-Printer-Attributes`，字段包括 `media / mediaSource / mediaType / sides / numberUp / copies / orientation / colorMode / quality / resolution / outputBin / finishings / documentFormats / markerLevels`。

打印机列表里的「打印测试页」是一个下拉菜单：

- **打印测试 1 页**：与原来一致，用应用生成的测试页走完整的 PDF → CUPS 链路，可以验证纸张、驱动和渲染是否正常。
- **打印机原生打印测试**：让打印机自己生成自检页，不经过应用的 PDF 转换。驱动声明了 CUPS 自检命令时发送 `application/vnd.cups-command`；常见的 Brother 网络/USB 队列支持 PJL 时改用 raw 作业发送 `@PJL EXECUTE TESTPRINT`。当前驱动不支持时该选项置灰。

## 从 NAS 打开文件

容器挂载 `fnprint/inbox` 和 `fnprint/archive`。「从 NAS 打开文件」从这两个目录选择可打印文件。其他目录中的文件可通过网页上传。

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
- 优先使用可读的 CUPS PPD，其次使用旧版留下的应用内 PPD 副本。缺少可读 PPD 时可以查看原样预览。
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
│   ├── privilege            # 运行用户 fnprint
│   └── resource             # Docker 项目和应用共享目录
├── ICON.PNG / ICON_256.PNG
├── app/
│   ├── docker/              # 容器构建和 Compose
│   ├── ui/
│   │   ├── config           # 桌面入口 + 网关路由（gatewayPrefix/gatewaySocket）
│   │   └── images/          # 64/256 图标
│   └── server/
│       ├── server.mjs       # HTTP 服务、路由、鉴权、作业编排
│       ├── data/
│       │   └── drivers.json            # 内置驱动清单（厂商驱动 + 通用驱动）
│       ├── lib/
│       │   ├── ipp.mjs      # 零依赖 IPP 编解码（含 1setOf 多值）
│       │   ├── cups.mjs     # CUPS 门面：打印机/作业/发现/驱动枚举
│       │   ├── drivers.mjs  # 驱动清单、推荐和历史登记
│       │   ├── convert.mjs  # 任意格式 → PDF
│       │   ├── multipart.mjs# 流式 multipart 解析
│       │   └── store.mjs    # 配置/作业/文件持久化
│       └── public/          # 零依赖前端（原生 JS）
└── cmd/                     # 生命周期脚本 9 个
    ├── main                 # start / stop / status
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
| 独立 CUPS 配置和队列 | `${TRIM_PKGVAR}/cups` |
| 旧版驱动登记 | `/vol1/@appdata/fnprint/data/drivers/installed.json` |
| 服务日志 | `/vol1/@appdata/fnprint/fnprint.log` |
| Unix Socket | `/vol1/@appcenter/fnprint/app.sock`（`fnprint:www-data`，660） |
| 投递共享目录 | `/vol1/@appshare/fnprint/inbox` |
| 归档共享目录 | `/vol1/@appshare/fnprint/archive` |

- 上传缓存 7 天自动清理，上限 400 个；作业历史上限 500 条。
- 卸载不删 `@appdata`（保留配置）；重装后配置延续。

## 共享目录投递

把文件放进 `inbox` 共享目录（Samba / 文件管理器 / 手机 App 均可），应用按轮询间隔自动提交打印，完成后移入 `archive` 并加时间戳前缀。

- `打印后不移动原文件` 勾选则原地保留。
- 跳过 `.` 开头的隐藏文件和 `.tmp/.part/.crdownload/.download` 临时文件。
- 打印机暂时不可用时**不登记已处理**，等打印机恢复后会重试（不会永久漏打）。
- 定时轮询与手动「立即扫描」之间有互斥闩锁，不会重复提交。

## 构建与安装

```bash
cd /vol1/fnprint-src
fnpack build -d fnprint --key /path/to/developer.key --cert /path/to/developer.crt
/usr/trim/bin/appcenter-cli install-fpk /vol1/fnprint-src/fnprint.fpk -v 1
```

安装时由应用中心加载 Compose，自动从 GHCR 拉取预构建的 `ghcr.io/wintsa123/fnprint:0.3.3` 镜像并启动服务。发布 FPK 前，需要让该版本镜像可匿名拉取。

在发布端构建镜像：

```bash
docker build --platform linux/amd64 -t ghcr.io/wintsa123/fnprint:0.3.3 -f app/docker/Dockerfile app
docker push ghcr.io/wintsa123/fnprint:0.3.3
```

从原生版升级后，在应用内重新添加打印机。配置和历史沿用原数据目录，旧作业状态请在原 CUPS 队列中查看。

```bash
/usr/trim/bin/appcenter-cli start   fnprint
/usr/trim/bin/appcenter-cli stop    fnprint
/usr/trim/bin/appcenter-cli uninstall fnprint
```

开发调试可用 `--nosign`。官方送审使用飞牛开发者证书签名的包。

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

健康检查：`GET /healthz` → `{"ok":true,"version":"0.3.3"}`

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
| POST | `/api/printers/:name/native-test` | 提交打印机原生自检（CUPS 自检命令或 Brother PJL）；不支持或设备被阻塞时返回 409 |
| GET | `/api/discover?force=1` | 局域网 + USB 扫描（15 秒缓存；USB 候选带 `source: "usb"`，并返回 `usbAvailable` / `usbReason`） |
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

> 取消应用账号之外的作业需要 CUPS 授权。0.2.9 安装包按包用户权限运行。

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

- 直接浏览 NAS 文件的范围是打印中心的共享目录。其他目录可通过网页上传。
- 此版本支持局域网打印机和 USB 直连打印机；并口、串口等其他连接方式尚未提供。
- 普通打印只处理 PDF 渲染链路，不支持把用户文件按打印机专有的 PCL/PS 直通（`document-format` 固定为 `application/pdf`）。打印机原生自检是唯一例外，只发送固定的自检命令或 PJL 文本。
- 不支持的输入格式会在提交时报 `不支持的文件类型：xxx`，不会静默丢弃。
- 作业状态依赖轮询（首轮 1.5 秒，之后 3 秒），不是推送。
- 服务重启会丢失内存中的跟踪器，启动时用 `reconcileJobs()` 向 CUPS 重新对齐状态。
- 打印机离线时 CUPS 会把作业停在 `processing`，界面显示「打印中」并在黄色行给出 CUPS 的原始原因（如 `打印机暂时不存在或不可用。`）。这是 CUPS 的真实状态，打印机恢复后会自行继续。

## 上架状态

**源码已开源：<https://github.com/wintsa123/fnprint>**，`0.2.1` 可本地安装使用（`--nosign` 包，需在应用中心接受本地应用风险提示）。

0.3.3 是 x86 Docker 版。通过 `fnpack build` 使用飞牛开发者证书生成送审包。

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
