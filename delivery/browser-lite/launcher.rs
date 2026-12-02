#![windows_subsystem = "windows"]

use std::env;
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::thread;
use std::time::Duration;

const PORT: u16 = 17863;
const ORIGIN: &str = "http://127.0.0.1:17863/";
const HEALTH_PATH: &str = "/.yuanqin-browser-lite-health";
const HEALTH_MARKER: &str = concat!("YUANQIN_BROWSER_LITE ", env!("YUANQIN_LITE_BUILD"), "\n");
const HEADER_LIMIT: usize = 16 * 1024;
const HEALTH_HEADER: &str = "X-Yuanqin-Browser-Lite: local";
// The packager generates a sorted list of URL paths and embeds their exact bytes.
include!(env!("YUANQIN_LITE_ASSETS"));
static ADDRESS_EDIT: AtomicIsize = AtomicIsize::new(0);
static OPEN_BUTTON: AtomicIsize = AtomicIsize::new(0);
static EXIT_BUTTON: AtomicIsize = AtomicIsize::new(0);
static EDIT_FONT: AtomicIsize = AtomicIsize::new(0);
static EDIT_BRUSH: OnceLock<isize> = OnceLock::new();
static HOVER_BUTTON: AtomicU32 = AtomicU32::new(0);

#[link(name = "user32")]
unsafe extern "system" {
    fn MessageBoxW(hwnd: isize, text: *const u16, caption: *const u16, flags: u32) -> i32;
    fn RegisterClassW(class: *const WndClassW) -> u16;
    fn CreateWindowExW(ex_style: u32, class: *const u16, title: *const u16, style: u32,
        x: i32, y: i32, width: i32, height: i32, parent: isize, menu: isize,
        instance: isize, param: *mut std::ffi::c_void) -> isize;
    fn DefWindowProcW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
    fn DestroyWindow(hwnd: isize) -> i32;
    fn ShowWindow(hwnd: isize, cmd: i32) -> i32;
    fn UpdateWindow(hwnd: isize) -> i32;
    fn GetMessageW(msg: *mut Msg, hwnd: isize, min: u32, max: u32) -> i32;
    fn TranslateMessage(msg: *const Msg) -> i32;
    fn DispatchMessageW(msg: *const Msg) -> isize;
    fn PostQuitMessage(code: i32);
    fn LoadCursorW(instance: isize, name: *const u16) -> isize;
    fn LoadIconW(instance: isize, name: *const u16) -> isize;
    fn IsDialogMessageW(hwnd: isize, msg: *mut Msg) -> i32;
    fn TrackMouseEvent(event: *mut TrackMouseEventStruct) -> i32;
    fn GetClientRect(hwnd: isize, rect: *mut Rect) -> i32;
    fn MoveWindow(hwnd: isize, x: i32, y: i32, width: i32, height: i32, repaint: i32) -> i32;
    fn SendMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
    fn SetProcessDpiAwarenessContext(context: isize) -> i32;
    fn GetDpiForSystem() -> u32;
    fn GetDpiForWindow(hwnd: isize) -> u32;
    fn BeginPaint(hwnd: isize, paint: *mut PaintStruct) -> isize;
    fn EndPaint(hwnd: isize, paint: *const PaintStruct) -> i32;
    fn DrawTextW(hdc: isize, text: *const u16, count: i32, rect: *mut Rect, format: u32) -> i32;
    fn DrawFocusRect(hdc: isize, rect: *const Rect) -> i32;
    fn FillRect(hdc: isize, rect: *const Rect, brush: isize) -> i32;
    fn SetWindowPos(hwnd: isize, after: isize, x: i32, y: i32, width: i32, height: i32, flags: u32) -> i32;
    fn InvalidateRect(hwnd: isize, rect: *const Rect, erase: i32) -> i32;
}

type SubclassProc = unsafe extern "system" fn(isize, u32, usize, isize, usize, usize) -> isize;

