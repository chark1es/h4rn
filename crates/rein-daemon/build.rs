//! Build metadata the daemon needs at compile time.

fn main() {
    // Rust does not expose the target triple to library code, and a daemon
    // updating itself must pick the archive built for the exact target
    // (glibc, musl and the Apple universal build differ).
    let target = std::env::var("TARGET").expect("Cargo always sets TARGET");
    println!("cargo:rustc-env=REIN_TARGET={target}");
    println!("cargo:rerun-if-env-changed=TARGET");
    // `option_env!` reads these in the library; without this a rebuild in the
    // same target directory could keep a stale key or repository.
    // Their pre-rename names (ADR-066).
    const LEGACY_NAMES: [(&str, &str); 2] = [
        ("REIN_UPDATER_PUBKEY", "H4RN_UPDATER_PUBKEY"),
        ("REIN_REPOSITORY", "H4RN_REPOSITORY"),
    ];
    for (name, legacy) in LEGACY_NAMES {
        println!("cargo:rerun-if-env-changed={name}");
        println!("cargo:rerun-if-env-changed={legacy}");
        // A build environment that still sets the pre-rename name (ADR-066)
        // gets the same value under the new one. The key is public.
        if std::env::var_os(name).is_none()
            && let Ok(value) = std::env::var(legacy)
        {
            println!("cargo:warning={legacy} is deprecated; set {name} instead");
            println!("cargo:rustc-env={name}={value}");
        }
    }
}
