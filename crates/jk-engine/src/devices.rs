// SPDX-License-Identifier: GPL-3.0-or-later
//! Output device enumeration for the device picker.
//!
//! * Windows: active WASAPI render endpoints, with their friendly names ("Speakers
//!   (Realtek(R) Audio)"), endpoint ids, shared-mode mix format and whether any
//!   exclusive-mode format is accepted. Runs on a short-lived thread of its own so the
//!   caller's COM apartment (often the UI thread's STA) is never touched.
//! * macOS: the Core Audio HAL's devices, read without opening any of them
//!   (`output::coreaudio_hal`); the id is the device name (cpal 0.16 has no other).

use crate::api::{DeviceInfo, EngineError};

fn enum_err(e: impl std::fmt::Display) -> EngineError {
    EngineError::new("device_failed", "The list of audio outputs could not be read.", e.to_string())
}

/// Active output devices, the default first.
pub fn list_devices() -> Result<Vec<DeviceInfo>, EngineError> {
    #[cfg(windows)]
    {
        let h = std::thread::Builder::new()
            .name("jk-list-devices".into())
            .spawn(windows_list)
            .map_err(enum_err)?;
        let mut v = h.join().map_err(|_| enum_err("device enumeration thread panicked"))??;
        v.sort_by_key(|d| !d.is_default);
        Ok(v)
    }
    #[cfg(target_os = "macos")]
    {
        let mut v = macos_list()?;
        v.sort_by_key(|d| !d.is_default);
        Ok(v)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        Ok(Vec::new())
    }
}

#[cfg(windows)]
fn windows_list() -> Result<Vec<DeviceInfo>, EngineError> {
    use wasapi::{initialize_mta, DeviceEnumerator, Direction};
    initialize_mta().ok().map_err(enum_err)?;
    let en = DeviceEnumerator::new().map_err(enum_err)?;
    let default_id = en.get_default_device(Direction::Render).ok().and_then(|d| d.get_id().ok());
    let coll = en.get_device_collection(Direction::Render).map_err(enum_err)?;
    let n = coll.get_nbr_devices().map_err(enum_err)?;
    let mut out = Vec::new();
    for i in 0..n {
        let Ok(dev) = coll.get_device_at_index(i) else { continue };
        let Ok(id) = dev.get_id() else { continue };
        let name = dev.get_friendlyname().unwrap_or_else(|_| id.clone());
        let (rate, ch, excl) = match dev.get_iaudioclient() {
            Ok(client) => match client.get_mixformat() {
                Ok(mix) => (
                    mix.get_samplespersec(),
                    mix.get_nchannels(),
                    crate::output::wasapi_out::exclusive_capable(&client, &mix),
                ),
                Err(_) => (0, 0, false),
            },
            Err(_) => (0, 0, false),
        };
        out.push(DeviceInfo {
            is_default: default_id.as_deref() == Some(id.as_str()),
            id,
            name,
            sample_rate: rate,
            channels: ch,
            exclusive_capable: excl,
        });
    }
    Ok(out)
}

#[cfg(target_os = "macos")]
fn macos_list() -> Result<Vec<DeviceInfo>, EngineError> {
    let devices = crate::output::coreaudio_hal::output_devices().map_err(enum_err)?;
    Ok(devices
        .into_iter()
        .map(|d| DeviceInfo {
            is_default: d.is_default,
            id: d.name.clone(),
            name: d.name,
            sample_rate: d.sample_rate,
            channels: d.channels,
            exclusive_capable: false,
        })
        .collect())
}
