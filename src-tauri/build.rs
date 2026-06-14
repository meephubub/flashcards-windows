use std::env;
use std::fs;
use std::io::{copy, Cursor};
use std::path::{Path, PathBuf};

const ORT_VERSION: &str = "1.24.2";
const ORT_NUGET_URL: &str =
    "https://www.nuget.org/api/v2/package/Microsoft.ML.OnnxRuntime.DirectML/1.24.2";

fn main() {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    prepare_onnxruntime_runtime();

    tauri_build::build();
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn prepare_onnxruntime_runtime() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let runtime_dir = manifest_dir.join("runtime");
    let native_dir = ensure_nuget_runtime().unwrap_or_else(|e| {
        panic!("Failed to prepare ONNX Runtime DLLs for vocal separation: {e}");
    });

    for dll in ["onnxruntime.dll", "onnxruntime_providers_shared.dll"] {
        let src = native_dir.join(dll);
        if !src.is_file() {
            panic!(
                "Expected ONNX Runtime DLL at {} but it was missing after NuGet extraction",
                src.display()
            );
        }

        fs::create_dir_all(&runtime_dir).expect("create runtime dir");
        fs::copy(&src, runtime_dir.join(dll)).expect("copy runtime dll to src-tauri/runtime");

        if let Some(target_dir) = target_output_dir() {
            fs::create_dir_all(&target_dir).ok();
            let _ = fs::copy(&src, target_dir.join(dll));
        }
    }

    copy_directml_if_available(&runtime_dir);
    if let Some(target_dir) = target_output_dir() {
        copy_directml_if_available(&target_dir);
    }

    println!("cargo:rerun-if-changed={}", runtime_dir.join("onnxruntime.dll").display());
    println!("cargo:rerun-if-env-changed=ORT_SKIP_RUNTIME_DOWNLOAD");
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn ensure_nuget_runtime() -> Result<PathBuf, Box<dyn std::error::Error>> {
    let cache_root = local_app_data()
        .join("ort.pyke.io")
        .join("runtime")
        .join("win-x64");
    let native_dir = cache_root.join(format!("nuget-{ORT_VERSION}"));
    let dll = native_dir.join("onnxruntime.dll");

    if dll.is_file() {
        return Ok(native_dir);
    }

    for legacy in legacy_native_dirs() {
        if legacy.join("onnxruntime.dll").is_file() {
            fs::create_dir_all(&native_dir)?;
            for file in ["onnxruntime.dll", "onnxruntime_providers_shared.dll"] {
                fs::copy(legacy.join(file), native_dir.join(file))?;
            }
            return Ok(native_dir);
        }
    }

    if env::var("ORT_SKIP_RUNTIME_DOWNLOAD").ok().as_deref() == Some("1") {
        return Err(
            "ORT_SKIP_RUNTIME_DOWNLOAD=1 but cached onnxruntime.dll is missing".into(),
        );
    }

    fs::create_dir_all(&native_dir)?;
    let nupkg_bytes = download_bytes(ORT_NUGET_URL)?;
    extract_nuget_win_x64(&nupkg_bytes, &native_dir)?;

    if !dll.is_file() {
        return Err(format!(
            "Failed to extract onnxruntime.dll into {}",
            native_dir.display()
        )
        .into());
    }

    Ok(native_dir)
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn extract_nuget_win_x64(
    archive: &[u8],
    dest: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let cursor = Cursor::new(archive);
    let mut archive = zip::ZipArchive::new(cursor)?;

    for i in 0..archive.len() {
        let mut file = archive.by_index(i)?;
        let Some(name) = file.enclosed_name().map(|p| p.to_path_buf()) else {
            continue;
        };

        let path = name.to_string_lossy().replace('\\', "/");
        if !path.contains("runtimes/win-x64/native/") {
            continue;
        }

        if name.extension().and_then(|s| s.to_str()) != Some("dll") {
            continue;
        }

        if let Some(file_name) = name.file_name() {
            let out_path = dest.join(file_name);
            let mut out = fs::File::create(out_path)?;
            copy(&mut file, &mut out)?;
        }
    }

    Ok(())
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn copy_directml_if_available(dest: &Path) {
    let Some(local) = local_app_data().to_str().map(str::to_string) else {
        return;
    };

    let pattern = format!(r"{local}\ort.pyke.io\dfbin\x86_64-pc-windows-msvc\*\DirectML.dll");
    if let Ok(entries) = glob::glob(&pattern) {
        for entry in entries.flatten() {
            let _ = fs::copy(entry, dest.join("DirectML.dll"));
            break;
        }
    }
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn target_output_dir() -> Option<PathBuf> {
    let out_dir = env::var("OUT_DIR").ok()?;
    Path::new(&out_dir).ancestors().nth(3).map(|p| p.to_path_buf())
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn local_app_data() -> PathBuf {
    env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn legacy_native_dirs() -> Vec<PathBuf> {
    let base = local_app_data().join("ort.pyke.io").join("runtime");
    vec![
        base.join("nuget").join("runtimes").join("win-x64").join("native"),
        base.join("extracted").join(format!("onnxruntime-win-x64-{ORT_VERSION}")).join("lib"),
    ]
}

fn download_bytes(url: &str) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let mut response = ureq::get(url).call()?;
    Ok(response
        .body_mut()
        .with_config()
        .limit(256 * 1024 * 1024)
        .read_to_vec()?)
}