#[link(name = "comctl32")]
unsafe extern "system" {
    fn SetWindowSubclass(hwnd: isize, proc: SubclassProc, id: usize, data: usize) -> i32;
    fn DefSubclassProc(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
    fn RemoveWindowSubclass(hwnd: isize, proc: SubclassProc, id: usize) -> i32;
}

#[link(name = "shell32")]
unsafe extern "system" {
    fn ShellExecuteW(hwnd: isize, operation: *const u16, file: *const u16,
        parameters: *const u16, directory: *const u16, show: i32) -> isize;
}

#[link(name = "gdi32")]
unsafe extern "system" {
    fn CreateSolidBrush(color: u32) -> isize;
    fn CreatePen(style: i32, width: i32, color: u32) -> isize;
    fn SelectObject(hdc: isize, object: isize) -> isize;
    fn DeleteObject(object: isize) -> i32;
    fn RoundRect(hdc: isize, left: i32, top: i32, right: i32, bottom: i32, ellipse_w: i32, ellipse_h: i32) -> i32;
    fn Ellipse(hdc: isize, left: i32, top: i32, right: i32, bottom: i32) -> i32;
    fn SetBkMode(hdc: isize, mode: i32) -> i32;
    fn SetBkColor(hdc: isize, color: u32) -> u32;
    fn SetTextColor(hdc: isize, color: u32) -> u32;
    fn CreateFontW(height: i32, width: i32, escapement: i32, orientation: i32,
        weight: i32, italic: u32, underline: u32, strikeout: u32, charset: u32,
        output_precision: u32, clip_precision: u32, quality: u32,
        pitch_and_family: u32, face: *const u16) -> isize;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetModuleHandleW(name: *const u16) -> isize;
}

#[repr(C)]
struct WndClassW {
    style: u32,
    wnd_proc: Option<unsafe extern "system" fn(isize, u32, usize, isize) -> isize>,
    class_extra: i32,
    window_extra: i32,
    instance: isize,
    icon: isize,
    cursor: isize,
    background: isize,
    menu_name: *const u16,
    class_name: *const u16,
}

#[repr(C)]
struct Point { x: i32, y: i32 }

#[repr(C)]
#[derive(Clone, Copy)]
struct Rect { left: i32, top: i32, right: i32, bottom: i32 }

#[repr(C)]
struct PaintStruct {
    hdc: isize,
    erase: i32,
    paint: Rect,
    restore: i32,
    inc_update: i32,
    reserved: [u8; 32],
}

#[repr(C)]
struct DrawItemStruct {
    control_type: u32,
    control_id: u32,
    item_id: u32,
    item_action: u32,
    item_state: u32,
    item_hwnd: isize,
    hdc: isize,
    rect: Rect,
    item_data: usize,
}

#[repr(C)]
struct TrackMouseEventStruct {
    size: u32,
    flags: u32,
    hwnd: isize,
    hover_time: u32,
}

#[repr(C)]
struct Msg {
    hwnd: isize,
    message: u32,
    wparam: usize,
    lparam: isize,
    time: u32,
    point: Point,
    private: u32,
}

fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(Some(0)).collect() }

fn rgb(r: u8, g: u8, b: u8) -> u32 { u32::from(r) | (u32::from(g) << 8) | (u32::from(b) << 16) }
fn scale(value: i32, dpi: u32) -> i32 { ((value as i64 * dpi as i64 + 48) / 96) as i32 }

fn ui_font(px: i32, weight: i32, dpi: u32, family: &str) -> isize {
    let face = wide(family);
    unsafe { CreateFontW(-scale(px, dpi), 0, 0, 0, weight, 0, 0, 0, 1, 0, 0, 5, 0, face.as_ptr()) }
}

unsafe fn fill(hdc: isize, rect: Rect, color: u32) {
    let brush = CreateSolidBrush(color);
    FillRect(hdc, &rect, brush);
    DeleteObject(brush);
}

unsafe fn rounded(hdc: isize, rect: Rect, radius: i32, fill_color: u32, border: u32) {
    let brush = CreateSolidBrush(fill_color);
    let pen = CreatePen(0, 1, border);
    let old_brush = SelectObject(hdc, brush);
    let old_pen = SelectObject(hdc, pen);
    RoundRect(hdc, rect.left, rect.top, rect.right, rect.bottom, radius, radius);
    SelectObject(hdc, old_pen);
    SelectObject(hdc, old_brush);
    DeleteObject(pen);
    DeleteObject(brush);
}

unsafe fn draw_label(hdc: isize, label: &str, mut rect: Rect, px: i32, weight: i32,
    dpi: u32, color: u32, format: u32, family: &str) {
    let font = ui_font(px, weight, dpi, family);
    let old = SelectObject(hdc, font);
    SetBkMode(hdc, 1);
    SetTextColor(hdc, color);
    let text = wide(label);
    DrawTextW(hdc, text.as_ptr(), -1, &mut rect, format);
    SelectObject(hdc, old);
    DeleteObject(font);
}

