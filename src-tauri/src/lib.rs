// 小茉 AI 的桌面/移动外壳。
//
// 它做的事很少，但每一件都必须做对：
//   1. 启动 Node sidecar（后端服务）；
//   2. 读 sidecar 写的端口握手文件，拿到真实端口；
//   3. 把 WebView 指到那个地址；
//   4. 退出时确保 sidecar 一起死掉（否则用户关了窗口，任务管理器里还挂着一个 node.exe）。
//
// 两个设计取舍值得说明：
//
// 【为什么不用固定端口】Node 起服务是异步的，端口要到 listen 回调里才知道。
//   如果两边约定死 8787，用户机器上被别的程序占了就是白屏，而且报错毫无线索。
//   这里让 Node 把真实端口写进文件，外壳读文件——天然支持"端口被占就换一个"。
//
// 【为什么用 channel 而不是直接 navigate】WebviewWindow 不是 Send，
//   在子线程里调它的方法编译不过。所以子线程只负责启动和等待，
//   结果通过 std::sync::mpsc 发回主线程，由主线程导航。
//
// 【⚠️ 桌面与移动的根本差异】Tauri 的 sidecar（externalBin）**不支持移动端**：
//   二进制根本不会被打进 APK，而且 Android 10+ 禁止从应用数据目录执行文件。
//   所以这里用 cfg 分成两条路：
//     - desktop：本地 Node 后端（原方案，真的能离线跑）
//     - mobile ：连远程后端（本地跑不了 Node，只能连服务器）
//   这不是偷懒，是平台限制。

use std::sync::mpsc::{self, Sender};
use std::sync::Mutex;
use std::time::Duration;

#[cfg(desktop)]
use std::path::PathBuf;
#[cfg(desktop)]
use std::time::Instant;

use tauri::{Manager, RunEvent, WindowEvent, WebviewUrl, WebviewWindowBuilder};
#[cfg(desktop)]
use tauri::Emitter;

/// 保存 sidecar 句柄，退出时用它杀子进程。
/// 只有桌面端有 sidecar，移动端这个字段永远是 None。
struct SidecarState(Mutex<Option<tauri_plugin_shell::process::CommandChild>>);

/// 托盘常驻开关的当前值（用户在「设置 → 界面 → 开机与关窗」里自己决定）。
/// 这一个值同时决定两件事：**托盘图标在不在**，以及点 × 是隐藏窗口还是真退出。
/// 两者必须一起——没有图标却把窗口藏起来，用户就再也找不回这个程序了。
/// 后端改它时通过 stdout 的 `XIAOMO-PREF` 标记实时送达外壳，不用重启
/// （见 src/core/desktop-prefs.ts 的注释）。
#[cfg(desktop)]
struct TrayState(Mutex<bool>);

/// 托盘图标的固定 id：拆建都按它找，避免一次标记写两遍后叠出两个图标。
#[cfg(desktop)]
const TRAY_ID: &str = "xiaomo-tray";

/// 子线程向主线程汇报的启动结果。
enum BootOutcome {
    Ready(String),
    Failed(String),
}

/// 握手超时：后端起不来时不能无限等，要给用户一个明确的错误。
#[cfg(desktop)]
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);

