//! Claude 用鼠标键盘时，核心自己没管、由 Urd 补上的三件事：
//! - 每一步都要用户批准。用户在 Urd 里一点「允许」，Urd 就到了最前面，盖住要操作的窗口，核心随后检查目标时就会拒绝。
//!   所以弹确认时记下 Urd 后面那个窗口，点了允许先切回去，再让核心动手（`Front`）。
//! - macOS 上核心按快捷键时没有松开修饰键（`release_modifiers`）。
//! - macOS 上核心读写剪贴板时没有说明文字是 UTF-8（`utf8_locale`）。

use std::time::{Duration, Instant};
use tauri::WebviewWindow;

/// 切换桌面空间的动画也要等完。
const SWITCH: Duration = Duration::from_secs(2);

/// 最前面的、不是 Urd 的窗口。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Front(imp::Id);

impl Front {
    pub fn now() -> Option<Self> {
        imp::front_to_back()
            .into_iter()
            .find(|id| !imp::own(*id))
            .map(Self)
    }

    /// 用户在 `asked` 里点「允许」以后切回这个窗口，等它真的到了最前面。
    /// 切不回去（窗口关了，或者用户刚切到同一个程序的另一个窗口）就让 Urd 回到最前面：
    /// 核心会拒绝这一步并告诉 Claude，不会打进别的窗口。
    pub fn restore(self, asked: &WebviewWindow) {
        let id = self.0;
        let back = imp::exists(id)
            && imp::activate(id)
            && until(|| imp::front_to_back().first() == Some(&id) && imp::active(id));
        if !back && asked.set_focus().is_ok() {
            until(|| {
                imp::front_to_back()
                    .first()
                    .is_some_and(|top| imp::own(*top) && imp::active(*top))
            });
        }
    }
}