fn alert(message: &str) {
    let text = wide(message);
    let title = wide("原琴助手 · 浏览器轻量版");
    unsafe { MessageBoxW(0, text.as_ptr(), title.as_ptr(), 0x10); }
}

fn open_browser() -> Result<(), String> {
    let operation = wide("open");
    let url = wide(ORIGIN);
    let code = unsafe { ShellExecuteW(0, operation.as_ptr(), url.as_ptr(), ptr::null(), ptr::null(), 1) };
    if code <= 32 {
        return Err(format!("无法通过系统默认浏览器打开编辑器（错误码 {code}）。\n请确认 Windows 已设置能打开 http 链接的默认浏览器；也可复制窗口内的本机地址手动打开。"));
    }
    Ok(())
}

fn response(stream: &mut TcpStream, code: u16, reason: &str, mime: &str, body: &[u8], head: bool, extra: &str) -> io::Result<()> {
    write!(stream, "HTTP/1.1 {code} {reason}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nCross-Origin-Opener-Policy: same-origin\r\nCross-Origin-Embedder-Policy: require-corp\r\nCross-Origin-Resource-Policy: same-origin\r\nConnection: close\r\n{extra}\r\n", body.len())?;
    if !head { stream.write_all(body)?; }
    Ok(())
}

fn mime(path: &Path) -> &'static str {
    match path.extension().and_then(|v| v.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "webmanifest" => "application/manifest+json",
        "svg" => "image/svg+xml",
        "wasm" => "application/wasm",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "otf" => "font/otf",
        "ttf" => "font/ttf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "xml" => "application/xml; charset=utf-8",
        "txt" | "abc" => "text/plain; charset=utf-8",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mid" | "midi" => "audio/midi",
        _ => "application/octet-stream",
    }
}

fn hex(c: u8) -> Option<u8> {
    match c { b'0'..=b'9' => Some(c - b'0'), b'a'..=b'f' => Some(c - b'a' + 10), b'A'..=b'F' => Some(c - b'A' + 10), _ => None }
}

fn decode_uri_path(raw: &str) -> Result<String, ()> {
    if !raw.starts_with('/') { return Err(()); }
    let bytes = raw.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() { return Err(()); }
            let a = hex(bytes[i + 1]).ok_or(())?;
            let b = hex(bytes[i + 2]).ok_or(())?;
            decoded.push((a << 4) | b);
            i += 3;
        } else {
            decoded.push(bytes[i]);
            i += 1;
        }
    }
    let path = String::from_utf8(decoded).map_err(|_| ())?;
    if path.chars().any(|c| c == '\\' || c == ':' || c == '%' || c.is_control()) { return Err(()); }
    if path.split('/').skip(1).any(|part| part == "." || part == "..") { return Err(()); }
    Ok(path)
}