/// 轮询间隔：够快（用户几乎无感）又不至于把 CPU 打满。
#[cfg(desktop)]
const HANDSHAKE_POLL: Duration = Duration::from_millis(120);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default().manage(SidecarState(Mutex::new(None)));
    // 关窗留托盘的当前值；真正的值在 start_sidecar 读 desktop.json 时覆盖。
    // 移动端没有托盘，这个状态也就不存在（TrayState 本身是 cfg(desktop) 的）。
    #[cfg(desktop)]
    {
        // 缺省值必须和后端 src/core/desktop-prefs.ts 的 DEFAULTS 一致（用户拍的是默认关）：
        // 两边不一致时，第一次启动会「界面显示关闭、托盘却已经建起来」。
        builder = builder.manage(TrayState(Mutex::new(false)));
    }

    // shell 插件只在桌面端有意义（移动端没法跑 sidecar）。
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_shell::init());
        // 开机自动启动：只由 start_sidecar 按 desktop.json 里的 AUTOSTART 应用，
        // 这里 init() 只是把能力挂上（不 init 就拿不到 autolaunch()）。
        builder = builder.plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ));
        // 第二次点图标：不再叠一个后端进程，把已有窗口唤回前台。
        // 要 unhide：窗口可能是被"关窗留托盘"藏起来的，那时它根本没被销毁。
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main_window(app);
        }));
    }

    // opener：WebView 里 target=_blank 不会开新窗口，外链得交给系统浏览器。
    // 桌面和移动都要（「关于」里的开发者与 Issue 链接两端都有）。
    builder = builder.plugin(tauri_plugin_opener::init());

    // dialog：设置里选数据存储目录要原生文件夹选择器。
    builder = builder.plugin(tauri_plugin_dialog::init());
    // 通知：桌面和移动都要；浏览器开发环境会走 Web Notification 回退。
    builder = builder.plugin(tauri_plugin_notification::init());
    // process：改完数据目录后一键重启应用（仅桌面端，移动端没有"重启"语义）。
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_process::init());
        // updater：应用内检查更新。校验用的是 minisign 公钥（烧进包里），
        // 与 Authenticode 代码签名无关，所以不买证书也能有"这个包没被换过"的保证。
        // 注意界面此时跑在 http://127.0.0.1:端口 上，那是**远程 origin**，
        // 权限必须落在 capabilities/webview-remote.json，加在 default.json 里点了没反应。
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    builder
        .setup(|app| {
            let handle = app.handle().clone();

            // 先把窗口开出来（显示一个加载页），再去拉后端。
            // 反过来的话，用户点图标后会有几秒钟"什么都没发生"。
            let mut builder_window = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::App("loading.html".into()),
            )
            .title("小茉")
            // 桌面默认开到桌面布局尺寸（三栏需 ≥760px 宽，低于就走手机断点）。
            // min 宽度 780 > 断点 760：用户把窗口拉到最小也不会意外切成手机布局。
            // 移动端 Tauri 忽略 inner_size（全屏），此配置不影响 Android。
            .inner_size(1180.0, 800.0)
            .min_inner_size(780.0, 560.0)
            .resizable(true);

            // 无边框窗口：标题栏由页面自己画（App.tsx 的 <Titlebar/>），壁纸才能铺到窗口顶部——
            // 原生标题栏永远是一块实色，压在壁纸上非常突兀。拖拽靠 data-tauri-drag-region，
            // 最小化/最大化/关闭走 core:window 权限（见 capabilities/webview-remote.json）；
            // 可缩放边缘由 tao 对无边框窗口的命中测试兜住，手机端不吃这条配置。
            #[cfg(desktop)]
            {
                builder_window = builder_window.decorations(false);

                // WebView2 默认不会把导出的响应交给 XHR：响应带 attachment 时会被当作
                // 下载导航，XHR 只收到一次 error。挂上下载处理器后，桌面端改走原生下载，
                // 并明确指定保存目录；前端通过事件拿到真实完成结果。
                builder_window = builder_window.on_download(|webview, event| {
                    use tauri::webview::DownloadEvent;

                    match event {
                        DownloadEvent::Requested { url, destination }
                            if url.path() == "/api/settings/data-export" =>
                        {
                            let suggested = destination
                                .file_name()
                                .map(|s| s.to_string_lossy().to_string())
                                .filter(|s| s.to_ascii_lowercase().ends_with(".tar.gz"));
                            if !destination.is_absolute() || suggested.is_none() {
                                let name = suggested.unwrap_or_else(|| {
                                    let stamp = std::time::SystemTime::now()
                                        .duration_since(std::time::UNIX_EPOCH)
                                        .map(|d| d.as_secs())
                                        .unwrap_or(0);
                                    format!("xiaomo-backup-{stamp}.tar.gz")
                                });
                                if let Ok(dir) = webview.app_handle().path().download_dir() {
                                    let _ = std::fs::create_dir_all(&dir);
                                    *destination = dir.join(name);
                                }
                            }
                            let _ = webview.app_handle().emit(
                                "xiaomo-backup-download",
                                serde_json::json!({
                                    "phase": "started",
                                    "path": destination.to_string_lossy(),
                                }),
                            );
                        }
                        DownloadEvent::Finished { url, path, success }
                            if url.path() == "/api/settings/data-export" =>
                        {
                            let _ = webview.app_handle().emit(
                                "xiaomo-backup-download",
                                serde_json::json!({
                                    "phase": if success { "finished" } else { "failed" },
                                    "path": path.as_ref().map(|p| p.to_string_lossy().to_string()),
                                    "message": if success { serde_json::Value::Null } else { serde_json::Value::String("桌面下载没有完成，请重试。".into()) },
                                }),
                            );
                        }
                        _ => {}
                    }
                    true
                });
            }

            // 上次的位置/尺寸（自己存的，见 save_window_state 的说明）：
            // 存过的值必须过一道屏幕范围校验才敢用，否则拔掉外接屏后窗口会开在看不见的地方。
            #[cfg(desktop)]
            let saved = load_window_state(&handle);
            #[cfg(desktop)]
            if let Some(state) = saved.as_ref().filter(|s| !s.maximized) {
                builder_window = builder_window
                    .inner_size(state.width.max(780.0), state.height.max(560.0))
                    .position(state.x, state.y);
            }
            let window = builder_window.build()?;
            #[cfg(desktop)]
            if saved.as_ref().is_some_and(|s| s.maximized) {
                let _ = window.maximize();
            }

            // 托盘**不在这里建**：托盘常驻是用户在设置里自己决定的开关，
            // 由 start_sidecar 读到 desktop.json 的 TRAY 之后按值建/拆（见 apply_desktop_prefs）。

            let (tx, rx) = mpsc::channel::<BootOutcome>();

            // 子线程：启动后端并等它报到。
            // 桌面走 sidecar，移动端走远程地址——两条路，同一个 channel 出口。
            let boot_handle = handle.clone();
            std::thread::spawn(move || {
                if let Err(message) = start_backend(&boot_handle, tx.clone()) {
                    let _ = tx.send(BootOutcome::Failed(message));
                }
            });

            // 用异步任务接收结果，**不能**在 setup 里阻塞等待。
            // setup 运行在主线程上，一旦阻塞，刚建好的窗口会直接卡死（连加载动画都不转）。
            tauri::async_runtime::spawn(async move {
                // 放到阻塞线程池里 recv，避免占住 async 运行时的工作线程。
                let outcome = tauri::async_runtime::spawn_blocking(move || {
                    let timeout = boot_timeout();
                    rx.recv_timeout(timeout + Duration::from_secs(5))
                        .unwrap_or_else(|_| {
                            BootOutcome::Failed(
                                "后端启动超时，没有收到任何状态回报。".to_string(),
                            )
                        })
                })
                .await
                .unwrap_or_else(|_| BootOutcome::Failed("等待后端时内部错误。".to_string()));

                match outcome {
                    BootOutcome::Ready(url) => {
                        // 用 navigate 而不是重建窗口，这样窗口尺寸/位置不会跳。
                        if let Ok(parsed) = url.parse() {
                            let _ = window.navigate(parsed);
                        }
                    }
                    BootOutcome::Failed(message) => {
                        // 起不来就明确告诉用户，而不是留一个永远转圈的白屏。
                        let html = error_page(&message);
                        let data_url =
                            format!("data:text/html;charset=utf-8,{}", urlencode(&html));
                        if let Ok(parsed) = data_url.parse() {
                            let _ = window.navigate(parsed);
                        }
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pet_window_show,
            pet_window_hide,
            pet_window_move,
            pet_window_resize,
            pet_window_start_dragging,
            pet_window_position,
            pet_desktop_metrics,
            pet_window_drag_released,
            pet_window_set_always_on_top,
            pet_window_set_hit,
            pet_window_show_main,
            pet_page_loaded,
        ])
        .build(tauri::generate_context!())
        .expect("构建 Tauri 应用失败")
        .run(|app, event| {
            #[cfg(desktop)]
            {
                // 记住窗口位置/尺寸（自己存 window.json，见下方注释）：拖动与缩放时
                // 限频 1 秒写一次，关窗那一刻必写一次。
                if let RunEvent::WindowEvent { label, event, .. } = &event {
                    if label == "main" {
                        match event {
                            WindowEvent::Resized(_) | WindowEvent::Moved(_) => save_window_state_throttled(app),
                            WindowEvent::CloseRequested { api, .. } => {
                                save_window_state(app);
                                // 留在托盘：关窗只是藏起来，后端继续跑（主动性任务、微信/QQ
                                // 长轮询都在 sidecar 进程里，窗口关了它们就没了 = 联系人"下线"）。
                                if tray_enabled(app) {
                                    api.prevent_close();
                                    if let Some(window) = app.get_webview_window("main") {
                                        let _ = window.hide();
                                    }
                                } else {
                                    // 不驻留托盘：关主窗 = 退出小茉。桌宠是独立透明窗口，
                                    // 主窗关掉后它还会撑着进程不退出（无主窗、无托盘，桌宠
                                    // 变成关不掉的孤儿）；这里连桌宠窗口一起销毁并显式退出
                                    // （RunEvent::Exit 会收掉 sidecar）。
                                    if let Some(pet) = app.get_webview_window("pet") {
                                        let _ = pet.destroy();
                                    }
                                    app.exit(0);
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            // 退出时杀掉 sidecar。这是最后一道保险；Node 侧还有 stdin-EOF 兜底。
            if let RunEvent::Exit = event {
                #[cfg(desktop)]
                save_window_state(app);
                if let Some(state) = app.try_state::<SidecarState>() {
                    if let Some(child) = state.0.lock().unwrap().take() {
                        let _ = child.kill();
                    }
                }
            }
        });
}

/// 等待后端报到的超时时间。移动端没有 sidecar 启动开销，可以短一点。
fn boot_timeout() -> Duration {
    #[cfg(desktop)]
    {
        HANDSHAKE_TIMEOUT
    }
    #[cfg(mobile)]
    {
        Duration::from_secs(15)
    }
}

/// 启动后端。桌面端起本地 Node；移动端连远程服务。
fn start_backend(app: &tauri::AppHandle, tx: Sender<BootOutcome>) -> Result<(), String> {
    #[cfg(desktop)]
    {
        start_sidecar(app, tx)
    }
    #[cfg(mobile)]
    {
        start_remote_backend(app, tx)
    }
}

/// 移动端：Tauri 的 sidecar 不支持 Android，本地跑不了 Node。
///
/// 所以这里连远程后端。地址按优先级从三个地方找：
///   1. 编译期注入的 `XIAOMO_REMOTE_BASE_URL`（构建时 `--config` 或环境变量）
///   2. 运行时的同名环境变量（调试用）
///   3. 应用数据目录下的 `remote.json`
/// 都没有就返回一条明确的说明，而不是让用户对着白屏猜。
#[cfg(mobile)]
fn start_remote_backend(app: &tauri::AppHandle, tx: Sender<BootOutcome>) -> Result<(), String> {
    // 1. 编译期常量。用 option_env! 是为了没设置时也能编译通过。
    const BUILT_IN: Option<&str> = option_env!("XIAOMO_REMOTE_BASE_URL");
    if let Some(url) = BUILT_IN {
        if !url.trim().is_empty() {
            let _ = tx.send(BootOutcome::Ready(url.to_string()));
            return Ok(());
        }
    }

    // 2. 运行时环境变量（调试时方便，不用重新编译）。
    if let Ok(url) = std::env::var("XIAOMO_REMOTE_BASE_URL") {
        if !url.trim().is_empty() {
            let _ = tx.send(BootOutcome::Ready(url));
            return Ok(());
        }
    }

    // 3. 数据目录下的配置文件。Android 上没有环境变量，这是实际会用到的路径。
    if let Ok(data_dir) = app.path().app_data_dir() {
        let file = data_dir.join("remote.json");
        if let Ok(raw) = std::fs::read_to_string(&file) {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(url) = parsed.get("baseUrl").and_then(|v| v.as_str()) {
                    if !url.trim().is_empty() {
                        let _ = tx.send(BootOutcome::Ready(url.to_string()));
                        return Ok(());
                    }
                }
            }
        }
    }

    let _ = tx.send(BootOutcome::Failed(
        "Android 版暂时需要连接服务端。\n\n\
         原因：Tauri 的内置进程（sidecar）在移动端不被支持，\n\
         Android 也无法在本机运行 Node 后端。\n\n\
         解决（任选一条）：\n\
         1. 构建前设置 XIAOMO_REMOTE_BASE_URL=https://你的域名\n\
         2. 在应用数据目录放一个 remote.json：\n\
            { \"baseUrl\": \"https://你的域名\" }\n\n\
         桌面版不受影响，可以完全离线使用。"
            .to_string(),
    ));
    Ok(())
}

/// 探针目录是否真可写：create_dir_all 成功还不够（Program Files 下可能建了却只读）。
#[cfg(desktop)]
fn writable_dir(dir: &std::path::Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".write-test");
    match std::fs::write(&probe, b"ok") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// 默认数据目录：安装目录的**同级** `xiaomodata`（好找、卸载不丢——卸载器只删安装目录本身，
/// 不动同级目录）；不可写（如装到 Program Files）则回退锚点。
#[cfg(desktop)]
fn default_data_dir(anchor: &std::path::Path) -> std::path::PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(install) = exe.parent() {
            if let Some(sibling_parent) = install.parent() {
                let candidate = sibling_parent.join("xiaomodata");
                if writable_dir(&candidate) {
                    return candidate;
                }
            }
        }
    }
    anchor.to_path_buf()
}

/// 决定数据目录：沿用 desktop.json 里已有的 DATA_DIR（用户在设置里改过的）；没有才算默认。
#[cfg(desktop)]
fn resolve_data_dir(config_file: &std::path::Path, anchor: &std::path::Path) -> std::path::PathBuf {
    if let Ok(raw) = std::fs::read_to_string(config_file) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(s) = v.get("DATA_DIR").and_then(|x| x.as_str()) {
                if !s.is_empty() {
                    let p = std::path::PathBuf::from(s);
                    let _ = std::fs::create_dir_all(&p);
                    return p;
                }
            }
        }
    }
    default_data_dir(anchor)
}

// 资源完整性校验用的 minisign 公钥（base64 包着公钥文件内容，与 Tauri 的约定一致）。
//
// **别在这里手抄**：值由 `build.rs` 从 `tauri.conf.json` 的 `plugins.updater.pubkey`
// 原样生成，与 updater 用的是同一处来源——换发版密钥只改 conf，这里自动跟上。
#[cfg(desktop)]
const RESOURCE_PUBKEY_B64: &str = env!("XIAOMO_RESOURCE_PUBKEY_B64");

/// 资源完整性校验：确认安装包里的后端/前端资源没被换过。
///
/// 清单 `backend/manifest.json` 由发版私钥签名，公钥烧在本二进制里；验签通过后
/// 再逐文件比对 sha256。失败一律返回 Err，由调用方转成 `BootOutcome::Failed`
/// 走现有错误页——**不要在这里弹窗或 exit**：那时窗口已经建好，直接展示更清楚，
/// 而 exit 只会让用户看到"图标转一下就没了"。
///
/// 边界（别当铁门）：挡的是「不会逆向的人改包重分发」——他们签不出新的 manifest。
/// 挡不住会逆向的人 patch 掉本函数或换掉 `RESOURCE_PUBKEY_B64`：本地 exe 上
/// 没有任何手段能防后者。
#[cfg(desktop)]
fn verify_resources(app: &tauri::AppHandle) -> Result<(), String> {
    use base64::Engine as _;
    use sha2::{Digest, Sha256};

    // 开发构建跳过：tauri dev 用的是 `make-manifest --unsigned` 生成的未签名清单。
    // cfg! 是编译期常量，release 里这段会被优化掉，不会留下运行时分支。
    if cfg!(debug_assertions) {
        return Ok(());
    }

    // 逃生口：硬失败会误伤正常用户——杀软隔离/清理工具删掉 manifest、
    // 或用户手动动过安装目录里的文件，应用就直接打不开且没有任何自愈路径。
    // 约定：在 %APPDATA%\app.xiaomo.ai 下建一个名为 allow-unsigned 的空文件，
    // 本次启动跳过校验（每次启动都会重新检查，删掉标记立即恢复严格模式）。
    // 安全边界：这个标记在用户的 AppData 里，改包分发者无法随安装包预置；
    // 它救的是"自己机器上被误删"的场景，不是给盗版开的门。
    if let Ok(anchor) = app.path().app_data_dir() {
        if anchor.join("allow-unsigned").exists() {
            println!("[verify] 检测到 allow-unsigned 标记：本次启动跳过资源完整性校验（不推荐长期保留）");
            return Ok(());
        }
    }

    let res = app
        .path()
        .resource_dir()
        .map_err(|e| format!("找不到资源目录：{e}"))?;

    let manifest = std::fs::read_to_string(res.join("backend").join("manifest.json"))
        .map_err(|_| "安装文件清单缺失：安装包可能不完整，请重新安装".to_string())?;
    let json: serde_json::Value =
        serde_json::from_str(&manifest).map_err(|e| format!("安装文件清单损坏：{e}"))?;

    if json.get("signed").and_then(|v| v.as_bool()) != Some(true) {
        return Err("安装文件清单未签名：这不是官方发布的安装包".to_string());
    }

    // `.sig` 是 base64 包着的 minisign 签名（`tauri signer sign` 的产物就是这个格式），
    // 处理方式与 tauri-plugin-updater 校验更新包时一致：先 base64 解，再 Signature::decode。
    let sig_b64 = std::fs::read_to_string(res.join("backend").join("manifest.json.sig"))
        .map_err(|_| "安装文件签名缺失：安装包可能不完整".to_string())?;
    let sig_text = String::from_utf8(
        base64::engine::general_purpose::STANDARD
            .decode(sig_b64.trim().as_bytes())
            .map_err(|_| "安装文件签名格式错误".to_string())?,
    )
    .map_err(|_| "安装文件签名格式错误".to_string())?;

    let pk_text = String::from_utf8(
        base64::engine::general_purpose::STANDARD
            .decode(RESOURCE_PUBKEY_B64.trim().as_bytes())
            .map_err(|_| "内置公钥解码失败".to_string())?,
    )
    .map_err(|_| "内置公钥解码失败".to_string())?;

    let pk =
        minisign_verify::PublicKey::decode(&pk_text).map_err(|e| format!("内置公钥无效：{e}"))?;
    let sig =
        minisign_verify::Signature::decode(&sig_text).map_err(|e| format!("签名解析失败：{e}"))?;
    // allow_legacy = true：与 tauri-plugin-updater 的调用保持一致（updater.rs 里也是 true）。
    pk.verify(manifest.as_bytes(), &sig, true)
        .map_err(|_| "安装文件签名不匹配：安装包已被修改".to_string())?;

    let files = json
        .get("files")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "安装文件清单缺少 files 字段".to_string())?;
    for (rel, want) in files {
        let want = want
            .as_str()
            .ok_or_else(|| "安装文件清单格式错误".to_string())?;
        let bytes = std::fs::read(res.join(rel)).map_err(|_| format!("安装文件缺失：{rel}"))?;
        let got = format!("{:x}", Sha256::digest(&bytes));
        if got != want {
            return Err(format!("安装文件被修改：{rel}"));
        }
    }

    // 反向校验：安装目录里 backend/ 下的每个文件都必须在清单里。
    // 只验「清单 → 磁盘」的话，覆盖安装残留的旧文件或塞进来的多文件是查不到的——
    // 那些残留不在签名保护范围内。
    // 清单自身两项是例外：manifest 不能包含自己的签名，和构建期 verify-staged.mjs 同一套口径。
    let mut found = 0usize;
    let mut queue = vec![res.join("backend")];
    while let Some(dir) = queue.pop() {
        for entry in std::fs::read_dir(&dir).map_err(|e| format!("读安装目录失败：{e}"))? {
            let entry = entry.map_err(|e| format!("读安装目录失败：{e}"))?;
            let path = entry.path();
            if path.is_dir() {
                queue.push(path);
                continue;
            }
            let rel = path
                .strip_prefix(&res)
                .map_err(|_| "安装目录布局异常".to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            if rel.ends_with("manifest.json") || rel.ends_with("manifest.json.sig") {
                continue;
            }
            if !files.contains_key(&rel) {
                return Err(format!(
                    "发现清单之外的文件：{rel}\n安装目录与官方清单不一致，请重新安装"
                ));
            }
            found += 1;
        }
    }
    let listed = files.len();
    if found != listed {
        return Err(format!(
            "安装文件不完整：清单 {listed} 项，磁盘只找到 {found} 项，请重新安装"
        ));
    }
    Ok(())
}

/// 还原 build.rs 混淆过的资产密钥：hex → XOR 0xA5 → base64 原文。
/// build.rs 那头是 `format!("{:02x}", byte ^ 0xA5)`，这里做精确的逆。
/// 常量由 build.rs 保证存在且配对，解错只可能发生在两边不同步（编译期就炸），运行期不校验。
#[cfg(desktop)]
fn deobfuscate_asset_key(hex_input: &str) -> String {
    fn hex_val(b: u8) -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    }
    let bytes = hex_input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut i = 0;
    while i + 1 < bytes.len() {
        let (hi, lo) = match (hex_val(bytes[i]), hex_val(bytes[i + 1])) {
            (Some(h), Some(l)) => (h, l),
            _ => return String::new(), // 形态坏了就给空串，让 sidecar 的 fail-fast 接手
        };
        out.push(((hi << 4) | lo) ^ 0xA5);
        i += 2;
    }
    String::from_utf8(out).unwrap_or_default()
}

/// 桌面端：启动 Node sidecar 并等握手。成功后把句柄存进 state、把 URL 发给主线程。
#[cfg(desktop)]
fn start_sidecar(app: &tauri::AppHandle, tx: Sender<BootOutcome>) -> Result<(), String> {
    use tauri_plugin_shell::process::CommandEvent;
    use tauri_plugin_shell::ShellExt;

    // 第一件事：验资源。放在 sidecar 之前——被换掉的后端不该有机会执行。
    verify_resources(app)?;

    // 锚点目录：始终可写、稳定，放 desktop.json / runtime.json / backend.log。
    // 与「数据目录」解耦——数据目录用户可改，但锚点不能丢（否则改完位置下次启动找不到配置）。
    let anchor = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("找不到应用数据目录：{e}"))?;
    std::fs::create_dir_all(&anchor).map_err(|e| format!("创建数据目录失败：{e}"))?;

    let runtime_file = anchor.join("runtime.json");
    // 上次异常退出可能留下过期文件，先删。
    // 不删的话我们会立刻读到"上一次的端口"，然后连到一个根本不存在的服务。
    let _ = std::fs::remove_file(&runtime_file);

    // 配置文件：交给 Node 的 desktop.ts 读，一个真源。
    let config_file = anchor.join("desktop.json");
    // 数据目录：优先沿用上次写进 desktop.json 的 DATA_DIR（用户在设置里改过的）；
    // 没有才算默认——安装目录的同级 `xiaomodata`（好找、卸载不丢：卸载器只删安装目录本身，
    // 不动同级目录）。可写检测，不可写（如装到 Program Files）回退锚点。
    let data_dir = resolve_data_dir(&config_file, &anchor);
    // 外壳每次启动都要重写的几项（端口/数据目录/心跳文件…）。
    // ⚠️ 刻意**合并**而不是整份覆盖：desktop.json 里还有 AUTOSTART / TRAY 两项是用户在
    // 设置里设的，早期这里是直接 write 覆盖——那等于每次重启都把用户的自启开关抹掉，
    // 而且抹得毫无痕迹（文件看着还在，值没了）。
    let mut config_json = match std::fs::read_to_string(&config_file)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
    {
        Some(serde_json::Value::Object(map)) => serde_json::Value::Object(map),
        _ => serde_json::json!({}),
    };
    {
        let obj = config_json
            .as_object_mut()
            .ok_or_else(|| "配置文件里的配置不是对象".to_string())?;
        for (key, value) in serde_json::json!({
            "PORT": "0",
            "DATA_DIR": data_dir.to_string_lossy(),
            "RUNTIME_FILE": runtime_file.to_string_lossy(),
            "DB_PATH": "xiaomo.db",
            // echo 模式开箱即用；用户后续在应用内配置模型。
            "MODEL_MODE": "echo",
            "PROACTIVE_ENABLED": "true",
            "PROACTIVE_IDLE_MINUTES": "120",
            "QUIET_HOURS": "23-8",
            "CHARACTER_NAME": "小茉",
            "MODEL_STARTUP_CHECK": "false"
        })
        .as_object()
        .expect("上面这个字面量就是对象")
        {
            obj.insert(key.clone(), value.clone());
        }

        // 排障面（状态页的「调用记录 / 最近处理 / 记忆测试」）只在开发构建里打开。
        // 用编译期门而不是运行期判断：release 包里这段代码根本不存在，
        // 所以发布版无论 desktop.json 写了什么都不会有这几个 tab——不可能漏关。
        // 开发构建会覆盖配置里手写的值（想要关掉就临时改这里，而不是改 JSON）。
        #[cfg(debug_assertions)]
        {
            obj.insert("DEV_MODE".into(), serde_json::Value::String("1".into()));
        }
    }
    std::fs::write(&config_file, config_json.to_string())
        .map_err(|e| format!("写配置失败：{e}"))?;

    // 卸载器要知道数据目录在哪。它读不了 JSON（NSIS 里解析转义路径是自己找雷），
    // 所以这里另写一行纯文本指针；改数据目录的后端路径（src/core/data-dir.ts）写同一个文件。
    // 卸载器拿到之后还要过护栏（必须存在、必须有 xiaomo.db），指针过期只会"拒绝删除并说明"，
    // 不会删错地方。
    let _ = std::fs::write(
        anchor.join("data-dir.txt"),
        format!("{}\n", data_dir.to_string_lossy()),
    );

    // 把存着的偏好落到系统上（登录项 / 关窗行为）。第一次启动没有这两项 → 按缺省。
    let (autostart, tray) = prefs_from_json(&config_json);
    apply_desktop_prefs(app, autostart, tray);

    let script = resource_script_path(app)?;

    // 通过 sidecar 机制调起打包进来的 node。
    //
    // ⚠️ 路径必须转成正斜杠再传，否则 Windows 的反斜杠会被命令行解析当成转义符吃掉：
    //    `D:\z\...` → Node 收到 `D:z...` → 报 `EISDIR: lstat 'D:'`。
    //    Windows API 本身就接受正斜杠，所以这是无损且最省事的做法。
    let script_arg = to_forward_slashes(&script);
    let config_arg = to_forward_slashes(&config_file);

    let sidecar = app
        .shell()
        .sidecar("node-sidecar")
        .map_err(|e| format!("找不到内置 node：{e}"))?
        .args([
            "--experimental-sqlite".to_string(),
            script_arg,
            "--config".to_string(),
            config_arg,
        ])
        // 资产解码密钥：server.mjs 里的中文载荷是 base64(XOR(·, key))，
        // 密钥只存在于这个环境变量里——它不落在安装目录任何文件上。
        // build.rs 里存的是 XOR 0xA5 + hex 的混淆形态（防 strings 直捞），
        // 这里还原成原文再交给 sidecar。
        // dev 构建跑的是 TS 源码（中文明文），这个变量对它无意义，传了也无妨。
        .env("XM_ASSET_KEY", deobfuscate_asset_key(env!("XIAOMO_ASSET_KEY_OBF")));

    let (mut rx, child) = sidecar.spawn().map_err(|e| format!("启动后端失败：{e}"))?;

    // 把 sidecar 的输出落到 backend.log（每次启动重写）。GUI 模式下 println 用户看不到，
    // 而「后端 30 秒没启动」这类失败若没有任何线索，用户只能对着弹窗猜。
    // 失败必须可见——这条日志是桌面端排障的唯一入口。
    let log_path = anchor.join("backend.log");
    let log = std::fs::File::create(&log_path).ok();
    let marker_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        use std::io::Write;
        let mut log = log;
        while let Some(event) = rx.recv().await {
            let line = match event {
                CommandEvent::Stdout(line) => String::from_utf8_lossy(&line).trim_end().to_string(),
                CommandEvent::Stderr(line) => String::from_utf8_lossy(&line).trim_end().to_string(),
                CommandEvent::Terminated(_) => "（sidecar 进程已退出）".to_string(),
                CommandEvent::Error(e) => format!("（sidecar 错误：{e}）"),
                _ => continue,
            };
            // 后端在设置里改这两项开关时会打一行 `XIAOMO-PREF {json}`。走这条现成的通道
            // 是为了**不用重启就生效**：否则用户拨完开关要重启才看到变化，就是"点了没反应"。
            // 标记照常也写进 backend.log——它是"这次点击真的送达外壳了"的唯一凭证。
            #[cfg(desktop)]
            if let Some(payload) = line.strip_prefix("XIAOMO-PREF ") {
                if let Ok(value) = serde_json::from_str::<serde_json::Value>(payload) {
                    let autostart = value.get("autostart").and_then(|v| v.as_bool()).unwrap_or(false);
                    let tray = value.get("tray").and_then(|v| v.as_bool()).unwrap_or(true);
                    apply_desktop_prefs(&marker_handle, autostart, tray);
                }
                continue;
            }
            println!("[node] {line}");
            if let Some(f) = log.as_mut() {
                let _ = writeln!(f, "{line}");
                let _ = f.flush();
            }
        }
    });

    // 等握手文件出现。超时说明 sidecar 挂了或起得太慢。
    let deadline = Instant::now() + HANDSHAKE_TIMEOUT;
    loop {
        if Instant::now() > deadline {
            // kill 会消费 child，所以这里不能用它之后再存 state。
            let _ = child.kill();
            // 把 backend.log 的最后几行附在错误里——日志就在旁边，没有理由让人去翻文件。
            let tail = std::fs::read_to_string(&log_path)
                .map(|content| {
                    let lines: Vec<&str> = content.lines().collect();
                    let start = lines.len().saturating_sub(8);
                    lines[start..].join("\n")
                })
                .unwrap_or_default();
            let hint = if tail.trim().is_empty() {
                String::new()
            } else {
                format!("\n\n后端日志（最后几行）：\n{tail}")
            };
            return Err(format!(
                "后端在 {} 秒内没有启动完成。{}\n详细日志见：{}",
                HANDSHAKE_TIMEOUT.as_secs(),
                hint,
                log_path.to_string_lossy()
            ));
        }
        if let Ok(raw) = std::fs::read_to_string(&runtime_file) {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(url) = parsed.get("url").and_then(|v| v.as_str()) {
                    // 存句柄供退出时清理。
                    if let Some(state) = app.try_state::<SidecarState>() {
                        *state.0.lock().unwrap() = Some(child);
                    }
                    let _ = tx.send(BootOutcome::Ready(url.to_string()));
                    return Ok(());
                }
            }
        }
        std::thread::sleep(HANDSHAKE_POLL);
    }
}

