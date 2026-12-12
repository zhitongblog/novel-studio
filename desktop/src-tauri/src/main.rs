#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// StoryAlter 桌面端：Tauri 原生窗口 + 启动时拉起 Node 引擎(novel serve)作为后端。
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
// 让子进程不弹黑色控制台窗口（藏起「机器」）——node 引擎、powershell 清端口都用。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

// 原生"选择文件夹"对话框，返回所选目录路径（取消则返回 null）。
#[tauri::command]
fn pick_folder(app: tauri::AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok())
        .map(|pb| pb.to_string_lossy().to_string())
}

struct Sidecar(Mutex<Option<Child>>);

const ENGINE_PORT: &str = "8799";

// ── 单实例互斥锁（防止重复双击多开导致互杀 8799 引擎与 WebView2 锁冲突闪退）──
#[cfg(windows)]
mod single_instance {
    use std::ffi::c_void;

    const ERROR_ALREADY_EXISTS: u32 = 183;
    const SW_SHOW: i32 = 5;
    const SW_RESTORE: i32 = 9;

    type HWND = *mut c_void;
    type HANDLE = *mut c_void;
    type LPARAM = isize;
    type BOOL = i32;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(lp_mutex_attributes: *const c_void, b_initial_owner: BOOL, lp_name: *const u16) -> HANDLE;
        fn GetLastError() -> u32;
        fn CloseHandle(h_object: HANDLE) -> BOOL;
    }

    #[link(name = "user32")]
    extern "system" {
        fn FindWindowW(lp_class_name: *const u16, lp_window_name: *const u16) -> HWND;
        fn EnumWindows(lp_enum_func: unsafe extern "system" fn(HWND, LPARAM) -> BOOL, l_param: LPARAM) -> BOOL;
        fn GetWindowTextW(h_wnd: HWND, lp_string: *mut u16, n_max_count: i32) -> i32;
        fn IsWindowVisible(h_wnd: HWND) -> BOOL;
        fn IsIconic(h_wnd: HWND) -> BOOL;
        fn ShowWindow(h_wnd: HWND, n_cmd_show: i32) -> BOOL;
        fn SetForegroundWindow(h_wnd: HWND) -> BOOL;
    }

    pub struct Guard(HANDLE);

    impl Drop for Guard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CloseHandle(self.0); }
            }
        }
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe extern "system" fn enum_find_storyalter(hwnd: HWND, lparam: LPARAM) -> BOOL {
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut buf = [0u16; 256];
        let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if len > 0 {
            let title = String::from_utf16_lossy(&buf[..len as usize]);
            if title.starts_with("StoryAlter") {
                *(lparam as *mut HWND) = hwnd;
                return 0; // found -> stop enumeration
            }
        }
        1
    }

    fn focus_existing_window() {
        unsafe {
            let exact = to_wide("StoryAlter · AI 故事工作室");
            let mut hwnd = FindWindowW(std::ptr::null(), exact.as_ptr());
            if hwnd.is_null() {
                EnumWindows(enum_find_storyalter, (&mut hwnd as *mut HWND) as LPARAM);
            }
            if !hwnd.is_null() {
                let cmd = if IsIconic(hwnd) != 0 { SW_RESTORE } else { SW_SHOW };
                ShowWindow(hwnd, cmd);
                SetForegroundWindow(hwnd);
            }
        }
    }

    /// 抢占命名互斥体。若已有实例在运行，自动唤起已有窗口并返回 None。
    pub fn acquire() -> Option<Guard> {
        let name = to_wide("Local\\StoryAlterDesktopSingleInstance");
        unsafe {
            let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
            if handle.is_null() {
                // 创建失败时不阻断正常启动
                return Some(Guard(std::ptr::null_mut()));
            }
            if GetLastError() == ERROR_ALREADY_EXISTS {
                CloseHandle(handle);
                focus_existing_window();
                return None;
            }
            Some(Guard(handle))
        }
    }
}

#[cfg(not(windows))]
mod single_instance {
    pub struct Guard;
    pub fn acquire() -> Option<Guard> {
        Some(Guard)
    }
}

