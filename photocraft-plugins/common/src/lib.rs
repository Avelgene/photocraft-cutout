#![no_std]

use core::sync::atomic::{AtomicUsize, Ordering};

/// Bump allocator backed by WebAssembly linear memory.
///
/// PhotoCraft creates a fresh module instance per band and never calls free,
/// so a simple page-growing bump pointer is both minimal and safe for any band
/// size up to the host's 512 MiB instance cap.
static HEAP_PTR: AtomicUsize = AtomicUsize::new(0);

#[cfg(target_arch = "wasm32")]
pub fn alloc(size: i32) -> i32 {
    if size <= 0 {
        return 0;
    }
    let size = size as usize;
    let align = 16usize;

    let mut ptr = HEAP_PTR.load(Ordering::Relaxed);
    if ptr == 0 {
        // Start allocating at the end of initial linear memory (in bytes).
        ptr = core::arch::wasm32::memory_size(0) * 65536;
    }

    let aligned = (ptr + (align - 1)) & !(align - 1);
    let end = match aligned.checked_add(size) {
        Some(v) => v,
        None => return 0,
    };

    let current_bytes = core::arch::wasm32::memory_size(0) * 65536;
    if end > current_bytes {
        let missing = end - current_bytes;
        let pages = (missing + 65535) / 65536;
        if core::arch::wasm32::memory_grow(0, pages) == usize::MAX {
            return 0;
        }
    }

    HEAP_PTR.store(end, Ordering::Relaxed);
    aligned as i32
}

#[cfg(not(target_arch = "wasm32"))]
pub fn alloc(_size: i32) -> i32 {
    0
}

#[inline]
pub fn pack_manifest(bytes: &'static [u8]) -> i64 {
    let ptr = bytes.as_ptr() as u32 as i64;
    let len = bytes.len() as u32 as i64;
    (len << 32) | ptr
}

/// Declares all required PhotoCraft WebAssembly Plug-in ABI v1 exports for an
/// instant no-op menu trigger plug-in.
#[macro_export]
macro_rules! define_photocraft_trigger {
    ($manifest_json:literal) => {
        static MANIFEST: &[u8] = $manifest_json.as_bytes();

        #[cfg(target_arch = "wasm32")]
        #[panic_handler]
        fn panic(_info: &core::panic::PanicInfo) -> ! {
            core::arch::wasm32::unreachable()
        }

        #[no_mangle]
        pub extern "C" fn pc_abi_version() -> i32 {
            1
        }

        #[no_mangle]
        pub extern "C" fn pc_manifest() -> i64 {
            $crate::pack_manifest(MANIFEST)
        }

        #[no_mangle]
        pub extern "C" fn pc_alloc(size: i32) -> i32 {
            $crate::alloc(size)
        }

        #[no_mangle]
        pub extern "C" fn pc_filter(
            _buf: i32,
            _buf_len: i32,
            _width: i32,
            _height: i32,
            _channels: i32,
            _format: i32,
            _params: i32,
            _params_len: i32,
        ) -> i32 {
            // Instant identity pass: leaves pixels untouched and records a
            // named history step that PhotoCraft Cutout catches and undoes.
            0
        }
    };
}