fn handle(mut stream: TcpStream) -> io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;
    let mut header = Vec::new();
    let mut buffer = [0u8; 2048];
    while header.len() < HEADER_LIMIT && !header.windows(4).any(|w| w == b"\r\n\r\n") {
        let count = stream.read(&mut buffer)?;
        if count == 0 { return Ok(()); }
        header.extend_from_slice(&buffer[..count]);
    }
    if header.len() >= HEADER_LIMIT || !header.windows(4).any(|w| w == b"\r\n\r\n") {
        return response(&mut stream, 400, "Bad Request", "text/plain; charset=utf-8", b"Bad Request", false, "");
    }
    let first = header.split(|&b| b == b'\n').next().unwrap_or(&[]);
    let line = std::str::from_utf8(first).unwrap_or("").trim_end_matches('\r');
    let mut words = line.split_ascii_whitespace();
    let (Some(method), Some(target), Some(version), None) = (words.next(), words.next(), words.next(), words.next()) else {
        return response(&mut stream, 400, "Bad Request", "text/plain; charset=utf-8", b"Bad Request", false, "");
    };
    if version != "HTTP/1.1" && version != "HTTP/1.0" {
        return response(&mut stream, 400, "Bad Request", "text/plain; charset=utf-8", b"Bad Request", false, "");
    }
    if method != "GET" && method != "HEAD" {
        return response(&mut stream, 405, "Method Not Allowed", "text/plain; charset=utf-8", b"Method Not Allowed", false, "Allow: GET, HEAD\r\n");
    }
    let head = method == "HEAD";
    let request = String::from_utf8_lossy(&header);
    let mut hosts = request.split("\r\n").skip(1).take_while(|line| !line.is_empty())
        .filter_map(|line| line.split_once(':'))
        .filter(|(name, _)| name.eq_ignore_ascii_case("host"));
    let expected_host = format!("127.0.0.1:{PORT}");
    if hosts.next().map(|(_, value)| value.trim()) != Some(expected_host.as_str()) || hosts.next().is_some() {
        return response(&mut stream, 403, "Forbidden", "text/plain", b"Use the local editor URL.", head, "");
    }
    let raw_path = target.split('?').next().unwrap_or("");
    let Ok(path) = decode_uri_path(raw_path) else {
        return response(&mut stream, 400, "Bad Request", "text/plain; charset=utf-8", b"Bad Request", head, "");
    };
    if path == HEALTH_PATH {
        return response(&mut stream, 200, "OK", "text/plain; charset=utf-8", HEALTH_MARKER.as_bytes(), head,
            &format!("{HEALTH_HEADER}\r\n"));
    }
    let name = if path == "/" { "/index.html" } else { &path };
    let Ok(index) = ASSETS.binary_search_by_key(&name, |(key, _)| *key) else {
        return response(&mut stream, 404, "Not Found", "text/plain; charset=utf-8", b"Not Found", head, "");
    };
    response(&mut stream, 200, "OK", mime(Path::new(name)), ASSETS[index].1, head, "")
}

fn same_instance() -> bool {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, PORT));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(800)) else { return false; };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    if stream.write_all(format!("GET {HEALTH_PATH} HTTP/1.1\r\nHost: 127.0.0.1:{PORT}\r\nConnection: close\r\n\r\n").as_bytes()).is_err() { return false; }
    let mut bytes = Vec::new();
    if stream.take(2048).read_to_end(&mut bytes).is_err() { return false; }
    let text = String::from_utf8_lossy(&bytes);
    let Some((headers, body)) = text.split_once("\r\n\r\n") else { return false; };
    headers.starts_with("HTTP/1.1 200 OK\r\n")
        && headers.lines().any(|line| line.eq_ignore_ascii_case(HEALTH_HEADER))
        && body == HEALTH_MARKER
}

fn server(listener: TcpListener, stop: Arc<AtomicBool>) {
    let clients = Arc::new(AtomicUsize::new(0));
    for connection in listener.incoming() {
        if stop.load(Ordering::Acquire) { break; }
        let Ok(stream) = connection else { continue; };
        if clients.load(Ordering::Relaxed) >= 32 { continue; }
        clients.fetch_add(1, Ordering::Relaxed);
        let active = clients.clone();
        thread::spawn(move || {
            let _ = handle(stream);
            active.fetch_sub(1, Ordering::Relaxed);
        });
    }
}

unsafe fn layout_controls(hwnd: isize) {
    let dpi = GetDpiForWindow(hwnd).max(96);
    let mut client = Rect { left: 0, top: 0, right: 0, bottom: 0 };
    GetClientRect(hwnd, &mut client);
    let width = client.right - client.left;
    let margin = scale(30, dpi);
    let gap = scale(12, dpi);
    let button_width = ((width - 2 * margin - gap) * 58) / 100;
    let open = OPEN_BUTTON.load(Ordering::Relaxed);
    let exit = EXIT_BUTTON.load(Ordering::Relaxed);
    let edit = ADDRESS_EDIT.load(Ordering::Relaxed);
    if open != 0 { MoveWindow(open, margin, scale(264, dpi), button_width, scale(44, dpi), 1); }
    if exit != 0 { MoveWindow(exit, margin + button_width + gap, scale(264, dpi),
        width - 2 * margin - gap - button_width, scale(44, dpi), 1); }
    if edit != 0 {
        MoveWindow(edit, margin + scale(14, dpi), scale(215, dpi),
            width - 2 * margin - scale(28, dpi), scale(22, dpi), 1);
        let font = ui_font(13, 400, dpi, "Microsoft YaHei UI");
        SendMessageW(edit, 0x0030, font as usize, 1);
        let old = EDIT_FONT.swap(font, Ordering::Relaxed);
        if old != 0 { DeleteObject(old); }
    }
    InvalidateRect(hwnd, ptr::null(), 0);
}