// 解析引擎入口 bin/novel.mjs 的路径，按优先级尝试多个候选位置：
// 1) 环境变量 NOVEL_STUDIO_ENGINE 覆盖
// 2) 打包后：Tauri 资源目录 <resource_dir>/engine/bin/novel.mjs（v2 标准）
// 3) 兼容：exe 同级 resources/engine/bin/novel.mjs
// 4) 开发期：编译期 src-tauri/../../bin/novel.mjs
// Windows 的 resource_dir() 会返回 \\?\ 前缀的 verbatim 路径，Node 的模块加载器无法解析
// （会误把 "D:" 当目录 lstat 报 EISDIR）。传给 node 前必须剥掉该前缀。
fn strip_verbatim(s: String) -> String {
    s.strip_prefix(r"\\?\").map(|x| x.to_string()).unwrap_or(s)
}

fn engine_path(resource_dir: Option<PathBuf>) -> String {
    if let Ok(p) = std::env::var("NOVEL_STUDIO_ENGINE") {
        return p;
    }
    let rel = |base: PathBuf| base.join("engine").join("bin").join("novel.mjs");
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(rd) = resource_dir {
        candidates.push(rel(rd.clone()));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(rel(dir.join("resources")));
            candidates.push(rel(dir.to_path_buf()));
        }
    }
    for c in candidates {
        if c.exists() {
            return strip_verbatim(c.to_string_lossy().to_string());
        }
    }
    concat!(env!("CARGO_MANIFEST_DIR"), "/../../bin/novel.mjs").to_string()
}

// 找 node：和「找不到可用模型」同一个根因——GUI 双击启动的 .app 只继承 launchd 的最小 PATH
// （/usr/bin:/bin:/usr/sbin:/sbin），Homebrew / nvm / npm-global 装的 node 一个都不在里面，
// Command::new("node") 直接 ENOENT，引擎起不来 → 窗口一片空白。终端里启动却一切正常。
// 顺序：环境变量覆盖 → 常见安装位置 → 问登录 shell（nvm/fnm 只在 rc 里注入）→ 兜底裸 "node"。
fn node_bin() -> String {
    if let Ok(p) = std::env::var("NOVEL_STUDIO_NODE") {
        if !p.is_empty() {
            return p;
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let home = std::env::var("HOME").unwrap_or_default();
        let mut cands: Vec<String> = vec![
            "/opt/homebrew/bin/node".to_string(),
            "/usr/local/bin/node".to_string(),
            "/usr/bin/node".to_string(),
        ];
        if !home.is_empty() {
            for rel in [".npm-global/bin/node", ".volta/bin/node", ".bun/bin/node", ".local/bin/node"] {
                cands.push(format!("{}/{}", home, rel));
            }
        }
        for c in &cands {
            if std::path::Path::new(c).exists() {
                return c.clone();
            }
        }
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
        if let Ok(out) = Command::new(&shell).args(["-ilc", "command -v node"]).output() {
            let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !p.is_empty() && std::path::Path::new(&p).exists() {
                return p;
            }
        }
    }
    "node".to_string()
}

// 启动引擎前先杀掉占用 8787 的残留旧引擎（杜绝"僵尸引擎占端口→新引擎绑不上→旧代码一直服务"）。
fn kill_stale_engine() {
    #[cfg(target_os = "windows")]
    {
        let ps = format!(
            "Get-NetTCPConnection -LocalPort {} -State Listen -ErrorAction SilentlyContinue | ForEach-Object {{ Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }}",
            ENGINE_PORT
        );
        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", &ps]);
        cmd.creation_flags(CREATE_NO_WINDOW);   // 清端口时也别闪窗
        let _ = cmd.status();
        std::thread::sleep(std::time::Duration::from_millis(1200));
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = Command::new("sh")
            .arg("-c")
            .arg(format!("PATH=\"/usr/sbin:/usr/bin:/bin:$PATH\" lsof -ti tcp:{} | xargs kill -9 2>/dev/null || true", ENGINE_PORT))
            .status();
        std::thread::sleep(std::time::Duration::from_millis(800));
    }
}

// 取用户主目录（不引 dirs crate，省依赖）：Windows 用 USERPROFILE，其它用 HOME。
fn dirs_home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from)
}

