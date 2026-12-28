// SPDX-License-Identifier: GPL-3.0-or-later
//! The output device list (Settings, and the UI's start-up) on this computer's real devices.
//! Nothing is opened or played.

use std::time::{Duration, Instant};

/// One device whose driver does not answer must not hold the list up. GitHub's Mac runners
/// carry such a device ("Null Audio Device"): listing it by opening it took 30 s per call and
/// the UI's start-up waited for that (D-298).
#[test]
fn the_device_list_comes_at_once() {
    let t = Instant::now();
    let list = jk_engine::Engine::list_devices();
    let took = t.elapsed();
    match &list {
        Ok(v) => {
            println!("{} output devices in {:.0} ms", v.len(), took.as_secs_f64() * 1e3);
            assert!(v.iter().all(|d| !d.id.is_empty() && !d.name.is_empty()));
            assert!(v.iter().filter(|d| d.is_default).count() <= 1, "at most one default device");
            assert!(v.iter().skip(1).all(|d| !d.is_default), "the default device comes first");
            if cfg!(target_os = "macos") {
                assert!(v.iter().all(|d| d.sample_rate > 0 && d.channels > 0));
            }
        }
        // A machine without an audio service (some CI runners): a clean error, just as fast.
        Err(e) => println!("no device list here: {e} ({:.0} ms)", took.as_secs_f64() * 1e3),
    }
    assert!(took < Duration::from_secs(5), "the device list took {took:?}");
}