unsafe fn paint_window(hwnd: isize) {
    let dpi = GetDpiForWindow(hwnd).max(96);
    let mut paint = std::mem::MaybeUninit::<PaintStruct>::uninit();
    let hdc = BeginPaint(hwnd, paint.as_mut_ptr());
    if hdc == 0 { return; }
    let mut client = Rect { left: 0, top: 0, right: 0, bottom: 0 };
    GetClientRect(hwnd, &mut client);
    let w = client.right;
    fill(hdc, client, rgb(255, 251, 255));
    fill(hdc, Rect { left: 0, top: 0, right: w, bottom: scale(103, dpi) }, rgb(246, 240, 252));
    fill(hdc, Rect { left: 0, top: scale(103, dpi), right: w, bottom: scale(104, dpi) }, rgb(213, 197, 248));

    draw_label(hdc, "原琴助手", Rect { left: scale(30, dpi), top: scale(21, dpi), right: w - scale(30, dpi), bottom: scale(62, dpi) },
        25, 700, dpi, rgb(103, 80, 140), 0x24, "Microsoft YaHei UI");
    draw_label(hdc, "浏览器轻量版", Rect { left: scale(31, dpi), top: scale(64, dpi), right: w - scale(30, dpi), bottom: scale(86, dpi) },
        12, 400, dpi, rgb(74, 69, 78), 0x24, "Microsoft YaHei UI");

    let status = Rect { left: scale(30, dpi), top: scale(119, dpi), right: scale(122, dpi), bottom: scale(147, dpi) };
    rounded(hdc, status, scale(20, dpi), rgb(233, 247, 238), rgb(233, 247, 238));
    let dot_brush = CreateSolidBrush(rgb(39, 143, 82));
    let dot_pen = CreatePen(0, 1, rgb(39, 143, 82));
    let old_brush = SelectObject(hdc, dot_brush);
    let old_pen = SelectObject(hdc, dot_pen);
    Ellipse(hdc, scale(43, dpi), scale(129, dpi), scale(51, dpi), scale(137, dpi));
    SelectObject(hdc, old_pen);
    SelectObject(hdc, old_brush);
    DeleteObject(dot_pen);
    DeleteObject(dot_brush);
    draw_label(hdc, "已就绪", Rect { left: scale(59, dpi), top: scale(120, dpi), right: scale(117, dpi), bottom: scale(147, dpi) },
        12, 600, dpi, rgb(36, 117, 69), 0x24, "Microsoft YaHei UI");

    draw_label(hdc, "在默认浏览器中使用简谱编辑器。", Rect { left: scale(30, dpi), top: scale(158, dpi), right: w - scale(30, dpi), bottom: scale(183, dpi) },
        14, 400, dpi, rgb(29, 27, 32), 0x24, "Microsoft YaHei UI");
    draw_label(hdc, "本机地址 · 可选中复制", Rect { left: scale(30, dpi), top: scale(185, dpi), right: w - scale(30, dpi), bottom: scale(207, dpi) },
        11, 400, dpi, rgb(74, 69, 78), 0x24, "Microsoft YaHei UI");
    rounded(hdc, Rect { left: scale(30, dpi), top: scale(208, dpi), right: w - scale(30, dpi), bottom: scale(246, dpi) },
        scale(15, dpi), rgb(247, 241, 250), rgb(213, 197, 248));
    EndPaint(hwnd, paint.as_ptr());
}

