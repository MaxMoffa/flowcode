// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// Child mode `--hang-dump <pid> <path>`: writes a minidump of another process
/// (the hung app) and exits. Out-of-process because MiniDumpWriteDump on the
/// current process suspends its threads and can deadlock on locks the hung
/// thread holds. Runs before anything else: no Tauri, webview or single-instance.
#[cfg(windows)]
fn run_hang_dump_child() {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Diagnostics::Debug::{
        MiniDumpWithHandleData, MiniDumpWithIndirectlyReferencedMemory, MiniDumpWithProcessThreadData,
        MiniDumpWithThreadInfo, MiniDumpWithUnloadedModules, MiniDumpWriteDump,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_DUP_HANDLE, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ};

    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) != Some("--hang-dump") {
        return;
    }
    let (Some(pid), Some(path)) = (args.get(2).and_then(|p| p.parse::<u32>().ok()), args.get(3)) else {
        std::process::exit(2);
    };
    let Ok(mut file) = std::fs::File::create(path) else {
        std::process::exit(3);
    };
    // SAFETY: plain Win32 calls; the process handle is closed below and the file outlives the dump call.
    let code = unsafe {
        let process = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | PROCESS_DUP_HANDLE, 0, pid);
        if process.is_null() {
            4
        } else {
            let kind = MiniDumpWithThreadInfo
                | MiniDumpWithUnloadedModules
                | MiniDumpWithHandleData
                | MiniDumpWithProcessThreadData
                | MiniDumpWithIndirectlyReferencedMemory;
            let write = |kind, file: &std::fs::File| {
                MiniDumpWriteDump(
                    process,
                    pid,
                    file.as_raw_handle() as _,
                    kind,
                    std::ptr::null(),
                    std::ptr::null(),
                    std::ptr::null(),
                )
            };
            let mut ok = write(kind, &file);
            if ok == 0 {
                // Again without the handle table (it needs more access than some processes grant), on an empty file.
                use std::io::Seek;
                if file.set_len(0).is_ok() && file.rewind().is_ok() {
                    ok = write(kind & !MiniDumpWithHandleData, &file);
                }
            }
            CloseHandle(process);
            if ok == 0 { 5 } else { 0 }
        }
    };
    drop(file);
    if code != 0 {
        let _ = std::fs::remove_file(path);
    }
    std::process::exit(code);
}

fn main() {
    #[cfg(windows)]
    run_hang_dump_child();
    flowcode_lib::run_project_move_child();
    flowcode_lib::run_gpu_probe();
    flowcode_lib::run_provider_cli();
    flowcode_lib::run_browser_open();
    flowcode_lib::run_fs_op();
    flowcode_lib::run()
}