/// sidecar 脚本在资源目录里的绝对路径。
/// 开发时是源码目录（src/desktop.ts，改完即跑、日志可读）；
/// 打包后是 resources/backend/src/server.mjs——捆成单文件的压缩产物，
/// 安装包里【没有任何后端源码】——源码直装等于解压即读。
#[cfg(desktop)]
fn resource_script_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("找不到资源目录：{e}"))?;
    let packaged = resource_dir.join("backend").join("src").join("server.mjs");
    // tauri dev 也会把资源拷进 target/debug——但开发要跑的是仓库里的 TS 源码
    // （改完即生效、日志可读），所以 debug 构建先找源码、后找捆包。
    #[cfg(debug_assertions)]
    {
        if let Some(dev) = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(|p| p.join("src").join("desktop.ts"))
            .filter(|p| p.exists())
        {
            return Ok(dev);
        }
    }
    if packaged.exists() {
        return Ok(packaged);
    }
    // 兜底：开发模式下直接指到仓库里的源码。
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|p| p.join("src").join("desktop.ts"))
        .filter(|p| p.exists())
        .ok_or_else(|| format!("找不到后端脚本。已尝试：{}", packaged.display()))?;
    Ok(dev)
}

/// 把 Windows 路径的反斜杠换成正斜杠。
///
/// 为什么必须做：sidecar 的命令行在拼接时，`\z`、`\t`、`\n` 这类序列会被
/// 当成转义处理，导致 `D:\z\...` 变成 `D:z...`。Windows 的 API 本身
/// 完全接受正斜杠，所以这是无损转换，比在两边加引号更可靠。
#[cfg(desktop)]
fn to_forward_slashes(path: &std::path::Path) -> String {
    // 注意：`\\?\` 长路径前缀在换成正斜杠后会失效，这里去掉它。
    // app_data_dir / resource_dir 返回的都是普通路径，不会触发长路径，
    // 所以去掉前缀是安全的。
    let text = path.to_string_lossy();
    let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
    text.replace('\\', "/")
}