unsafe fn paint_button(item: &DrawItemStruct, dpi: u32) {
    let primary = item.control_id == 101;
    let pressed = item.item_state & 0x0001 != 0;
    let disabled = item.item_state & 0x0004 != 0;
    let hovered = !disabled && HOVER_BUTTON.load(Ordering::Relaxed) == item.control_id;
    let background = if primary {
        if disabled { rgb(213, 197, 232) }
        else if pressed { rgb(79, 58, 115) }
        else if hovered { rgb(125, 99, 171) }
        else { rgb(103, 80, 140) }
    } else if disabled { rgb(250, 248, 252) }
        else if pressed { rgb(213, 197, 248) }
        else if hovered { rgb(235, 221, 255) }
        else { rgb(255, 251, 255) };
    let border = if primary { background } else { rgb(103, 80, 140) };
    fill(item.hdc, item.rect, rgb(255, 251, 255));
    rounded(item.hdc, item.rect, scale(20, dpi), background, border);
    let label = if primary { "打开编辑器" } else { "退出服务" };
    let foreground = if disabled { rgb(128, 121, 136) }
        else if primary { rgb(255, 255, 255) } else { rgb(103, 80, 140) };
    draw_label(item.hdc, label, item.rect, 14, 600, dpi, foreground, 0x25, "Microsoft YaHei UI");
    if item.item_state & 0x0010 != 0 {
        let focus = Rect { left: item.rect.left + scale(5, dpi), top: item.rect.top + scale(5, dpi),
            right: item.rect.right - scale(5, dpi), bottom: item.rect.bottom - scale(5, dpi) };
        DrawFocusRect(item.hdc, &focus);
    }
}

