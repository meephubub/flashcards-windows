use cpal::traits::{DeviceTrait, HostTrait};
use serde::Serialize;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_input: bool,
    pub is_output: bool,
    pub is_loopback: bool,
    pub is_default: bool,
}

fn device_key(kind: &str, name: &str) -> String {
    format!("{kind}:{name}")
}

pub fn list_devices() -> Result<Vec<AudioDeviceInfo>, String> {
    let host = cpal::default_host();
    let default_input_name = host
        .default_input_device()
        .and_then(|d| d.name().ok());
    let default_output_name = host
        .default_output_device()
        .and_then(|d| d.name().ok());

    let mut devices = Vec::new();

    if let Ok(inputs) = host.input_devices() {
        for device in inputs {
            let name = device.name().unwrap_or_else(|_| "Unknown device".to_string());
            let id = device_key("input", &name);
            devices.push(AudioDeviceInfo {
                is_default: default_input_name.as_ref() == Some(&name),
                id,
                name,
                is_input: true,
                is_output: false,
                is_loopback: false,
            });
        }
    }

    if let Ok(outputs) = host.output_devices() {
        for device in outputs {
            let name = device.name().unwrap_or_else(|_| "Unknown device".to_string());
            let id = device_key("output", &name);
            devices.push(AudioDeviceInfo {
                is_default: default_output_name.as_ref() == Some(&name),
                id: id.clone(),
                name: name.clone(),
                is_input: false,
                is_output: true,
                is_loopback: false,
            });
            devices.push(AudioDeviceInfo {
                is_default: default_output_name.as_ref() == Some(&name),
                id: device_key("loopback", &name),
                name: format!("{name} (Loopback)"),
                is_input: true,
                is_output: false,
                is_loopback: true,
            });
        }
    }

    devices.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(devices)
}

pub fn resolve_device(
    device_id: Option<&str>,
    want_loopback: bool,
    fallback_default_output: bool,
) -> Result<cpal::Device, String> {
    let host = cpal::default_host();

    if let Some(id) = device_id {
        let (kind, target_name) = if let Some(name) = id.strip_prefix("loopback:") {
            ("loopback", name)
        } else if let Some(name) = id.strip_prefix("output:") {
            ("output", name)
        } else if let Some(name) = id.strip_prefix("input:") {
            ("input", name)
        } else {
            return Err(format!("Unknown device id format: {id}"));
        };

        if kind == "loopback" || kind == "output" {
            if let Ok(outputs) = host.output_devices() {
                for device in outputs {
                    let name = device.name().unwrap_or_default();
                    if name == target_name {
                        return Ok(device);
                    }
                }
            }
        } else if let Ok(inputs) = host.input_devices() {
            for device in inputs {
                let name = device.name().unwrap_or_default();
                if name == target_name {
                    return Ok(device);
                }
            }
        }

        return Err(format!("Device not found: {id}"));
    }

    if want_loopback || fallback_default_output {
        host.default_output_device()
            .ok_or_else(|| "No default output device available for loopback capture.".to_string())
    } else {
        host.default_output_device()
            .or_else(|| host.default_input_device())
            .ok_or_else(|| "No default audio output device available.".to_string())
    }
}
