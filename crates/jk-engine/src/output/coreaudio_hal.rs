// SPDX-License-Identifier: GPL-3.0-or-later
//! macOS output devices read from the Core Audio HAL, by properties only.
//!
//! cpal 0.16 opens an audio unit on every device to list them (`output_devices()` and
//! `default_output_config()` select the device into an AUHAL just to read its buffer size
//! range). A single driver that does not answer then holds the list up for 30 s per call:
//! the "Null Audio Device" of GitHub's Mac runners did, and the UI's start-up waited for the
//! list (D-298). Reading the properties below opens nothing.
//!
//! All properties exist since macOS 10.x.

use std::ffi::c_void;
use std::mem::{MaybeUninit, size_of};
use std::ptr::{NonNull, null};

use objc2_core_audio::{
    AudioObjectGetPropertyData, AudioObjectGetPropertyDataSize, AudioObjectID, AudioObjectPropertyAddress,
    kAudioDevicePropertyStreamFormat, kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyDevices,
    kAudioObjectPropertyElementMain, kAudioObjectPropertyName, kAudioObjectPropertyScopeGlobal,
    kAudioObjectPropertyScopeOutput, kAudioObjectSystemObject, kAudioObjectUnknown,
};
use objc2_core_audio_types::{AudioStreamBasicDescription, kAudioFormatLinearPCM};
use objc2_core_foundation::{CFRetained, CFString};

/// An output device as the HAL describes it.
pub(crate) struct HalOutput {
    pub name: String,
    pub sample_rate: u32,
    pub channels: u16,
    pub is_default: bool,
}

fn address(selector: u32, scope: u32) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress { mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain }
}

/// Read a fixed-size property of the documented plain-old-data type `T`.
unsafe fn get<T: Copy>(object: AudioObjectID, selector: u32, scope: u32) -> Option<T> {
    let addr = address(selector, scope);
    let mut value = MaybeUninit::<T>::zeroed();
    let mut size = size_of::<T>() as u32;
    // SAFETY: `addr`, `size` and `value` are valid for the call; `value` has room for
    // `size` bytes.
    let status = unsafe {
        AudioObjectGetPropertyData(
            object,
            NonNull::from(&addr),
            0,
            null(),
            NonNull::from(&mut size),
            NonNull::new_unchecked(value.as_mut_ptr().cast::<c_void>()),
        )
    };
    // SAFETY: the HAL filled exactly size_of::<T>() bytes.
    (status == 0 && size as usize == size_of::<T>()).then(|| unsafe { value.assume_init() })
}

/// Every audio device's id, or the HAL's error.
fn device_ids() -> Result<Vec<AudioObjectID>, String> {
    let system = kAudioObjectSystemObject as AudioObjectID;
    let addr = address(kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal);
    let mut size: u32 = 0;
    // SAFETY: valid pointers for the duration of the calls; the buffer has the size the HAL
    // asked for, and only the bytes it says it filled are read.
    unsafe {
        let status = AudioObjectGetPropertyDataSize(system, NonNull::from(&addr), 0, null(), NonNull::from(&mut size));
        if status != 0 {
            return Err(format!("Core Audio error {status}"));
        }
        let mut ids: Vec<AudioObjectID> = vec![0; size as usize / size_of::<AudioObjectID>()];
        if ids.is_empty() {
            return Ok(ids);
        }
        let status = AudioObjectGetPropertyData(
            system,
            NonNull::from(&addr),
            0,
            null(),
            NonNull::from(&mut size),
            NonNull::new_unchecked(ids.as_mut_ptr().cast::<c_void>()),
        );
        if status != 0 {
            return Err(format!("Core Audio error {status}"));
        }
        ids.truncate(size as usize / size_of::<AudioObjectID>());
        Ok(ids)
    }
}

/// The devices that can play sound (an input-only device has no output format).
pub(crate) fn output_devices() -> Result<Vec<HalOutput>, String> {
    // SAFETY: each call passes a property with its documented type.
    let default: AudioObjectID = unsafe {
        get(kAudioObjectSystemObject as AudioObjectID, kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal)
    }
    .unwrap_or(kAudioObjectUnknown);
    let mut out = Vec::new();
    for id in device_ids()? {
        // SAFETY: as above.
        let format = unsafe { get::<AudioStreamBasicDescription>(id, kAudioDevicePropertyStreamFormat, kAudioObjectPropertyScopeOutput) };
        let Some(f) = format.filter(|f| f.mFormatID == kAudioFormatLinearPCM && f.mChannelsPerFrame > 0) else { continue };
        // SAFETY: the property's type is CFStringRef, +1 retained: released on drop.
        let name = unsafe {
            get::<*const CFString>(id, kAudioObjectPropertyName, kAudioObjectPropertyScopeGlobal)
                .and_then(|p| NonNull::new(p.cast_mut()))
                .map(|p| CFRetained::from_raw(p).to_string())
        };
        let Some(name) = name else { continue };
        out.push(HalOutput {
            name,
            sample_rate: f.mSampleRate.round() as u32,
            channels: f.mChannelsPerFrame.min(u32::from(u16::MAX)) as u16,
            is_default: id == default,
        });
    }
    Ok(out)
}
