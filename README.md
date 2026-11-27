# Shadowmoon Photo

> 大图秒开，看图不打断

看图软件的痛点是慢和打断：等加载、弹窗遮挡、缩放卡顿。

属于 **Shadowmoon** 桌面应用家族。每个应用都能单独使用，接入协作总线后可与其它应用联动 ——
散是满天星，聚是一个整体。

## 功能

- 大图秒开，预加载相邻图片
- 滚轮缩放、多种适应模式
- 按名称 / 时间 / 大小排序
- 信息面板显示尺寸与元数据

## 技术栈

- **外壳**：Tauri 2（Windows 原生窗口 + WebView2）
- **前端**：React 19 + TypeScript + Vite
- **后端**：Rust

## 开发

```bash
npm install

npm run dev        # 前端开发服务器，默认 http://localhost:1426
npm run tauri dev  # 启动桌面外壳（会自己拉起上面的 dev server）
```

后端测试：

```bash
cd src-tauri
cargo test
```

## 打包

```bash
npm run tauri build
```

产物在 `src-tauri/target/release/bundle/` 下（NSIS 安装包）。

## 许可

[MIT](LICENSE)