fn until(done: impl Fn() -> bool) -> bool {
    let start = Instant::now();
    while !done() {
        if start.elapsed() > SWITCH {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

/// 核心（到 0.1.66 都是）按 ⌘C 这类快捷键时只给字母键带上 ⌘ 标记，从不松开 ⌘，系统就一直以为它还按着：
/// 接下来打的字全成了快捷键，点击成了 ⌘ 点击，直到用户自己按一次修饰键。每步按键做完替它松开。
#[cfg(target_os = "macos")]
pub fn release_modifiers() {
    use objc2_core_graphics::{
        CGEvent, CGEventFlags, CGEventSource, CGEventSourceStateID, CGEventTapLocation,
    };
    let held = CGEventSource::flags_state(CGEventSourceStateID::HIDSystemState);
    // 左侧四个修饰键的键码
    for (flag, code) in [
        (CGEventFlags::MaskCommand, 55),
        (CGEventFlags::MaskShift, 56),
        (CGEventFlags::MaskAlternate, 58),
        (CGEventFlags::MaskControl, 59),
    ] {
        if !held.contains(flag) {
            continue;
        }
        if let Some(up) = CGEvent::new_keyboard_event(None, code, false) {
            CGEvent::set_flags(Some(&up), CGEventFlags::empty());
            CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&up));
        }
    }
}

/// 核心用 `pbcopy` / `pbpaste` 读写剪贴板，它们按环境里的语言设置认文字。从访达启动的程序没有这个设置，
/// 中文写进去变成空的、读出来是乱码。没有就补上。子进程也会带着：只补 `LC_CTYPE`，命令输出的语言不变；
/// 不写成 `UTF-8`，ssh 会把它带到 Linux 上，那边没有这个名字。
/// 要在起别的线程之前调。
#[cfg(target_os = "macos")]
pub fn utf8_locale() {
    let set = |k| std::env::var_os(k).is_some_and(|v| !v.is_empty());
    if !["LC_ALL", "LC_CTYPE", "LANG"].into_iter().any(set) {
        std::env::set_var("LC_CTYPE", "en_US.UTF-8");
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
    use objc2_core_foundation::{
        CFArray, CFDictionary, CFNumber, CFRetained, CFString, CFType, CGRect,
    };
    use objc2_core_graphics::{
        kCGWindowBounds, kCGWindowLayer, kCGWindowNumber, kCGWindowOwnerPID,
        CGRectMakeWithDictionaryRepresentation, CGWindowListCopyWindowInfo, CGWindowListOption,
    };

    /// 进程号和窗口号
    pub type Id = (i32, i32);

    /// 屏幕上的普通窗口，从前到后，和核心算法一致：菜单栏、程序坞、通知这些浮层（layer 不是 0）不算，
    /// 有些程序留着的 1×1 辅助窗口也不算。
    pub fn front_to_back() -> Vec<Id> {
        let options =
            CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements;
        let Some(list) = CGWindowListCopyWindowInfo(options, 0) else {
            return vec![];
        };
        // SAFETY: 系统文档写明返回的是「CFString 到 CFType」的字典数组
        let list =
            unsafe { CFRetained::cast_unchecked::<CFArray<CFDictionary<CFString, CFType>>>(list) };
        let number = |w: &CFDictionary<CFString, CFType>, key: &CFString| {
            w.get(key)?.downcast_ref::<CFNumber>()?.as_i32()
        };
        // SAFETY: 四个键都是系统常量，kCGWindowBounds 的值就是 CGRect 写成的字典
        let visible = |w: &CFDictionary<CFString, CFType>| {
            let bounds = w.get(unsafe { kCGWindowBounds })?;
            let mut rect = CGRect::default();
            unsafe {
                CGRectMakeWithDictionaryRepresentation(
                    bounds.downcast_ref::<CFDictionary>(),
                    &mut rect,
                )
            }
            .then_some(rect.size.width >= 2.0 && rect.size.height >= 2.0)
        };
        list.iter()
            .filter(|w| number(w, unsafe { kCGWindowLayer }) == Some(0))
            .filter(|w| visible(w) == Some(true))
            .filter_map(|w| {
                Some((
                    number(&w, unsafe { kCGWindowOwnerPID })?,
                    number(&w, unsafe { kCGWindowNumber })?,
                ))
            })
            .collect()
    }

    pub fn own((pid, _): Id) -> bool {
        pid == std::process::id() as i32
    }

    /// 不看它在不在屏幕上：全屏的窗口在另一个桌面空间，切过去才看得到
    pub fn exists((_, window): Id) -> bool {
        CGWindowListCopyWindowInfo(CGWindowListOption::OptionIncludingWindow, window as u32)
            .is_some_and(|list| !list.is_empty())
    }

    /// 窗口在最前面不够：键盘发给激活的程序，两者差几毫秒
    pub fn active((pid, _): Id) -> bool {
        NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            .is_some_and(|app| app.isActive())
    }

    pub fn activate((pid, _): Id) -> bool {
        NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            .is_some_and(|app| app.activateWithOptions(NSApplicationActivationOptions::empty()))
    }
}

#[cfg(windows)]
mod imp {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindow, GetWindowLongW, GetWindowRect, GetWindowTextW,
        GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetForegroundWindow, ShowWindow,
        GWL_EXSTYLE, GW_HWNDNEXT, SW_RESTORE, WS_EX_TOOLWINDOW,
    };

    /// HWND 是裸指针，不能跨线程传，存成数字。
    pub type Id = isize;

    fn hwnd(id: Id) -> HWND {
        HWND(id as *mut _)
    }

    /// 从正在用的窗口开始往后数。不从最顶上数：任务栏、悬浮窗一直排在那里。
    pub fn front_to_back() -> Vec<Id> {
        let mut out = vec![];
        let mut next = Some(unsafe { GetForegroundWindow() });
        while let Some(h) = next.filter(|h| !h.is_invalid()) {
            if usable(h) {
                out.push(h.0 as isize);
            }
            next = unsafe { GetWindow(h, GW_HWNDNEXT) }.ok();
        }
        out
    }

    /// 用户看得到的普通窗口，和核心算法一致：任务栏、悬浮条、桌面、1×1 辅助窗口不算。
    /// cloaked：应用商店的程序关掉以后窗口还在，只是系统不画。
    fn usable(h: HWND) -> bool {
        let (mut cloaked, mut title, mut rect) = (0u32, [0u16; 32], RECT::default());
        unsafe {
            let _ = DwmGetWindowAttribute(h, DWMWA_CLOAKED, (&raw mut cloaked).cast(), 4);
            let _ = GetWindowRect(h, &mut rect);
            let n = GetWindowTextW(h, &mut title) as usize;
            let title = String::from_utf16_lossy(&title[..n]);
            IsWindowVisible(h).as_bool()
                && !IsIconic(h).as_bool()
                && cloaked == 0
                && GetWindowLongW(h, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0 == 0
                && !title.is_empty()
                && title != "Program Manager"
                && rect.right - rect.left >= 2
                && rect.bottom - rect.top >= 2
        }
    }

    pub fn own(id: Id) -> bool {
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(hwnd(id), Some(&mut pid)) };
        pid == std::process::id()
    }

    pub fn exists(id: Id) -> bool {
        unsafe { IsWindowVisible(hwnd(id)) }.as_bool()
    }

    /// front_to_back 会跳过任务栏、输入法这些，排第一的不一定就是激活的
    pub fn active(id: Id) -> bool {
        unsafe { GetForegroundWindow() == hwnd(id) }
    }

    pub fn activate(id: Id) -> bool {
        unsafe {
            if IsIconic(hwnd(id)).as_bool() {
                let _ = ShowWindow(hwnd(id), SW_RESTORE);
            }
            SetForegroundWindow(hwnd(id)).as_bool() || active(id)
        }
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod imp {
    pub type Id = i32;
    pub fn front_to_back() -> Vec<Id> {
        vec![]
    }
    pub fn own(_: Id) -> bool {
        false
    }
    pub fn exists(_: Id) -> bool {
        false
    }
    pub fn active(_: Id) -> bool {
        false
    }
    pub fn activate(_: Id) -> bool {
        false
    }
}