/// 极简百分号编码，只用于把错误页塞进 data: URL。
fn urlencode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// 后端起不来时显示的页面。给用户的是「为什么 + 怎么办」，不是一串堆栈。
fn error_page(message: &str) -> String {
    let escaped = message
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        r#"<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<style>
  body{{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
       background:#161412;color:#e8e4df;font:15px/1.7 system-ui,-apple-system,"Segoe UI",sans-serif}}
  .box{{max-width:420px;padding:32px;text-align:center}}
  h1{{font-size:17px;font-weight:600;margin:0 0 12px}}
  p{{color:#a8a099;margin:0;white-space:pre-wrap;font-size:13.5px}}
  .dot{{width:8px;height:8px;border-radius:50%;background:#c0553f;display:inline-block;margin-right:8px}}
</style></head><body><div class="box">
  <h1><span class="dot"></span>后端没能启动</h1>
  <p>{escaped}</p>
</div></body></html>"#
    )
}

// ── 窗口位置/尺寸的记忆（桌面）────────────────────────────
//
// 为什么自己写而不引 tauri-plugin-window-state：那个插件的恢复发生在它的 setup 里，
// 而我们的 main 窗口是在**自己的 setup 里现建**的（要先出加载页再去拉后端），
// 顺序上并不保证被它接住；自己存的行为完全可预期，还少一次联网拉 crate。
// 存的是逻辑像素（物理值除以 scale_factor），换 DPI 后旧存档不会把窗口撑出屏幕。

/// 一次存档的内容。`maximized` 单独存：最大化状态下 inner_size/position 是那个
/// 铺满屏幕的临时值，存下来下次还原会丢掉「原本想要的工作尺寸」。
#[cfg(desktop)]
#[derive(serde::Serialize, serde::Deserialize)]
struct WindowState {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    maximized: bool,
}

#[cfg(desktop)]
fn window_state_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    Some(app.path().app_data_dir().ok()?.join("window.json"))
}

/// 读存档。位置必须还落在某块屏的可视范围内（留 80px 的边，够抓住标题栏），
/// 否则当没有——拔掉外接屏后旧坐标在屏幕外，用户只会看到「程序在跑但看不见窗口」。
#[cfg(desktop)]
fn load_window_state(app: &tauri::AppHandle) -> Option<WindowState> {
    let raw = std::fs::read_to_string(window_state_file(app)?).ok()?;
    let state: WindowState = serde_json::from_str(&raw).ok()?;
    if state.width < 780.0 || state.height < 560.0 || !state.x.is_finite() || !state.y.is_finite() {
        return None;
    }
    let on_screen = app.available_monitors().ok()?.iter().any(|monitor| {
        let scale = monitor.scale_factor().max(1.0);
        let left = monitor.position().x as f64 / scale;
        let top = monitor.position().y as f64 / scale;
        let width = monitor.size().width as f64 / scale;
        let height = monitor.size().height as f64 / scale;
        state.x > left - width && state.x < left + width - 80.0
            && state.y > top - height && state.y < top + height - 20.0
    });
    on_screen.then_some(state)
}

#[cfg(desktop)]
fn save_window_state(app: &tauri::AppHandle) {
    let Some(path) = window_state_file(app) else { return };
    let Some(window) = app.get_webview_window("main") else { return };
    let (Ok(size), Ok(position), Ok(scale)) = (
        window.inner_size(),
        window.outer_position(),
        window.scale_factor(),
    ) else {
        return;
    };
    let state = WindowState {
        x: position.x as f64 / scale,
        y: position.y as f64 / scale,
        width: size.width as f64 / scale,
        height: size.height as f64 / scale,
        maximized: window.is_maximized().unwrap_or(false),
    };
    if let Ok(text) = serde_json::to_string(&state) {
        let _ = std::fs::write(path, text);
    }
}

/// 拖动/缩放事件一秒能发几十次，限频写盘；关窗与退出那一刻各必写一次。
#[cfg(desktop)]
fn save_window_state_throttled(app: &tauri::AppHandle) {
    static LAST_SAVE_MS: std::sync::Mutex<u128> = std::sync::Mutex::new(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    {
        let Ok(mut last) = LAST_SAVE_MS.lock() else { return };
        if now.saturating_sub(*last) < 1000 {
            return;
        }
        *last = now;
    }
    save_window_state(app);
}

// ── 桌宠透明窗口（桌面）────────────────────────────────────

/// 桌宠命令为什么全是 async：同步命令跑在主线程上，而 WebView2 的控制器初始化、
/// navigate 都要靠主线程的事件循环来推进——在主线程里同步调 navigate 会把
/// 事件循环卡死（窗口建出来了、页面永远加载不了、之后所有 IPC 都不响应），
/// 和 setup 里主窗口导航「不能阻塞等待」是同一条教训。async 命令跑在
/// 异步运行时上，这些调用经由事件循环代理安全落地。

/// 新建窗口后的兜底导航：build() 返回不代表 WebView2 控制器就绪，
/// 初始 URL 的自动加载偶尔不生效（透明窗尤其明显）。放到阻塞线程里
/// 轮询重试——收到页面就绪信号就停；事件循环照常运转，主线程不受阻。
/// 页面就绪信号的最后一次上报时刻（unix 毫秒；0 = 没收到过）。
/// 为什么不用 window.url() 判断页面死活：它不足以证明文档已加载——初始 URL
/// 已就位但页面仍可能空白/被反复重载，兜底导航与看门狗据此判定「已加载」会空转。
/// 页面挂载后由 pet_page_loaded 显式上报。注意该命令必须进 permissions/autogenerated
/// 且被 capability 引用，否则 invoke 静默失败、信号永远为 0（回归脚本有权限闸）。
static PET_PAGE_READY_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn pet_page_ready_ms() -> u64 {
    use std::sync::atomic::Ordering;
    PET_PAGE_READY_MS.load(Ordering::Relaxed)
}

fn mark_pet_page_ready() {
    use std::sync::atomic::Ordering;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    PET_PAGE_READY_MS.store(now, Ordering::Relaxed);
}

/// 页面就绪信号：宠物窗页面挂载后上报。失败静默（看门狗超时会自行重建）。
#[tauri::command]
fn pet_page_loaded() -> Result<(), String> {
    mark_pet_page_ready();
    Ok(())
}

fn schedule_pet_navigation(window: tauri::WebviewWindow, target: tauri::Url) {
    tauri::async_runtime::spawn_blocking(move || {
        // 只在页面还没上报就绪时补导航；每次导航都会打断在途加载，节流到 1s 一发，
        // 且收到就绪信号立刻退出。10s 后交班给 pet_window_show 的看门狗（销毁重建）。
        for i in 0..40 {
            if pet_page_ready_ms() != 0 {
                return;
            }
            if i % 4 == 2 {
                let _ = window.navigate(target.clone());
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        eprintln!("[pet] 桌宠窗口页面 10s 未就绪，兜底导航放弃（等看门狗销毁重建）");
    });
}

/// 创建桌宠窗口（新窗路径）。调用方保证此前没有同名窗；页面的兜底导航由
/// schedule_pet_navigation 接手。
fn create_pet_window(
    app: &tauri::AppHandle,
    url: &tauri::Url,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    always_on_top: bool,
) -> Result<tauri::WebviewWindow, String> {
    // 新窗 = 新页面：就绪信号清零，兜底导航与看门狗以本次创建为基准计时。
    PET_PAGE_READY_MS.store(0, std::sync::atomic::Ordering::Relaxed);
    let window = WebviewWindowBuilder::new(app, "pet", WebviewUrl::External(url.clone()))
        .title("小茉桌宠")
        .decorations(false)
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        // 无边框窗若保留阴影，Windows 的 DWM 会画出边框带 + 圆角——透明桌宠
        // 周围那圈白边就是它；关掉阴影才得到真正只剩像素内容的窗口。
        .shadow(false)
        .always_on_top(always_on_top)
        .skip_taskbar(true)
        .resizable(false)
        .visible(true)
        .inner_size(width, height)
        .position(x, y)
        .build()
        .map_err(|e| format!("桌宠窗口创建失败：{e}"))?;
    window
        .set_ignore_cursor_events(false)
        .map_err(|e| format!("桌宠窗口点击恢复失败：{e}"))?;
    window
        .show()
        .map_err(|e| format!("桌宠窗口显示失败：{e}"))?;
    // WebView2 对未激活的透明窗口可能不加载页面；先激活一次让首帧渲染起来。
    let _ = window.set_focus();
    // 透明窗口的背景色要显式给成全透明，否则 WebView2 可能保留一层不透明的默认底色。
    let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
    // 透明窗口在 Windows 上有时要等首帧显示后再改一次尺寸/位置，WebView 才会真正渲染。
    // 与 show 复用路径同一教训：set_size 与 builder 的 inner_size 值相同是 no-op，
    // 逼不出重合成——无条件先 +1 再回目标值制造真实 WM_SIZE。
    window
        .set_size(tauri::Size::Logical(tauri::LogicalSize::new(width + 1.0, height + 1.0)))
        .map_err(|e| format!("桌宠窗口改尺寸失败：{e}"))?;
    window
        .set_size(tauri::Size::Logical(tauri::LogicalSize::new(width, height)))
        .map_err(|e| format!("桌宠窗口改尺寸失败：{e}"))?;
    window
        .set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)))
        .map_err(|e| format!("桌宠窗口移动失败：{e}"))?;
    Ok(window)
}

/// 等同名窗销毁、label 释放后重建。放阻塞线程池里轮询，不占事件循环。
fn recreate_pet_window(
    app: tauri::AppHandle,
    parsed: tauri::Url,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    always_on_top: bool,
) {
    tauri::async_runtime::spawn_blocking(move || {
        for _ in 0..40 {
            if app.get_webview_window("pet").is_none() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        match create_pet_window(&app, &parsed, x, y, width, height, always_on_top) {
            Ok(window) => schedule_pet_navigation(window, parsed),
            Err(e) => eprintln!("[pet] 桌宠窗口重建失败：{e}"),
        }
    });
}

/// 显示桌宠窗口。已存在时只更新地址/尺寸/位置并显示，避免重复建窗。
#[tauri::command]
async fn pet_window_show(
    app: tauri::AppHandle,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    always_on_top: bool,
) -> Result<(), String> {
    let parsed: tauri::Url = url
        .parse()
        .map_err(|e| format!("桌宠地址无效：{e}"))?;
    if let Some(window) = app.get_webview_window("pet") {
        let page_ready = pet_page_ready_ms() != 0;
        if !page_ready {
            // 收不到就绪信号：页面可能卡在 about:blank / 控制器初始化失败，
            // 也可能是指令权限漏配让上报静默失败（信号永远为 0）。这种窗救不回来，
            // 销毁重建走新窗路径。
            let _ = window.destroy();
            recreate_pet_window(app, parsed, x, y, width, height, always_on_top);
            return Ok(());
        }
        window
            .navigate(parsed.clone())
            .map_err(|e| format!("桌宠窗口导航失败：{e}"))?;
        schedule_pet_navigation(window.clone(), parsed);
        window
            .set_always_on_top(always_on_top)
            .map_err(|e| format!("桌宠窗口置顶失败：{e}"))?;
        window
            .set_ignore_cursor_events(false)
            .map_err(|e| format!("桌宠窗口点击恢复失败：{e}"))?;
        // 无边框窗默认带阴影时 Windows 会保留 DWM 边框带与圆角——桌宠四周一圈白边
        // 就是它。旧窗口可能是在没有这行时建的，show 路径幂等重申一次。
        let _ = window.set_shadow(false);
        window
            .show()
            .map_err(|e| format!("桌宠窗口显示失败：{e}"))?;
        // hide/show 循环后 WebView2 会丢掉透明背景配置（回退成不透明白底，
        // Win11 还会给它套圆角——看起来就是一张白卡片）。show 时重申一次。
        let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
        // 透明窗在 show/hide 循环后偶发内容停止重合成：show 之后再改一次
        // 尺寸/位置，逼 WebView2 重新出画面（与新建窗口路径同一手法）。
        // 注意 set_size/set_position 在值没变时是 no-op——没有 WM_SIZE 就逼不出
        // 重合成，而 hide→show 复用旧窗恰恰是尺寸/位置都不变的场景：画面整体
        // 错位（角色被裁掉左边与底边），页面 DOM 完好（innerWidth 不变），页面侧
        // 既感知不到也无法自愈。所以这里无条件先 +1 再回目标值，制造真实的
        // WM_SIZE 让 WebView2 强制重排 + 重合成。
        window
            .set_size(tauri::Size::Logical(tauri::LogicalSize::new(width + 1.0, height + 1.0)))
            .map_err(|e| format!("桌宠窗口改尺寸失败：{e}"))?;
        window
            .set_size(tauri::Size::Logical(tauri::LogicalSize::new(width, height)))
            .map_err(|e| format!("桌宠窗口改尺寸失败：{e}"))?;
        window
            .set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)))
            .map_err(|e| format!("桌宠窗口移动失败：{e}"))?;
        return Ok(());
    }

    let window = create_pet_window(&app, &parsed, x, y, width, height, always_on_top)?;
    // 初始 URL 靠 builder 自动加载；不生效时由兜底任务补 navigate（见函数注释）。
    // 看门狗：WebView2 控制器偶发初始化失败会让页面永远停在 about:blank——
    // navigate 只会静默失败、兜底导航 10s 放弃后就没人再管，窗口永久空白
    // = 桌宠「消失」。15s 后仍未加载就销毁重建一次（参数原样；只此一轮，
    // 防止环境真的坏掉时无限循环）。
    let watchdog_app = app.clone();
    let watchdog_parsed = parsed.clone();
    tauri::async_runtime::spawn_blocking(move || {
        for _ in 0..60 {
            std::thread::sleep(std::time::Duration::from_millis(250));
            if pet_page_ready_ms() != 0 {
                return; // 页面已上报就绪：看门狗退位
            }
            if watchdog_app.get_webview_window("pet").is_none() {
                return; // 窗被用户关掉/销毁：看门狗退位
            }
        }
        eprintln!("[pet] 桌宠窗口 15s 未收到页面就绪信号，销毁重建一次");
        if let Some(w) = watchdog_app.get_webview_window("pet") {
            let _ = w.destroy();
        }
        recreate_pet_window(watchdog_app, watchdog_parsed, x, y, width, height, always_on_top);
    });
    schedule_pet_navigation(window, parsed);
    Ok(())
}

#[tauri::command]
async fn pet_window_hide(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("pet") {
        window
            .hide()
            .map_err(|e| format!("桌宠窗口隐藏失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
async fn pet_window_move(
    app: tauri::AppHandle,
    x: f64,
    y: f64,
    generation: Option<u64>,
) -> Result<(), String> {
    let _move_guard = PET_MOVE_LOCK
        .lock()
        .map_err(|_| "桌宠位置同步锁不可用".to_string())?;
    if generation.is_some_and(|value| value < PET_MOVE_GENERATION.load(std::sync::atomic::Ordering::SeqCst)) {
        return Ok(());
    }
    if let Some(window) = app.get_webview_window("pet") {
        window
            .set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)))
            .map_err(|e| format!("桌宠窗口移动失败：{e}"))?;
    }
    Ok(())
}

/// 把独立桌宠的拖动交给外壳自管的光标跟随线程。不用 Windows 的原生模态拖动
/// （window.start_dragging → WM_NCLBUTTONDOWN 循环）：那个循环会把窗口钳在
/// 任务栏工作区内——桌宠贴右/下边缘停在任务栏上方之外时，任何一次真实拖动
/// （包括点击时几像素的指针抖动越过阈值）都会把窗口当场拽回工作区，这就是
/// 「拖到屏幕边缘后点击偶尔弹回去」的来源。线程每几毫秒读一次全局光标
/// （GetCursorPos 不走 WebView 指针事件，拖出窗口也不断线），按按下偏移用
/// 物理坐标直移窗口，全程只有整屏钳制、没有工作区钳制；左键释放仍由全局
/// 钩子记录（pet_window_drag_released 消费），线程再用 GetAsyncKeyState 兜底
/// ——释放早于拖动激活时钩子收不到 WM_LBUTTONUP，没有兜底拖动会永久挂着。
#[tauri::command]
async fn pet_window_start_dragging(
    app: tauri::AppHandle,
    generation: Option<u64>,
) -> Result<u64, String> {
    let (previous_generation, next_generation) = {
        let _move_guard = PET_MOVE_LOCK
            .lock()
            .map_err(|_| "桌宠位置同步锁不可用".to_string())?;
        let current = PET_MOVE_GENERATION.load(std::sync::atomic::Ordering::SeqCst);
        let next = generation
            .unwrap_or(current.saturating_add(1))
            .max(current.saturating_add(1));
        PET_MOVE_GENERATION.store(next, std::sync::atomic::Ordering::SeqCst);
        (current, next)
    };
    PET_DRAG_RELEASED.store(false, std::sync::atomic::Ordering::SeqCst);
    if let Ok(mut point) = PET_DRAG_RELEASE_POINT.lock() {
        *point = None;
    }
    if let Ok(mut samples) = PET_DRAG_SAMPLES.lock() {
        samples.clear();
    }
    if let Ok(mut vel) = PET_DRAG_RELEASE_VEL.lock() {
        *vel = (0.0, 0.0);
    }
    let window = match app.get_webview_window("pet") {
        Some(window) => window,
        None => {
            PET_MOVE_GENERATION.store(previous_generation, std::sync::atomic::Ordering::SeqCst);
            return Err("桌宠窗口不存在".to_string());
        }
    };
    // 记录按下时光标到窗口左上角的物理偏移：拖动全程与释放定位都按
    // 「光标 - 偏移」算，窗口位置与光标始终同源。
    let position = match window.outer_position() {
        Ok(position) => position,
        Err(error) => {
            PET_MOVE_GENERATION.store(previous_generation, std::sync::atomic::Ordering::SeqCst);
            return Err(format!("读取桌宠窗口位置失败：{error}"));
        }
    };
    let mut cursor = PetPoint { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut cursor) } == 0 {
        PET_NATIVE_DRAG_ACTIVE.store(false, std::sync::atomic::Ordering::SeqCst);
        PET_MOVE_GENERATION.store(previous_generation, std::sync::atomic::Ordering::SeqCst);
        return Err("读取鼠标位置失败".to_string());
    }
    if let Ok(mut origin) = PET_DRAG_ORIGIN.lock() {
        *origin = Some(PetDragOrigin {
            offset_x: cursor.x.saturating_sub(position.x),
            offset_y: cursor.y.saturating_sub(position.y),
        });
    }
    // 纪元随每次启动拖动推进：上一轮可能还挂着的线程发现纪元变了就退位，
    // 不会拿着新一轮的偏移继续搬窗口。
    PET_DRAG_EPOCH.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    PET_NATIVE_DRAG_ACTIVE.store(true, std::sync::atomic::Ordering::SeqCst);
    spawn_pet_drag_cursor_thread(app, PET_DRAG_EPOCH.load(std::sync::atomic::Ordering::SeqCst));
    Ok(next_generation)
}

/// 拖动跟随线程：轮询全局光标，按「光标 - 按下偏移」直移窗口（物理坐标、
/// 只钳整屏）。钩子记到左键释放（PET_DRAG_RELEASED）就退位，最终定位交给
/// pet_window_drag_released；线程自己发现左键已抬起时补记释放点后退出。
fn spawn_pet_drag_cursor_thread(app: tauri::AppHandle, epoch: u64) {
    tauri::async_runtime::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let mut last_cursor: Option<(i32, i32)> = None;
        loop {
            // 新一轮拖动开始（纪元已推进）/ 钩子已记到释放 / 超时兜底：退位。
            if PET_DRAG_EPOCH.load(std::sync::atomic::Ordering::SeqCst) != epoch
                || PET_DRAG_RELEASED.load(std::sync::atomic::Ordering::SeqCst)
                || started.elapsed() > std::time::Duration::from_secs(30)
            {
                return;
            }
            let mut cursor = PetPoint { x: 0, y: 0 };
            if unsafe { GetCursorPos(&mut cursor) } == 0 {
                return;
            }
            // 采样光标（含时间戳、保留约 120ms 窗口）：释放时据此算甩抛初速度。
            // 即使位置没变也记，保证「拖到一半停住再松手」的末段是静止的、不误判成高速。
            let now = std::time::Instant::now();
            if let Ok(mut samples) = PET_DRAG_SAMPLES.lock() {
                samples.push((now, cursor.x, cursor.y));
                let cutoff = now - std::time::Duration::from_millis(120);
                samples.retain(|(t, _, _)| *t >= cutoff);
                if let Ok(mut vel) = PET_DRAG_RELEASE_VEL.lock() {
                    *vel = pet_drag_velocity_from(&samples);
                }
            }
            // 左键已抬起但钩子没记到（释放早于拖动激活、钩子被系统摘除）：
            // 自己补记释放点并置位释放信号，拖动才不会永久挂着不收尾。
            if unsafe { GetAsyncKeyState(VK_LBUTTON) } as u16 & 0x8000 == 0 {
                if let Ok(mut point) = PET_DRAG_RELEASE_POINT.lock() {
                    if point.is_none() {
                        *point = Some((cursor.x, cursor.y));
                    }
                }
                PET_NATIVE_DRAG_ACTIVE.store(false, std::sync::atomic::Ordering::SeqCst);
                PET_DRAG_RELEASED.store(true, std::sync::atomic::Ordering::SeqCst);
                return;
            }
            if last_cursor == Some((cursor.x, cursor.y)) {
                std::thread::sleep(std::time::Duration::from_millis(4));
                continue;
            }
            last_cursor = Some((cursor.x, cursor.y));
            // 落手前再查一次释放：钩子可能刚好记到了，最终定位让给释放命令。
            if PET_DRAG_RELEASED.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            let Some(origin) = PET_DRAG_ORIGIN.lock().ok().and_then(|guard| *guard) else {
                return;
            };
            let Some(window) = app.get_webview_window("pet") else {
                return;
            };
            if let (Some(monitor), Ok(window_size)) =
                (pet_monitor_at_cursor(&app, cursor.x, cursor.y, &window), window.outer_size())
            {
                let target =
                    pet_clamped_drag_target(&monitor, window_size, cursor.x, cursor.y, origin);
                let _ = window.set_position(tauri::Position::Physical(target));
            }
            std::thread::sleep(std::time::Duration::from_millis(4));
        }
    });
}