unsafe extern "system" fn button_subclass(hwnd: isize, msg: u32, wparam: usize,
    lparam: isize, id: usize, _data: usize) -> isize {
    match msg {
        0x0200 => { // WM_MOUSEMOVE
            let previous = HOVER_BUTTON.swap(id as u32, Ordering::Relaxed);
            if previous != id as u32 {
                let old_hwnd = match previous {
                    101 => OPEN_BUTTON.load(Ordering::Relaxed),
                    102 => EXIT_BUTTON.load(Ordering::Relaxed),
                    _ => 0,
                };
                if old_hwnd != 0 { InvalidateRect(old_hwnd, ptr::null(), 1); }
                InvalidateRect(hwnd, ptr::null(), 1);
                let mut event = TrackMouseEventStruct {
                    size: std::mem::size_of::<TrackMouseEventStruct>() as u32,
                    flags: 0x0002, hwnd, hover_time: 0,
                };
                TrackMouseEvent(&mut event);
            }
        }
        0x02A3 => { // WM_MOUSELEAVE
            if HOVER_BUTTON.compare_exchange(id as u32, 0, Ordering::Relaxed, Ordering::Relaxed).is_ok() {
                InvalidateRect(hwnd, ptr::null(), 1);
            }
        }
        0x0082 => { // WM_NCDESTROY
            if HOVER_BUTTON.compare_exchange(id as u32, 0, Ordering::Relaxed, Ordering::Relaxed).is_ok() {
                InvalidateRect(hwnd, ptr::null(), 1);
            }
            RemoveWindowSubclass(hwnd, button_subclass, id);
        }
        _ => {}
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

unsafe extern "system" fn window_proc(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize {
    match msg {
        0x0400 => ((0x534B_u32 << 16) | 101) as isize, // DM_GETDEFID: Enter opens editor.
        0x0111 => match wparam & 0xffff {
            101 => { if let Err(e) = open_browser() { alert(&e); } 0 }
            102 => { DestroyWindow(hwnd); 0 }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        },
        0x002B => {
            let item = &*(lparam as *const DrawItemStruct);
            if item.control_id == 101 || item.control_id == 102 {
                paint_button(item, GetDpiForWindow(hwnd).max(96));
                1
            } else { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }
        0x0138 | 0x0133 => {
            SetTextColor(wparam as isize, rgb(103, 80, 140));
            SetBkColor(wparam as isize, rgb(247, 241, 250));
            *EDIT_BRUSH.get_or_init(|| CreateSolidBrush(rgb(247, 241, 250)))
        }
        0x000F => { paint_window(hwnd); 0 }
        0x0014 => 1,
        0x0005 => { layout_controls(hwnd); 0 }
        0x02E0 => {
            let suggested = &*(lparam as *const Rect);
            SetWindowPos(hwnd, 0, suggested.left, suggested.top,
                suggested.right - suggested.left, suggested.bottom - suggested.top, 0x0014);
            layout_controls(hwnd);
            0
        }
        0x0002 => {
            let font = EDIT_FONT.swap(0, Ordering::Relaxed);
            if font != 0 { DeleteObject(font); }
            if let Some(brush) = EDIT_BRUSH.get() { DeleteObject(*brush); }
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn show_control_window() -> Result<(), String> {
    unsafe {
        let system_dpi = GetDpiForSystem().max(96);
        let instance = GetModuleHandleW(ptr::null());
        let class = wide("YuanqinBrowserLiteControlR2");
        let title = wide("原琴助手 · 浏览器轻量版");
        let button = wide("BUTTON");
        let edit_class = wide("EDIT");
        let wc = WndClassW { style: 0, wnd_proc: Some(window_proc), class_extra: 0,
            window_extra: 0, instance, icon: LoadIconW(instance, 1usize as *const u16),
            cursor: LoadCursorW(0, 32512usize as *const u16), background: 6,
            menu_name: ptr::null(), class_name: class.as_ptr() };
        if RegisterClassW(&wc) == 0 { return Err("无法创建服务控制窗口。".into()); }
        let hwnd = CreateWindowExW(0x0001_0000, class.as_ptr(), title.as_ptr(), 0x00C8_0000,
            i32::MIN, i32::MIN, scale(500, system_dpi), scale(365, system_dpi),
            0, 0, instance, ptr::null_mut());
        if hwnd == 0 { return Err("无法显示服务控制窗口。".into()); }
        let address = wide(ORIGIN);
        let edit = CreateWindowExW(0, edit_class.as_ptr(), address.as_ptr(), 0x5001_0880,
            0, 0, 0, 0, hwnd, 103, instance, ptr::null_mut());
        ADDRESS_EDIT.store(edit, Ordering::Relaxed);
        let open = wide("打开编辑器");
        let open_hwnd = CreateWindowExW(0, button.as_ptr(), open.as_ptr(), 0x5001_000B,
            0, 0, 0, 0, hwnd, 101, instance, ptr::null_mut());
        OPEN_BUTTON.store(open_hwnd, Ordering::Relaxed);
        let exit = wide("退出服务");
        let exit_hwnd = CreateWindowExW(0, button.as_ptr(), exit.as_ptr(), 0x5001_000B,
            0, 0, 0, 0, hwnd, 102, instance, ptr::null_mut());
        EXIT_BUTTON.store(exit_hwnd, Ordering::Relaxed);
        if edit == 0 || open_hwnd == 0 || exit_hwnd == 0 {
            DestroyWindow(hwnd);
            return Err("无法创建服务控制按钮。".into());
        }
        if SetWindowSubclass(open_hwnd, button_subclass, 101, 0) == 0
            || SetWindowSubclass(exit_hwnd, button_subclass, 102, 0) == 0 {
            DestroyWindow(hwnd);
            return Err("无法启用按钮交互效果。".into());
        }
        layout_controls(hwnd);
        ShowWindow(hwnd, 5);
        UpdateWindow(hwnd);
        let mut msg = std::mem::MaybeUninit::<Msg>::uninit();
        while GetMessageW(msg.as_mut_ptr(), 0, 0, 0) > 0 {
            if IsDialogMessageW(hwnd, msg.as_mut_ptr()) == 0 {
                TranslateMessage(msg.as_ptr());
                DispatchMessageW(msg.as_ptr());
            }
        }
    }
    Ok(())
}

fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|arg| arg != "--headless" && arg != "--no-open") {
        return Err("可用参数：--headless --no-open".into());
    }
    let headless = args.iter().any(|arg| arg == "--headless");
    let no_open = args.iter().any(|arg| arg == "--no-open");
    let listener = match TcpListener::bind((Ipv4Addr::LOCALHOST, PORT)) {
        Ok(listener) => listener,
        Err(e) => {
            if same_instance() {
                if !no_open { open_browser()?; }
                return Ok(());
            }
            return Err(format!("无法使用本机端口 {PORT}（{e}）。\n如果旧版轻量服务仍在运行，请先保存乐谱并退出旧服务，再打开编辑器。"));
        }
    };
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = stop.clone();
    let worker = thread::spawn(move || server(listener, server_stop));
    if !no_open { if let Err(e) = open_browser() { alert(&e); } }
    if headless { loop { thread::sleep(Duration::from_secs(60)); } }
    let window_result = show_control_window();
    stop.store(true, Ordering::Release);
    let _ = TcpStream::connect((Ipv4Addr::LOCALHOST, PORT));
    let _ = worker.join();
    window_result
}

fn main() {
    unsafe { SetProcessDpiAwarenessContext(-4); }
    if let Err(e) = run() {
        if env::args().any(|arg| arg == "--headless") {
            eprintln!("{e}");
            std::process::exit(1);
        }
        alert(&e);
        std::process::exit(1);
    }
}
