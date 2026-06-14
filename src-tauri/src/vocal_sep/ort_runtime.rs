use std::path::PathBuf;
use std::sync::OnceLock;

static ORT_INIT: OnceLock<Result<(), String>> = OnceLock::new();

pub fn ensure_initialized() -> Result<(), String> {
    match ORT_INIT.get_or_init(|| init_ort().map_err(|e| e.to_string())) {
        Ok(()) => Ok(()),
        Err(message) => Err(message.clone()),
    }
}

fn init_ort() -> Result<(), Box<dyn std::error::Error>> {
    let dll_path = resolve_onnxruntime_dll()?;
    ort::init_from(&dll_path)?.commit();
    Ok(())
}

fn resolve_onnxruntime_dll() -> Result<PathBuf, String> {
    if let Ok(path) = std::env::var("ORT_DYLIB_PATH") {
        let path = PathBuf::from(path.trim());
        if path.is_file() {
            return Ok(path);
        }
        return Err(format!(
            "ORT_DYLIB_PATH does not point to a file: {}",
            path.display()
        ));
    }

    for candidate in candidate_dll_paths() {
        if candidate.is_file() {
            return Ok(candidate);
        }
    }

    Err(
        "onnxruntime.dll not found. Rebuild the app or set ORT_DYLIB_PATH to a DirectML-enabled ONNX Runtime DLL."
            .to_string(),
    )
}

fn candidate_dll_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            paths.push(dir.join("onnxruntime.dll"));
            paths.push(dir.join("resources").join("onnxruntime.dll"));
        }
    }

    if let Ok(manifest) = std::env::var("CARGO_MANIFEST_DIR") {
        let runtime = PathBuf::from(manifest).join("runtime").join("onnxruntime.dll");
        paths.push(runtime);
    }

    if let Some(local) = dirs::cache_dir() {
        paths.push(
            local
                .join("ort.pyke.io")
                .join("runtime")
                .join("win-x64")
                .join("onnxruntime.dll"),
        );
    }

    paths
}

mod dirs {
    use std::path::PathBuf;

    pub fn cache_dir() -> Option<PathBuf> {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    }
}