/// 调用方窗口所在显示器的逻辑几何（与 Tauri LogicalPosition / 设置里的 x/y 同一坐标系）。
///
/// 页面侧不能拿 `window.screen.width/height` 当逻辑屏宽：Chromium 的 screen 是 CSS 像素
/// （物理 / devicePixelRatio），而 Tauri 逻辑像素是物理 / 窗口缩放比。本机实测
/// devicePixelRatio≈1.995、窗口缩放 1.75，两者差 14%——拿 screen 当边界会把桌宠卡在离
/// 屏幕右下角还差一截的位置，拖到角上松手又被前端 clamp 弹回。几何口径收口到这里，
/// 页面只消费同一份逻辑屏幕尺寸。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopMetrics {
    scale: f64,
    screen_width: f64,
    screen_height: f64,
}

#[tauri::command]
async fn pet_desktop_metrics(window: tauri::WebviewWindow) -> Result<DesktopMetrics, String> {
    let scale = window
        .scale_factor()
        .map_err(|e| format!("读取窗口缩放比例失败：{e}"))?
        .max(1.0);
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
        .ok_or_else(|| "未找到当前显示器".to_string())?;
    let size = monitor.size();
    Ok(DesktopMetrics {
        scale,
        screen_width: size.width as f64 / scale,
        screen_height: size.height as f64 / scale,
    })
}

