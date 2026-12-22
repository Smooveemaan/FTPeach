//! Application use cases coordinate sessions, filesystem and transfer primitives.
pub(crate) mod folder_stats;
#[cfg(not(feature = "test-utils"))]
pub(crate) mod recursive_transfer;
#[cfg(feature = "test-utils")]
pub mod recursive_transfer;
pub(crate) mod session_service;
pub(crate) mod staging_cleanup;
#[cfg(not(feature = "test-utils"))]
pub(crate) mod transfer_service;
#[cfg(feature = "test-utils")]
pub mod transfer_service;
pub(crate) mod upload_resume;

#[cfg(test)]
pub(crate) mod memory_backend;
// Its goldens hold DPAPI-protected passwords, which only Windows reads (A-11).
#[cfg(all(test, windows))]
mod site_compat_tests;
