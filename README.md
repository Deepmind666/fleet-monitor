# 多机资源监控 · Fleet Monitor

通过 Tailscale 或 ZeroTier，在一个面板查看 Windows、macOS 和 Linux 机器的 CPU、内存、磁盘、网络与 GPU 负载。支持查看已配置推理服务的活跃请求，以及 Apple Silicon 的统一内存压力。

![Fleet Monitor 总览界面，使用演示设备与合成指标](docs/dashboard.png)

## 快速开始

1. 在控制台和目标机器上加入同一个 Tailscale 或 ZeroTier 网络。目标机器应允许来自控制台组网地址的 TCP 9111 入站。
2. 安装 Node.js 22 LTS 或更新的 LTS 版本。在仓库根目录运行 `npm ci` 和 `npm start`，打开桌面控制台。
3. 在「机器与部署」复制访问令牌，导出 `fleet-agent.js`，把文件复制到目标机器。运行下面的命令，将 `YOUR_TOKEN` 替换为刚复制的令牌。

   ```sh
   node fleet-agent.js --port 9111 --token YOUR_TOKEN
   ```

4. 在桌面控制台选择「添加机器」，填写名称和目标机的组网地址，端口填 `9111`，点击「测试」。Tailscale 也可以用「从 Tailscale 导入」或填写 MagicDNS 名称。ZeroTier 在手动添加时填写控制器分配的 Managed IP。

只看控制台所在的机器时，在设备列表中添加 `127.0.0.1:9111`（地址和端口分别填写），即可使用内置采样器。远端探针可加 `--bind` 绑定到自己的组网地址。需要用户登录后自动运行时，使用设置页提供的 `--install` 命令。

## 断线恢复

- 组网在线表示设备仍在网络里。面板以是否实际收到探针数据判断采集状态。
- 在「机器与部署」里可为同一台机器填写备用地址和端口，例如一条独立的 SSH 本地转发，或目标机的另一个组网地址。默认使用主地址，连接失败会尝试备用地址。已恢复的路径会继续使用，直到它再次失败。
- 暂时取不到数据时，面板保留最后一次采样最多 60 秒，标出采样时间；活跃模型只显示实时采集结果。后台持续重试。
- 探针还可以用 `--push http://控制台组网地址:9112/push --push-id 设备名称` 主动上报。设备名称应与面板内的名称一致，控制台与探针使用同一令牌。

## 模型活动

在被监控机器的用户目录下创建 `.fleet-monitor/model-services.json`，填写实际服务端口。服务必须提供本地状态接口。默认不采集未配置的服务，卡片仅显示活跃请求或排队中的模型。

```json
[
  {"name": "My oMLX model", "port": 8000},
  {"name": "My llama.cpp model", "port": 8080, "type": "llama"}
]
```

macOS 上的 oMLX 使用 `/api/status`。Windows 上的 llama.cpp 使用 `/slots`，路由模式可填写 `"type": "llama-router"`。若本机状态接口要求鉴权，在本地文件中添加 `"key"`。保留该文件在目标机上，令牌与 API key 均由使用者自行配置。

## 构建与安卓配对

- Windows 使用 `npm run dist`，macOS 使用 `npm run dist:mac`。桌面源码也可通过 `npm start` 运行。
- Android 通过 Bash、JDK、Python 3 和 Android SDK 平台 36、构建工具 36.0.0 构建。设置 `ANDROID_SDK_ROOT`、`ANDROID_KEYSTORE`、`ANDROID_KEYSTORE_PASSWORD_FILE` 和签名别名 `ANDROID_KEY_ALIAS`，再运行 `bash android/build-apk.sh`。
- 打开安卓端，填入运行中的桌面控制台的组网地址和端口 `9112`，再填同一个 Fleet Monitor 令牌。手机需能通过组网访问控制台。桌面端代理读取监控数据，APK 在本机首次配对时保存配置。

探针和控制台传输使用 HTTP。将端口访问限制在可信组网，使用 Tailscale ACL、ZeroTier 流量规则或主机防火墙控制访问。指标含主机资源、进程和登录账号信息，授权应覆盖这些数据。

## License

[MIT](LICENSE)