/// 返回桌宠窗口的逻辑坐标。Tauri 的窗口位置是物理像素，设置与前端活动边界使用 DIP。
#[tauri::command]
async fn pet_window_position(app: tauri::AppHandle) -> Result<(f64, f64), String> {
    let window = app
        .get_webview_window("pet")
        .ok_or_else(|| "桌宠窗口不存在".to_string())?;
    let scale = window
        .scale_factor()
        .map_err(|e| format!("读取桌宠缩放比例失败：{e}"))?;
    let position = window
        .outer_position()
        .map_err(|e| format!("读取桌宠窗口位置失败：{e}"))?;
    Ok((position.x as f64 / scale, position.y as f64 / scale))
}

/// 光标所在的显示器；找不到（跨屏边界瞬间）回退窗口当前显示器。
fn pet_monitor_at_cursor(
    app: &tauri::AppHandle,
    cursor_x: i32,
    cursor_y: i32,
    window: &tauri::WebviewWindow,
) -> Option<tauri::Monitor> {
    app.available_monitors().ok().and_then(|monitors| {
        monitors.into_iter().find(|monitor| {
            let position = monitor.position();
            let size = monitor.size();
            cursor_x >= position.x
                && cursor_y >= position.y
                && cursor_x < position.x.saturating_add(size.width as i32)
                && cursor_y < position.y.saturating_add(size.height as i32)
        })
    }).or_else(|| window.current_monitor().ok().flatten())
}