fn start_engine(resource_dir: Option<PathBuf>) -> Option<Child> {
    kill_stale_engine();   // 先清残留旧引擎，确保新引擎能绑上 8787（加载最新代码）
    let engine = engine_path(resource_dir);
    let node = node_bin();
    eprintln!("[storyalter] starting engine: {} {} serve --port {}", node, engine, ENGINE_PORT);
    let mut cmd = Command::new(&node);
    cmd.arg(&engine).arg("serve").arg("--port").arg(ENGINE_PORT);
    #[cfg(not(target_os = "windows"))]
    {
        let home = std::env::var("HOME").unwrap_or_default();
        let cur_path = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin:/usr/sbin:/sbin".to_string());
        let mut extra = vec![
            "/opt/homebrew/bin".to_string(),
            "/opt/homebrew/sbin".to_string(),
            "/usr/local/bin".to_string(),
        ];
        if !home.is_empty() {
            for rel in [".npm-global/bin", ".local/bin", ".agy/bin", ".volta/bin", ".bun/bin"] {
                extra.push(format!("{}/{}", home, rel));
            }
        }
        extra.push(cur_path);
        cmd.env("PATH", extra.join(":"));
    }
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);   // 引擎在后台跑，不弹黑色终端
    match cmd.spawn()
    {
        Ok(child) => Some(child),
        Err(e) => {
            eprintln!("[storyalter] failed to start engine ({}). 请确认已安装 Node。", e);
            None
        }
    }
}

fn main() {
    let _single_instance = match single_instance::acquire() {
        Some(guard) => guard,
        None => return,
    };

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![pick_folder])
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok();
            app.manage(Sidecar(Mutex::new(start_engine(resource_dir.clone()))));
            // 【引擎死了要自己爬起来】2026-09-15 一天里引擎无声无息地没了两次：
            // 一次把 277 章的重发停在半路没人知道，一次把大纲修订的会话记录抹了。
            // 表现都只是"HTTP 000"，窗口还在、界面还开着，作者完全看不出发生了什么。
            // 这里守着子进程：非正常退出就重启，并把事件写进 ~/.storyalter/engine-restart.log 留痕。
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_secs(5));
                let need_restart = {
                    match handle.try_state::<Sidecar>() {
                        None => false,
                        Some(sc) => {
                            let mut guard = sc.0.lock().unwrap();
                            match guard.as_mut() {
                                None => false,
                                Some(child) => matches!(child.try_wait(), Ok(Some(_))),
                            }
                        }
                    }
                };
                if !need_restart { continue; }
                let when = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
                if let Some(home) = dirs_home() {
                    let dir = home.join(".storyalter");
                    let _ = std::fs::create_dir_all(&dir);
                    let _ = std::fs::OpenOptions::new().create(true).append(true)
                        .open(dir.join("engine-restart.log"))
                        .map(|mut f| { use std::io::Write; let _ = writeln!(f, "{} 引擎进程已退出 → 自动重启", when); });
                }
                eprintln!("[storyalter] engine exited unexpectedly -> restarting");
                if let Some(sc) = handle.try_state::<Sidecar>() {
                    let mut guard = sc.0.lock().unwrap();
                    *guard = start_engine(resource_dir.clone());
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if let Some(sc) = window.app_handle().try_state::<Sidecar>() {
                    if let Some(mut c) = sc.0.lock().unwrap().take() {
                        let _ = c.kill();
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building StoryAlter");
    // macOS 上 Cmd+Q 直接走 App 级退出，不触发窗口 Destroyed，引擎会变成遗留的孤儿进程
    // （占着 8799 继续跑旧代码）。所以退出事件里也要收一次尸。
    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(sc) = handle.try_state::<Sidecar>() {
                if let Some(mut c) = sc.0.lock().unwrap().take() {
                    let _ = c.kill();
                }
            }
        }
    });
}
