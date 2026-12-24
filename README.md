# worktablet

已安装的版本可直接从「应用程序」或桌面快捷方式打开。默认进入[书架](daily/README.md)，书架右侧可直接使用工作台文件、标签、浮窗、问答和框选。按 ⌘3 打开图书馆，按 ⌘1 回到书架。Mac 登录后会自动启动眼镜接收器。收到照片或录音时，接收器会尝试在后台打开 worktablet。日常使用无需浏览器插件。

点虚线框按钮，框选照片或文稿里的图片，从框内拖到编辑中的 Note 即可插入截图。按住 Shift 拉框可以强制在本机截图。普通框选遇到文字或 PDF 等需要判断的区域时，工作台会通过云服务器发给[豆包](notebook/desktop/README.md#框选复制和拖放)，图表保留为截图，文字和公式可复制为原文和 LaTeX 源码。问答圈画在结束时发送保留的区域。

在桌宠旁的常驻输入框里输入问题，按回车即可查书、读 Note 或整理图书馆。双击桌宠或按 ⌘⇧J 可展开完整对话。DeepSeek 回答会在气泡里边生成边排版 Markdown 和 LaTeX。点右上角的复制图标可取得源码。点「＋」再选「导入 PDF」在本机逐页解析并建立向量索引，扫描页会按工具授权设置发给豆包。也可以说「记住我希望先看例题」，保存后跨会话生效。提交问题时会将选区文字和来源、相关记忆和工具返回的资料提供给 DeepSeek。两种模型都通过[云端服务](daily/README.md#存储与维护)调用，首次构建前请配置设备地址与凭据。详见 [worktablet Agent](agent/README.md)。

直接描述想做的事。助手会按需查书、阅读选区或处理文稿，复杂任务可分步执行。运行时可暂停，点「＋」再选「查看任务」可恢复。在「＋」菜单勾选「自动允许所有工具调用」后，写入、下载、记忆、全馆读取和上传扫描页等操作会直接执行。这项设置保存在当前 Mac 上，可随时取消勾选。

## 使用眼镜

- 正常开机后短按外接 D0（GPIO1）拍照，照片在当前页签弹出，可拖动、调整窗口大小和缩放。
- 按住 D0 满 0.5 秒开始录音，保持按住说话，松手停止，最长 20 秒。桌宠头顶的对话气泡随音量显示波形，Mac 用苹果本地普通话模型边听边转写。松手定稿后只显示可复制的文字，右键可切换记录。关闭桌宠时使用页签下的语音小窗。
- 按住外接 D1（GPIO2）约 2 秒，灯亮后松手进入深度休眠。短按一次 D1 唤醒，启动黄灯熄灭后可使用 D0。唤醒时按住不放也不会再次休眠，先松开才能识别下一次长按。两个按钮分别接 GND，板载 BOOT 留作烧录。
- 实时语音走加密蓝牙，连接就绪时无需等待 Wi-Fi。照片优先走可互通的 2.4 GHz Wi-Fi，失败可回退到蓝牙。语音流不完整或接收端不兼容时，眼镜在松手后尝试用 Wi-Fi 补传。未传录音仅暂存在板上，重启、深睡或下一次录音可能覆盖它。
- Mac 接收器将互通检查、照片和录音补传端口绑定到 Wi-Fi 网卡，只向当前配对的眼镜提供该网卡的 IPv4 地址。若热点禁止设备互访或 Mac 到眼镜的回程被 VPN 接管，即使同连热点也可能回退到蓝牙。互通失败后，若接收器观察到回程从隧道恢复到所绑定的 Wi-Fi 网卡，会在原蓝牙会话上自动重试一次。接收器只读取这条路由，不改系统设置。
- 本机状态接口 `http://127.0.0.1:17864/status` 的 `wifiInterface` 表示绑定的网卡。`lastProbeAt` 表示当前会话上一次收到有效互通请求的时间戳，`status` 为 `ready` 表示眼镜已确认互通。实际传图看 `lastPhotoAt` 是否更新及接收日志的“已保存 … 字节（Wi-Fi）”。
- 眼镜和 Mac 的本地交接目录是 `~/Library/Application Support/worktablet/received/`。扫描成功后旧原图和处理目录会按原有规则清理，已打开的照片有独立副本。转写保存在 `received/.workbench-transcripts/`，验证文字写入后自动删除对应的新 WAV。旧录音、无有效文字和转写失败的文件保留在 `received/audio/`。

### 眼镜省电与唤醒（v5 固件）

电池供电时，空闲期间允许系统自动轻睡，保留蓝牙连接。轻睡时直接按 D0，第一次按键就有效，无需先按 D1。短按松手拍照，按住满 0.5 秒开始录音，松手停止。连接电脑 USB 时，调试端口会暂时阻止自动轻睡。

D1 只管深睡和唤醒，两种供电方式下都可用。进入深睡后，D0 不响应，需要先按 D1 唤醒。深睡时摄像头和麦克风保持停钟，Sense 扩展板仍接在共享的 3.3 V 电源上。

拍照可先取帧再等蓝牙连接。刚从深睡唤醒时，实时语音需等待终端恢复蓝牙订阅。连接前录下的声音只保留在板上内存里。

本机一次实测，D1 按实约半秒唤醒后，黄灯约 2.6 秒熄灭，Mac 约 7.0 秒恢复照片订阅、7.2 秒完成语音握手。第一次很快的轻点没有触发。需要实时语音时，等工作台连上后再按住 D0。实际重连时间取决于终端状态。

唤醒后，可通过 USB 串口（115200）发送一行 `WG_SLEEP_STATUS` 查询最近一轮记录。记录只保存在 RTC 内存中，断电或普通复位后无法追溯上一轮。

- `source=D1` 表示从 D1 深睡唤醒，`source=reset` 表示普通启动或复位。原始原因码在 `wake` 和 `reset` 中。
- `session_s` 是本轮深睡的估计秒数，-1 表示没有记录。`wake_ready_ms` 从深睡唤醒初期的 RTC 时间戳计到本地按键就绪，含引导和相机预热。普通启动时为 0。`ready_ms` 从系统高精度计时器启动算起。两者都不含传输和终端重连时间。
- `irq`、`pm` 和 `auto_ls` 分别表示按键中断、动态调频、自动轻睡是否已启用。`ls_count` 和 `ls_ms` 分别累计至少 1 ms 的轻睡回调次数及估算毫秒数。`prev_ls_count` 和 `prev_ls_ms` 保留上一次进入深睡前的统计。`irq_task_us` 仅计中断到按键任务开始处理的时间。
- `camera_stop=1`、`hold_errors=0x0`、`release_errors=0x0` 表示对应软件操作未报告错误。非零错误掩码的第 n 位对应 GPIO n。这些值无法测量电池电流。
- 蓝牙已连接时，`WG_LINK_STATUS` 中的 `first_sub_ms` 和 `first_voice_ms` 从系统高精度计时器启动算起，0 表示还没收到对应事件。深睡唤醒时，加上 `wake_ready_ms - ready_ms` 可换算到唤醒时间基准。

使用 Arduino 3.3.12 和 ESP-IDF 5.5.5 构建。将 [省电选项](scripts/esp32s3-power.defaults) 复制到乐鑫 Arduino Lib Builder 的 `configs/defconfig.wg_power`，在已配置依赖和工具链的构建目录执行 `bash build.sh -s -t esp32s3 -b idf-libs qio 80m opi_ram wg_power`。该目标只生成库，将同版本 Arduino 官方 S3 库的 `bin/bootloader_qio_80m.elf` 按原相对路径复制进生成的 S3 库。回到项目根目录，运行 `bash scripts/build_firmware.sh` 编译，默认查找 `build/v5-power/lib-builder/out/tools/esp32-arduino-libs/esp32s3`，其他路径可用 `WORKTABLET_ESP32_SDK` 指定。

## 项目目录

| 位置 | 用途 |
| --- | --- |
| `worktablet.app` | Mac 应用，内置运行环境、配网助手和接收程序 |
| [daily](daily/README.md) | 图书馆、书架、便签和云端 MySQL 服务 |
| [notebook/desktop](notebook/desktop/README.md) | Swift 桌面端、照片浮窗与录音浮窗 |
| [notebook](notebook/README.md) | 工作台编辑器网页源码与预览资源 |
| `src/worktablet/`、`scripts/` | Mac 接收器、蓝牙桥接、课件处理和后台服务 |
| `native/wifi_import/` | Mac 网络信息授权组件 |
| `hardware/sketch_oct12a/` | 眼镜主固件 |
| `tests/` | 接收、图像处理及固件逻辑测试 |

## 开发与更新

在项目根目录运行。桌面客户端使用原来的工作台网址、应用标识和本机 WebKit 存储。更新本地网页源码不会自动发布到服务器。

| 命令 | 用途 |
| --- | --- |
| `npm run build` | 重新构建并签名根目录的 worktablet 客户端 |
| `npm start` | 打开 worktablet |
| `npm run receiver:status` | 查看登录接收服务状态 |
| `python3 scripts/background_service.py install --app /Applications/worktablet.app` | 将开机接收器指向已安装的应用 |
| `npm run typecheck` 和 `npm test` | 检查 TypeScript 并运行接收测试 |
| `.venv/bin/python -m unittest discover -s tests` | 运行 Python 测试 |

开发构建使用 Xcode 命令行工具、Node 24 和 python.org 的 macOS Python 3.13。先运行 `npm ci`、`python3 -m venv .venv` 和 `.venv/bin/python -m pip install -e '.[ble,scan,images]'`。配置[设备地址与凭据](daily/README.md#存储与维护)后执行 `npm run build`，将生成的应用放进「应用程序」。运行 `python3 scripts/background_service.py install --app /Applications/worktablet.app` 可安装内置眼镜接收器。已安装的电脑不需要重做这些步骤。

图书馆的笔记、便签、层级和原件保存在云端。原工作台内的笔记及导入文档继续保存在应用本机存储。迁移前使用「文件 → 导出工作台备份」，另行保管本地照片、录音和转写。请勿公开分享 `received/` 或构建目录，它们可能包含个人文件或本机配置。

[桌面客户端](notebook/desktop/README.md) · [图书馆工具](daily/tools/README.md) · [第三方许可](THIRD_PARTY_NOTICES.md)