/// 「光标 - 按下偏移」的目标位置钳进显示器整屏范围（物理像素）：允许贴
/// 任务栏覆盖的边缘，不允许出屏。物理坐标绕开工作区钳制——桌宠能贴边
/// 停在任务栏上方之外靠的就是它。
///
/// 原版大窗模型下窗口比本体大、本体还带偏移（窗口左上角 = 本体位置 − 偏移），
/// 若仍按「窗口矩形」钳进屏幕，本体就被困在窗口余量之间拖不到边缘。改为按
/// **本体命中盒**钳制：命中盒四边占比（前端上报）× 窗口物理矩形 = 命中盒在
/// 屏幕上的位置；窗口的透明余量可以挂出屏幕，只要本体命中盒留在整屏内
/// （对齐 dsh-pet 的 reachInset「身体可达、余量可挂屏外」）。命中盒左右占比
/// 正是本体盒左右，纵向略收头顶留白，前端 finishNativeDrag 按本体盒再钳一次兜底。
fn pet_clamped_drag_target(
    monitor: &tauri::Monitor,
    window_size: tauri::PhysicalSize<u32>,
    cursor_x: i32,
    cursor_y: i32,
    origin: PetDragOrigin,
) -> tauri::PhysicalPosition<i32> {
    let bounds = monitor.position();
    let bounds_size = monitor.size();
    let w = window_size.width.max(1) as f64;
    let h = window_size.height.max(1) as f64;
    let (lf, tf, rf, bf) = PET_HIT_BOX.lock().map(|g| *g).unwrap_or((0.0, 0.15, 1.0, 1.0));
    // 命中盒相对窗口左上角的物理偏移（缩放同源于 GetWindowRect，无需 DPI 换算）。
    let hit_l = (lf * w).round() as i32;
    let hit_t = (tf * h).round() as i32;
    let hit_r = (rf * w).round() as i32;
    let hit_b = (bf * h).round() as i32;
    // 窗口可挂出屏幕：左缘最小 = 屏左 − 命中盒左偏移，右缘最大 = 屏右 − 命中盒右偏移。
    let min_x = bounds.x.saturating_sub(hit_l);
    let max_x = bounds
        .x
        .saturating_add(bounds_size.width as i32)
        .saturating_sub(hit_r);
    let min_y = bounds.y.saturating_sub(hit_t);
    let max_y = bounds
        .y
        .saturating_add(bounds_size.height as i32)
        .saturating_sub(hit_b);
    // 命中盒比屏还大的极端情况：max < min，退回只保证左/上缘可见。
    let max_x = max_x.max(min_x);
    let max_y = max_y.max(min_y);
    tauri::PhysicalPosition::new(
        cursor_x.saturating_sub(origin.offset_x).clamp(min_x, max_x),
        cursor_y.saturating_sub(origin.offset_y).clamp(min_y, max_y),
    )
}

/// 左键释放的最终定位 + 甩抛初速度：按释放时全局光标和按下偏移算「光标 - 偏移」，
/// 钳进整屏后用物理坐标落位；同时把拖动线程采到的速度换算成逻辑 px/s 上报，
/// 供前端接回 startFling（原生拖动期间 WebView 收不到 pointermove，前端自己算不出速度）。
/// 释放点通常由全局鼠标钩子记录（覆盖 WebView 收不到 pointerup 的情况），拖动线程的
/// GetAsyncKeyState 兜底也会补记。
#[tauri::command]
async fn pet_window_drag_released(
    app: tauri::AppHandle,
) -> Result<(bool, Option<(f64, f64)>, (f64, f64)), String> {
    if !PET_DRAG_RELEASED.swap(false, std::sync::atomic::Ordering::SeqCst) {
        return Ok((false, None, (0.0, 0.0)));
    }
    let point = PET_DRAG_RELEASE_POINT.lock().ok().and_then(|mut value| value.take());
    let origin = PET_DRAG_ORIGIN.lock().ok().and_then(|mut value| value.take());
    let (vel_phys_x, vel_phys_y) = PET_DRAG_RELEASE_VEL.lock().map(|g| *g).unwrap_or((0.0, 0.0));
    let mut logical_position = None;
    let mut logical_velocity = (0.0, 0.0);
    if let (Some((cursor_x, cursor_y)), Some(origin), Some(window)) = (
        point,
        origin,
        app.get_webview_window("pet"),
    ) {
        let monitor = pet_monitor_at_cursor(&app, cursor_x, cursor_y, &window);
        if let (Some(monitor), Ok(window_size)) = (monitor, window.outer_size()) {
            let target = pet_clamped_drag_target(&monitor, window_size, cursor_x, cursor_y, origin);
            let scale = monitor.scale_factor().max(1.0);
            logical_position = Some((target.x as f64 / scale, target.y as f64 / scale));
            // 物理 px/s → 逻辑 px/s，与前端 startFling 的速度单位（screenX 逻辑像素）一致。
            logical_velocity = (vel_phys_x / scale, vel_phys_y / scale);
            // PhysicalPosition 绕过工作区限制，允许桌宠贴到任务栏覆盖的屏幕边缘。
            if let Err(error) = window.set_position(tauri::Position::Physical(target)) {
                eprintln!("[pet] 桌宠释放定位失败，将由前端按整屏边界收尾：{error}");
            }
        }
    }
    Ok((true, logical_position, logical_velocity))
}

#[tauri::command]
async fn pet_window_resize(app: tauri::AppHandle, width: f64, height: f64) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("pet") {
        window
            .set_size(tauri::Size::Logical(tauri::LogicalSize::new(width, height)))
            .map_err(|e| format!("桌宠窗口改尺寸失败：{e}"))?;
        // 改尺寸会触发重合成，顺手重申透明背景（丢一次就是白底圆角卡）。
        let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
    }
    Ok(())
}

#[tauri::command]
async fn pet_window_set_always_on_top(app: tauri::AppHandle, always_on_top: bool) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("pet") {
        window
            .set_always_on_top(always_on_top)
            .map_err(|e| format!("桌宠窗口置顶失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
async fn pet_window_show_main(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        window
            .show()
            .map_err(|e| format!("主界面显示失败：{e}"))?;
        window
            .unminimize()
            .map_err(|e| format!("主界面还原失败：{e}"))?;
    }
    Ok(())
}

// ── 桌宠点击穿透（Windows）────────────────────────────────
// 贴合窗口在角色头顶上方仍留了一条气泡区，加上轮廓的矩形包围盒本就有空角——
// 这些透明区不该挡住下面的应用。做法：全局低级鼠标钩子全程拿光标位置，
// 落在角色命中区里就把窗口设回可交互，落在外头就设成点击穿透（WS_EX_TRANSPARENT）。
// 不用 Electron 的 forward 方案（Tauri 没有），也不逐像素命中（要抓帧），
// 矩形命中对 Q 版角色足够；切换只在状态变化时发生，不会每次移动都打一轮 IPC。

const WH_MOUSE_LL: i32 = 14;
const WM_MOUSEMOVE: usize = 0x0200;
const WM_LBUTTONUP: usize = 0x0202;
const VK_LBUTTON: i32 = 0x01;

#[repr(C)]
struct PetMsg {
    hwnd: isize,
    message: u32,
    wparam: usize,
    lparam: isize,
    time: u32,
    ptx: i32,
    pty: i32,
}

#[repr(C)]
struct MsllHookStruct {
    ptx: i32,
    pty: i32,
    mouse_data: u32,
    flags: u32,
    time: u32,
    extra_info: usize,
}

#[repr(C)]
struct PetPoint {
    x: i32,
    y: i32,
}

/// 本体命中盒在窗口内的四边占比（0..1）。原版大窗模型下窗口比角色大、角色还带
/// 偏移，钩子按完整盒判定；占比无量纲，× 窗口物理矩形现场算，跨进程不传绝对像素。
static PET_HIT_BOX: Mutex<(f64, f64, f64, f64)> = Mutex::new((0.0, 0.15, 1.0, 1.0));
/// 拖拽中 = true：钩子不介入，窗口保持可交互（否则指针拖出包围盒的一瞬窗口会失焦断拖）。
static PET_HIT_ACTIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 钩子回调算出的期望穿透态：0 = 可交互，1 = 穿透。回调里只写这个原子量——
/// LL 钩子回调超过系统超时（默认 ~300ms）会被 Windows 静默摘除，
/// 所以绝不能在回调里同步等 set_ignore_cursor_events，由独立线程轮询落地。
static PET_WANT_IGNORE: std::sync::atomic::AtomicI8 = std::sync::atomic::AtomicI8::new(1);
static PET_HOOK_APP: Mutex<Option<tauri::AppHandle>> = Mutex::new(None);
static PET_HOOK_STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static PET_HOOK_HWND: Mutex<isize> = Mutex::new(0);
/// 原生拖动释放时 WebView 可能收不到 pointerup，用钩子把它转成可轮询的信号。
static PET_DRAG_RELEASED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static PET_NATIVE_DRAG_ACTIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 拖动代际与窗口移动共享锁：拒绝拖动启动前已经发出的延迟位置命令。
static PET_MOVE_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
/// 拖动跟随线程的纪元：每次启动拖动 +1。线程持有自己的纪元，发现不一致
/// （新一轮拖动已开始）就退位，防止旧线程拿新一轮的偏移继续搬窗口。
static PET_DRAG_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static PET_MOVE_LOCK: Mutex<()> = Mutex::new(());
/// 原生拖动开始时光标相对窗口左上角的物理偏移。
static PET_DRAG_ORIGIN: Mutex<Option<PetDragOrigin>> = Mutex::new(None);
/// 全局鼠标钩子捕获的左键释放点（物理屏幕坐标）。
static PET_DRAG_RELEASE_POINT: Mutex<Option<(i32, i32)>> = Mutex::new(None);
/// 拖动跟随线程采样的最近几帧「光标位置 + 时刻」：释放时据此算甩抛初速度。
/// 原生拖动期间窗口由外壳逐帧直移，WebView 收不到 pointermove，前端无法自己
/// 累积速度——只能由这里采样、随释放一并上报（物理像素/秒，前端按 scale 换 DIP）。
static PET_DRAG_SAMPLES: Mutex<Vec<(std::time::Instant, i32, i32)>> = Mutex::new(Vec::new());
/// 释放速度缓存（物理像素/秒），在 PET_DRAG_RELEASED 置位前写好，随释放命令取走。
static PET_DRAG_RELEASE_VEL: Mutex<(f64, f64)> = Mutex::new((0.0, 0.0));

/// 由最近采样算释放速度（物理 px/s）：取时间窗内首尾两点做差，避免最后一帧
/// 抖动主导（单帧 4ms 的位移噪声会放大成很大的速度）。样本按时刻升序。
fn pet_drag_velocity_from(samples: &[(std::time::Instant, i32, i32)]) -> (f64, f64) {
    if samples.len() < 2 { return (0.0, 0.0); }
    let first = samples[0];
    let last = samples[samples.len() - 1];
    let dt = last.0.duration_since(first.0).as_secs_f64();
    if dt <= 0.0 || dt > 0.4 { return (0.0, 0.0); } // 时间窗异常（停住太久/时钟问题）不当甩抛
    (
        (last.1 - first.1) as f64 / dt,
        (last.2 - first.2) as f64 / dt,
    )
}

#[derive(Clone, Copy)]
struct PetDragOrigin {
    offset_x: i32,
    offset_y: i32,
}

#[link(name = "user32")]
extern "system" {
    fn SetWindowsHookExW(idhook: i32, lpfn: unsafe extern "system" fn(i32, usize, isize) -> isize, hmod: isize, threadid: u32) -> isize;
    fn UnhookWindowsHookEx(hhk: isize) -> i32;
    fn CallNextHookEx(hhk: isize, ncode: i32, wparam: usize, lparam: isize) -> isize;
    fn GetMessageW(msg: *mut PetMsg, hwnd: isize, min: u32, max: u32) -> i32;
    fn GetWindowRect(hwnd: isize, rect: *mut PetRect) -> i32;
    fn GetCursorPos(point: *mut PetPoint) -> i32;
    fn GetAsyncKeyState(vkey: i32) -> i16;
}

#[repr(C)]
struct PetRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

fn pet_hook_log(message: &str) {
    // stderr 在打包壳里没人看，穿透诊断落到文件，排障直接看这里。
    use std::io::Write;
    let path = std::env::temp_dir().join("xiaomo-pet-hook.log");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "[{}] {}", std::process::id(), message);
    }
}

static PET_HOOK_SEEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static PET_HOOK_LAST_WANT: std::sync::atomic::AtomicI8 = std::sync::atomic::AtomicI8::new(-1);

unsafe extern "system" fn pet_mouse_hook(ncode: i32, wparam: usize, lparam: isize) -> isize {
    if !PET_HOOK_SEEN.swap(true, std::sync::atomic::Ordering::SeqCst) {
        pet_hook_log("钩子首次回调触发");
    }
    if ncode >= 0 && wparam == WM_LBUTTONUP {
        if PET_NATIVE_DRAG_ACTIVE.swap(false, std::sync::atomic::Ordering::SeqCst) {
            let point = if lparam != 0 {
                let hs = lparam as *const MsllHookStruct;
                Some(((*hs).ptx, (*hs).pty))
            } else {
                None
            };
            if let Ok(mut release) = PET_DRAG_RELEASE_POINT.lock() {
                *release = point;
            }
            PET_DRAG_RELEASED.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
    if ncode >= 0 && wparam == WM_MOUSEMOVE {
        let hs = lparam as *const MsllHookStruct;
        if !hs.is_null() {
            let px = (*hs).ptx;
            let py = (*hs).pty;
            let hwnd = PET_HOOK_HWND.lock().map(|g| *g).unwrap_or(0);
            if hwnd != 0 {
                let mut rect = PetRect { left: 0, top: 0, right: 0, bottom: 0 };
                if GetWindowRect(hwnd, &mut rect) != 0 {
                    // pt 与 GetWindowRect 同坐标系（同为当前进程视角的屏幕坐标），
                    // 直接比较，不做任何 DPI 换算。命中盒四边是相对窗口物理矩形的占比：
                    // 大窗模型下透明余量不该挡点击，只有本体矩形那块可交互。
                    let width = (rect.right - rect.left).max(1) as f64;
                    let height = (rect.bottom - rect.top).max(1) as f64;
                    let (lf, tf, rf, bf) = PET_HIT_BOX.lock().map(|g| *g).unwrap_or((0.0, 0.15, 1.0, 1.0));
                    let hit_left = rect.left as f64 + lf * width;
                    let hit_right = rect.left as f64 + rf * width;
                    let hit_top = rect.top as f64 + tf * height;
                    let hit_bottom = rect.top as f64 + bf * height;
                    let inside = (px as f64) >= hit_left && (px as f64) <= hit_right
                        && (py as f64) >= hit_top && (py as f64) <= hit_bottom;
                    let active = PET_HIT_ACTIVE.load(std::sync::atomic::Ordering::SeqCst);
                    let want = if active || inside { 0i8 } else { 1i8 };
                    let prev = PET_HOOK_LAST_WANT.swap(want, std::sync::atomic::Ordering::SeqCst);
                    if prev != want {
                        pet_hook_log(&format!("判定 want={want} at ({px},{py}) win=({},{})-({},{}) active={active}", rect.left, rect.top, rect.right, rect.bottom));
                    }
                    PET_WANT_IGNORE.store(want, std::sync::atomic::Ordering::SeqCst);
                }
            }
        }
    }
    CallNextHookEx(0, ncode, wparam, lparam)
}

/// 装全局鼠标钩子（只装一次，线程自带消息泵，随进程退出回收）。
/// 另起一个轮询线程把期望穿透态落成 set_ignore_cursor_events——
/// 钩子回调保持微秒级返回，避开 Windows 对 LL 钩子的超时摘除。
fn ensure_pet_mouse_hook(app: tauri::AppHandle, hwnd: isize) {
    if let Ok(mut guard) = PET_HOOK_HWND.lock() {
        *guard = hwnd;
    }
    if let Ok(mut guard) = PET_HOOK_APP.lock() {
        *guard = Some(app);
    }
    if PET_HOOK_STARTED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(|| unsafe {
        let hook = SetWindowsHookExW(WH_MOUSE_LL, pet_mouse_hook, 0, 0);
        if hook == 0 {
            pet_hook_log("鼠标钩子安装失败（点击穿透不可用，桌宠照常）");
            return;
        }
        pet_hook_log("鼠标钩子已安装");
        let mut msg = PetMsg { hwnd: 0, message: 0, wparam: 0, lparam: 0, time: 0, ptx: 0, pty: 0 };
        while GetMessageW(&mut msg, 0, 0, 0) > 0 {}
        UnhookWindowsHookEx(hook);
        pet_hook_log("鼠标钩子已卸载");
    });
    std::thread::spawn(|| {
        let mut applied: Option<bool> = None;
        loop {
            let want = PET_WANT_IGNORE.load(std::sync::atomic::Ordering::SeqCst) != 0;
            if applied != Some(want) {
                let app = PET_HOOK_APP.lock().ok().and_then(|g| g.clone());
                if let Some(app) = app {
                    if let Some(window) = app.get_webview_window("pet") {
                        match window.set_ignore_cursor_events(want) {
                            Ok(()) => {
                                applied = Some(want);
                                pet_hook_log(if want { "点击穿透 = true（透明区放行）" } else { "点击穿透 = false（角色可交互）" });
                            }
                            Err(e) => pet_hook_log(&format!("set_ignore_cursor_events 失败：{e}")),
                        }
                    }
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
    });
}

/// 前端上报本体命中盒四边占比（相对窗口矩形）+ 是否交互中（拖拽）。命中判定在
/// 钩子里按窗口物理矩形现场算，坐标系天然一致（pt 与 GetWindowRect 同源），
/// 跨进程不传绝对像素。占比会钳进 0..1 并强制 left<right / top<bottom。
#[tauri::command]
async fn pet_window_set_hit(
    app: tauri::AppHandle,
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
    active: bool,
) -> Result<(), String> {
    let l = left.clamp(0.0, 1.0);
    let r = right.clamp(0.0, 1.0);
    let t = top.clamp(0.0, 1.0);
    let b = bottom.clamp(0.0, 1.0);
    let hit_box = if l < r && t < b { (l, t, r, b) } else { (0.0, 0.15, 1.0, 1.0) };
    if let Ok(mut guard) = PET_HIT_BOX.lock() {
        *guard = hit_box;
    }
    PET_HIT_ACTIVE.store(active, std::sync::atomic::Ordering::SeqCst);
    // 记住桌宠窗口句柄，供钩子查窗口矩形。
    if let Some(window) = app.get_webview_window("pet") {
        let hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        ensure_pet_mouse_hook(app, hwnd);
    }
    Ok(())
}

// ── 托盘与开机自启（桌面）────────────────────────────────

/// 把主窗口恢复可见并夺回焦点。藏进托盘、最小化、被别的窗口压住，三种情况都走这一个函数——
/// 单实例回调和托盘菜单要的是同一个动作，分开写迟早两边不一致。
#[cfg(desktop)]
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg(desktop)]
fn tray_enabled(app: &tauri::AppHandle) -> bool {
    app.try_state::<TrayState>()
        .and_then(|state| state.0.lock().ok().map(|v| *v))
        .unwrap_or(true)
}

/// 托盘图标 + 菜单。由 `apply_desktop_prefs` 按用户那个「托盘常驻」开关建或拆——
/// 开关本身是用户的决定，所以关掉之后**托盘图标也不留**，不是"图标常在、只是 × 的行为变"。
/// 「打开小茉」把藏起来或最小化的窗口唤回；「退出小茉」走 app.exit → RunEvent::Exit，
/// 那条路上才有"顺手杀 sidecar"，不留孤儿进程。
#[cfg(desktop)]
fn build_tray(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let open = MenuItem::with_id(app, "open", "打开小茉", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出小茉", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("小茉（仍在后台：会继续主动联系你）")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main_window(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    // 图标用应用自带那一份（同一个来源，不会出现「任务栏新、托盘旧」那种两张皮）。
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// 按偏好改系统登录项与托盘常驻。
/// 先拆再建：这条函数每次收到标记都会跑一遍，不先拆会出现两个托盘图标。
#[cfg(desktop)]
fn apply_desktop_prefs(app: &tauri::AppHandle, autostart: bool, tray: bool) {
    apply_autostart(app, autostart);
    if let Some(state) = app.try_state::<TrayState>() {
        if let Ok(mut current) = state.0.lock() {
            *current = tray;
        }
    }
    if tray {
        let _ = app.remove_tray_by_id(TRAY_ID);
        if let Err(error) = build_tray(app) {
            println!("[tray] 建托盘图标失败：{error}");
        }
    } else {
        let _ = app.remove_tray_by_id(TRAY_ID);
    }
}

/// 按偏好写/清系统登录项。
/// ⚠️ debug 构建（`npm run desktop`）一律不动：否则每次开发都会把
/// `target/debug/xiaomo-ai.exe` 注册成开机启动项，用户重启后弹出一个开发窗口。
#[cfg(desktop)]
fn apply_autostart(app: &tauri::AppHandle, enable: bool) {
    if cfg!(debug_assertions) {
        println!("[tray] debug 构建，跳过开机自启（enable={enable}）");
        return;
    }
    use tauri_plugin_autostart::ManagerExt;
    let manager = app.autolaunch();
    let result = if enable { manager.enable() } else { manager.disable() };
    if let Err(error) = result {
        // 失败必须可见：用户以为开了自启，重启后却没有，是最难查的一类"没生效"。
        println!("[tray] 设置开机自启失败（enable={enable}）：{error}");
    }
}

/// 从 desktop.json 的内容里取两个布尔偏好（大写键，和 PORT / DATA_DIR 一路）。
#[cfg(desktop)]
fn prefs_from_json(value: &serde_json::Value) -> (bool, bool) {
    let flag = |key: &str, default: bool| {
        value.get(key).and_then(|v| v.as_bool()).unwrap_or(default)
    };
    // 两个缺省都跟 src/core/desktop-prefs.ts 的 DEFAULTS 对齐（用户拍的：默认都不开）。
    (flag("AUTOSTART", false), flag("TRAY", false))
}
